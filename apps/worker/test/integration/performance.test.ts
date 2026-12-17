import { beforeAll, describe, expect, it } from "vitest";
import { getTestBindings } from "./_mf";

/**
 * Index usage, asserted rather than hoped for. Timing assertions flake on shared CI
 * runners; the query plan is deterministic and says the same thing — "this query seeks
 * into an index instead of reading the whole mailbox".
 *
 * The SQL mirrors the statements `listMessages` and `messageCounters` build (migration
 * 0014 exists for exactly these shapes); if the queries change, these mirrors must
 * change with them, which is why they live in the same repo as a failing test.
 */

const LIST_SQL = `
  SELECT * FROM (
    SELECT m.*, 0 AS rank, a.label AS alias_label, a.address AS alias_address, d.name AS domain_name
    FROM messages m
    LEFT JOIN aliases a ON a.id = m.alias_id
    LEFT JOIN domains d ON d.id = m.domain_id
    WHERE m.direction = 'IN' AND m.archived = 0
  )
  ORDER BY rank ASC, received_at DESC, id DESC
  LIMIT 50`;

const CURSOR_SQL = `
  SELECT * FROM (
    SELECT m.*, 0 AS rank, a.label AS alias_label, a.address AS alias_address, d.name AS domain_name
    FROM messages m
    LEFT JOIN aliases a ON a.id = m.alias_id
    LEFT JOIN domains d ON d.id = m.domain_id
    WHERE m.direction = 'IN' AND m.archived = 0
      AND (m.received_at < ?1 OR (m.received_at = ?1 AND m.id < ?2))
  )
  ORDER BY rank ASC, received_at DESC, id DESC
  LIMIT 50`;

const INBOX_COUNT_SQL = `SELECT COUNT(*) AS c FROM messages WHERE direction = 'IN' AND archived = 0`;

const UNREAD_PER_MAILBOX_SQL = `
  SELECT domain_id, COUNT(*) AS unread FROM messages
  WHERE domain_id = ?1 AND direction = 'IN' AND archived = 0 AND is_read = 0
  GROUP BY domain_id`;

let db: D1Database;

beforeAll(async () => {
  ({ db } = await getTestBindings());
});

async function plan(sql: string, ...params: unknown[]): Promise<string> {
  const { results } = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all<{ detail: string }>();
  return (results ?? []).map((r) => r.detail).join("\n");
}

describe("the working list walks an index, not the mailbox", () => {
  it("seeks the default inbox view through idx_messages_working_list", async () => {
    const detail = await plan(LIST_SQL);
    expect(detail).toContain("idx_messages_working_list");
    expect(detail).not.toMatch(/SCAN m\b/);
  });

  it("answers a cursor page without sorting the whole list", async () => {
    const detail = await plan(CURSOR_SQL, "2026-01-01T00:00:00.000Z", "id");
    expect(detail).toContain("idx_messages_working_list");
    expect(detail).not.toMatch(/SCAN m\b/);
  });
});

describe("the counters endpoint reads indexes, not the mailbox", () => {
  it("a tab count seeks through idx_messages_working_list", async () => {
    const detail = await plan(INBOX_COUNT_SQL);
    expect(detail).toContain("idx_messages_working_list");
    expect(detail).not.toMatch(/SCAN messages\b/);
  });

  it("a mailbox's unread badge seeks through the covering index", async () => {
    // The domain-scoped variant is the shape the covering index exists for: every column
    // of the WHERE and the GROUP BY is in the index, so it is answered without touching
    // the table at all.
    const detail = await plan(UNREAD_PER_MAILBOX_SQL, "d1");
    expect(detail).toContain("idx_messages_counter_cover");
    expect(detail).not.toMatch(/SCAN messages\b/);
  });
});

/**
 * The threaded inbox and the alias badges are the two screens that read the most mail, and
 * both used to do it per row: a conversation count that scanned the mailbox once per
 * filtered row (2.3M rows for a 50-row page), and an unread count answered by an index
 * carrying no alias_id (every unread row, once per alias). D1 is single-threaded per
 * database and budgets resources per window, so those two queries did not merely make
 * their own screen slow — they exhausted the budget and every other request came back
 * "DB overloaded", which the API reported as a 500. These plans are the guard.
 */
const FENCE = `deletion_pending = 0 AND NOT EXISTS (
    SELECT 1 FROM deletion_jobs visibility_job
    WHERE visibility_job.job_type = 'ALIAS_PURGE' AND visibility_job.alias_id = %A%.alias_id
      AND visibility_job.state <> 'DONE')`;

const THREADED_SQL = `
  WITH page AS (
    SELECT * FROM (
      SELECT g.*, ROW_NUMBER() OVER w AS rn
      FROM (
        SELECT m.*, 0 AS rank, a.label AS alias_label, a.address AS alias_address, d.name AS domain_name
        FROM messages m
        LEFT JOIN aliases a ON a.id = m.alias_id
        LEFT JOIN domains d ON d.id = m.domain_id
        WHERE m.${FENCE.replaceAll("%A%", "m")} AND m.direction = 'IN' AND m.archived = 0
      ) g
      WINDOW w AS (PARTITION BY COALESCE(g.thread_root_id, g.id) ORDER BY rank ASC, received_at DESC, id DESC)
    )
    WHERE rn = 1
    ORDER BY rank ASC, received_at DESC, id DESC
    LIMIT 50 OFFSET 0
  )
  SELECT page.*,
         (SELECT COUNT(*) FROM messages t
           WHERE (t.thread_root_id = COALESCE(page.thread_root_id, page.id)
                  OR (t.thread_root_id IS NULL AND t.id = COALESCE(page.thread_root_id, page.id)))
             AND t.${FENCE.replaceAll("%A%", "t")}) AS thread_count
  FROM page
  ORDER BY rank ASC, received_at DESC, id DESC`;

const ALIAS_COUNTS_SQL = `
  SELECT a.*, d.name AS domain_name,
    COALESCE(c.message_count, 0) AS message_count,
    COALESCE(c.unread_count, 0) AS unread_count
  FROM aliases a JOIN domains d ON d.id = a.domain_id
  LEFT JOIN (
    SELECT m.alias_id, COUNT(*) AS message_count,
           SUM(CASE WHEN m.is_read = 0 THEN 1 ELSE 0 END) AS unread_count
    FROM messages m WHERE m.${FENCE.replaceAll("%A%", "m")}
    GROUP BY m.alias_id
  ) c ON c.alias_id = a.id
  WHERE (?2 = 'all' OR (?2 = 'archived' AND a.archived = 1) OR (?2 = 'active' AND a.archived = 0))
    AND (?1 IS NULL OR lower(a.address) LIKE ?1)
  ORDER BY a.pinned DESC, a.created_at DESC`;

describe("a conversation page counts only the conversations it shows", () => {
  it("seeks the thread index instead of scanning the mailbox per row", async () => {
    const detail = await plan(THREADED_SQL);
    expect(detail).toContain("idx_messages_thread");
    expect(detail).toMatch(/idx_messages_working_(list|v5)/);
    expect(detail).not.toMatch(/SCAN t\b/);
    expect(detail).not.toMatch(/SCAN messages\b/);
  });
});

describe("the alias badges read the mail once, not once per alias", () => {
  it("groups by alias in a single index-ordered pass", async () => {
    const detail = await plan(ALIAS_COUNTS_SQL, null, "active");
    expect(detail).toContain("idx_messages_alias_received");
    // The partial unread index carries no alias_id: choosing it means walking every unread
    // message in the vault for each alias on the screen.
    expect(detail).not.toContain("idx_messages_unread");
    expect(detail).not.toMatch(/CORRELATED SCALAR SUBQUERY[\s\S]*SEARCH m\b/);
  });
});
