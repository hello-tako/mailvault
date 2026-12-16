import { newId, nowIso } from "../lib/util";
import { bareDomain } from "../mail/auth";

/**
 * Notification preferences (plan D1). Muting is a filter on the *interruption*, never on
 * the mail: storage, search and the archive behave identically either way.
 */

export interface NotificationPref {
  id: string;
  scopeType: "alias" | "sender_domain";
  scopeValue: string;
  action: "all" | "mute";
  createdAt: string;
  updatedAt: string;
}

interface PrefRow {
  id: string;
  scope_type: string;
  scope_value: string;
  action: string;
  created_at: string;
  updated_at: string;
}

const toPref = (r: PrefRow): NotificationPref => ({
  id: r.id,
  scopeType: r.scope_type === "sender_domain" ? "sender_domain" : "alias",
  scopeValue: r.scope_value,
  action: r.action === "mute" ? "mute" : "all",
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export async function listNotificationPrefs(db: D1Database): Promise<NotificationPref[]> {
  const { results } = await db
    .prepare(`SELECT * FROM notification_prefs ORDER BY scope_type, scope_value`)
    .all<PrefRow>();
  return (results ?? []).map(toPref);
}

export async function upsertNotificationPref(
  db: D1Database,
  scope: { scopeType: "alias" | "sender_domain"; scopeValue: string },
  action: "all" | "mute",
): Promise<NotificationPref> {
  const now = nowIso();
  const normalizedValue = scope.scopeValue.toLowerCase();
  const id = newId();
  const row = await db
    .prepare(
      `INSERT INTO notification_prefs (id, scope_type, scope_value, action, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?5)
       ON CONFLICT(scope_type, scope_value)
       DO UPDATE SET action = excluded.action, updated_at = excluded.updated_at
       RETURNING *`,
    )
    .bind(id, scope.scopeType, normalizedValue, action, now)
    .first<PrefRow>();
  if (!row) {
    return {
      id,
      scopeType: scope.scopeType,
      scopeValue: normalizedValue,
      action,
      createdAt: now,
      updatedAt: now,
    };
  }
  return toPref(row);
}

export async function deleteNotificationPref(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare(`DELETE FROM notification_prefs WHERE id = ?1`).bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

const domainOf = (address: string): string => address.split("@")[1]?.toLowerCase() ?? "";

/**
 * The commit-time gate: true when either this exact alias or the sender's whole domain is
 * muted. One indexed read per stored message — the table is owner-sized.
 */
export async function isNotificationMuted(
  db: D1Database,
  mail: { aliasId: string; envelopeFrom: string; headerFrom?: string | null },
): Promise<boolean> {
  const envDomain = domainOf(mail.envelopeFrom);
  const authorDomain = mail.headerFrom ? (bareDomain(mail.headerFrom)?.toLowerCase() ?? "") : "";
  const row = await db
    .prepare(
      `SELECT 1 AS x FROM notification_prefs
       WHERE action = 'mute'
         AND ((scope_type = 'alias' AND scope_value = ?1)
           OR (scope_type = 'sender_domain' AND (scope_value = ?2 OR (?3 <> '' AND scope_value = ?3))))
       LIMIT 1`,
    )
    .bind(mail.aliasId, envDomain, authorDomain)
    .first<{ x: number }>();
  return !!row;
}
