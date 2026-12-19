import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Miniflare } from "miniflare";
import {
  ensureSchema,
  resetSchemaCache,
  SCHEMA_VERSION,
} from "../../../sovereign-worker/src/schema";
import type { D1Database as SovereignD1Database } from "../../../sovereign-worker/src/types";
import { BYOC_SOVEREIGN_WORKER_MJS } from "../../src/saas/generated-sovereign-worker";

interface SovereignModule {
  queue(batch:unknown,env:Record<string,unknown>):Promise<void>;
  email(message: unknown, env: Record<string, unknown>, ctx?: unknown): Promise<void>;
  fetch(request: Request, env: Record<string, unknown>, ctx?: unknown): Promise<Response>;
}

const ACCESS_KEY = "sk_sovereign_v3_test_key_0123456789abcdef";
const AUTH_HEADERS = { Authorization: `Bearer ${ACCESS_KEY}` };

let bundleSeq = 0;
async function loadBundle(): Promise<SovereignModule> {
  bundleSeq += 1;
  const source = `/* sovereign-v3-instance-${bundleSeq} */\n${BYOC_SOVEREIGN_WORKER_MJS}`;
  const url = `data:text/javascript;base64,${Buffer.from(source, "utf8").toString("base64")}`;
  const mod = (await import(/* @vite-ignore */ url)) as { default: SovereignModule };
  return mod.default;
}

function makeRawEmailMessage(opts: { from: string; to: string; raw: string }) {
  const bytes = new TextEncoder().encode(opts.raw);
  const raw = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return {
    from: opts.from,
    to: opts.to,
    headers: new Headers({ from: opts.from, to: opts.to }),
    raw,
    rawSize: bytes.byteLength,
    setReject: () => {},
  };
}

function req(path: string, init?: RequestInit): Request {
  return new Request(`https://mail.customer.example${path}`, init);
}

describe("Sovereign Worker Schema v3 & Structured Authentication-Results", () => {
  describe("mime.ts structured Authentication-Results parsing (via built Sovereign bundle)", () => {
    it("parses spf, dkim, dmarc and raw header while preserving legacy authVerdict and extracting mailbox address/domain", async () => {
      const mf = new Miniflare({
        script: `export default { fetch() { return new Response("ok"); } }`,
        modules: true,
        compatibilityDate: "2024-12-30",
        d1Databases: { DB: "sovereign-mime-auth-db" },
        r2Buckets: { MAIL_BUCKET: "sovereign-mime-auth-r2" },
      });
      try {
        const db = (await mf.getD1Database("DB")) as unknown as D1Database;
        const r2 = (await mf.getR2Bucket("MAIL_BUCKET")) as unknown as R2Bucket;
        const env = { DB: db, MAIL_BUCKET: r2, OWNER_ACCESS_KEY: ACCESS_KEY };
        const mod = await loadBundle();

        const cases = [
          {
            id: "multi-dkim",
            to: "Sales@Beta.Example",
            headerTo: "Alice <Sales@Beta.Example>, other@gamma.example",
            authHeader:
              "mx.cloudflare.net; spf=pass (domain of sender.example) smtp.mailfrom=sender.example; dkim=fail header.d=bad.example; dkim=pass header.d=sender.example; dmarc=pass action=none",
            expectedVerdict: "PASS",
            expectedResults: {
              spf: "pass",
              dkim: "pass",
              dmarc: "pass",
            },
            expectedAddr: "sales@beta.example",
            expectedDomain: "beta.example",
          },
          {
            id: "softfail-dmarc-fail",
            to: "OWNER@ALPHA.EXAMPLE",
            headerTo: "OWNER@ALPHA.EXAMPLE",
            authHeader: "mx.cloudflare.net; spf=softfail; dkim=neutral; dmarc=fail",
            expectedVerdict: "FAIL",
            expectedResults: {
              spf: "softfail",
              dkim: "neutral",
              dmarc: "fail",
            },
            expectedAddr: "owner@alpha.example",
            expectedDomain: "alpha.example",
          },
          {
            id: "temperror-permerror",
            to: "ops@alpha.example",
            headerTo: "ops@alpha.example",
            authHeader: "mx.cloudflare.net; spf=temperror; dkim=permerror; dmarc=none",
            expectedVerdict: "UNVERIFIED",
            expectedResults: {
              spf: "temperror",
              dkim: "permerror",
              dmarc: "none",
            },
            expectedAddr: "ops@alpha.example",
            expectedDomain: "alpha.example",
          },
          {
            id: "no-auth-header",
            to: "hello@alpha.example",
            headerTo: "hello@alpha.example",
            authHeader: null,
            expectedVerdict: "UNVERIFIED",
            expectedResults: {
              spf: "none",
              dkim: "none",
              dmarc: "none",
            },
            expectedAddr: "hello@alpha.example",
            expectedDomain: "alpha.example",
          },
        ];

        for (const tc of cases) {
          const lines = [
            `From: sender-${tc.id}@sender.example`,
            `To: ${tc.headerTo}`,
            `Subject: Case ${tc.id}`,
            `Message-ID: <${tc.id}@sender.example>`,
            ...(tc.authHeader ? [`Authentication-Results: ${tc.authHeader}`] : []),
            "Content-Type: text/plain; charset=utf-8",
            "",
            `Body for ${tc.id}`,
          ];
          await mod.email(
            makeRawEmailMessage({
              from: `sender-${tc.id}@sender.example`,
              to: tc.to,
              raw: lines.join("\r\n"),
            }),
            env,
          );
        }

        const listRes = await mod.fetch(req("/api/messages?limit=20", { headers: AUTH_HEADERS }), env);
        expect(listRes.status).toBe(200);
        const list = (await listRes.json()) as {
          items: Array<{ id: string; subject: string }>;
        };

        for (const tc of cases) {
          const item = list.items.find((m) => m.subject === `Case ${tc.id}`);
          expect(item, `missing message for ${tc.id}`).toBeDefined();
          const detailRes = await mod.fetch(
            req(`/api/messages/${item!.id}`, { headers: AUTH_HEADERS }),
            env,
          );
          expect(detailRes.status).toBe(200);
          const detail = (await detailRes.json()) as {
            authVerdict: string;
            authResults: { spf: string; dkim: string; dmarc: string; raw: string | null } | null;
            mailboxDomain: string | null;
            mailboxAddress: string | null;
          };
          expect(detail.authVerdict).toBe(tc.expectedVerdict);
          expect(detail.authResults).toEqual({
            ...tc.expectedResults,
            raw: tc.authHeader,
          });
          expect(detail.mailboxDomain).toBe(tc.expectedDomain);
          expect(detail.mailboxAddress).toBe(tc.expectedAddr);
        }
      } finally {
        await mf.dispose();
      }
    });
  });

  describe("Schema v3 migration from legacy v2 DB", () => {
    it("migrates v2 -> v3 idempotently, backfills mailbox_domain & mailbox_address, and creates v3 tables & indexes", async () => {
      expect(SCHEMA_VERSION).toBe(4);
      const mf = new Miniflare({
        script: `export default { fetch() { return new Response("ok"); } }`,
        modules: true,
        compatibilityDate: "2024-12-30",
        d1Databases: { DB: "sovereign-v2-upgrade-db" },
      });
      try {
        const db = (await mf.getD1Database("DB")) as unknown as D1Database;
        await db.batch([
          db.prepare("CREATE TABLE byoc_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"),
          db.prepare("INSERT INTO byoc_meta (key, value) VALUES ('schema_version', '2')"),
          db.prepare(`CREATE TABLE byoc_messages (
            id TEXT PRIMARY KEY,
            dedupe_key TEXT,
            direction TEXT NOT NULL DEFAULT 'IN',
            thread_key TEXT,
            message_id_header TEXT,
            in_reply_to TEXT,
            auth_verdict TEXT,
            sender TEXT NOT NULL,
            sender_name TEXT,
            recipient TEXT NOT NULL,
            subject TEXT NOT NULL,
            preview TEXT NOT NULL,
            text_body TEXT,
            html_body TEXT,
            otp_code TEXT,
            raw_key TEXT NOT NULL DEFAULT '',
            has_attachments INTEGER NOT NULL DEFAULT 0,
            is_read INTEGER NOT NULL DEFAULT 0,
            starred INTEGER NOT NULL DEFAULT 0,
            archived INTEGER NOT NULL DEFAULT 0,
            trashed INTEGER NOT NULL DEFAULT 0,
            is_spam INTEGER NOT NULL DEFAULT 0,
            received_at TEXT NOT NULL
          )`),
          db.prepare(`CREATE TABLE byoc_aliases (
            address TEXT PRIMARY KEY,
            label TEXT,
            status TEXT NOT NULL DEFAULT 'ACTIVE',
            created_at TEXT NOT NULL
          )`),
          db.prepare(`INSERT INTO byoc_messages (id, direction, sender, recipient, subject, preview, received_at)
            VALUES ('in-1', 'IN', 'ext@sender.example', 'Hello@Alpha.Example', 'Hi', 'Body', '2026-12-10T10:00:00.000Z')`),
          db.prepare(`INSERT INTO byoc_messages (id, direction, sender, recipient, subject, preview, received_at)
            VALUES ('out-1', 'OUT', 'Sales@Beta.Example', 'client@ext.example, cc@ext.example', 'Proposal', 'Sent', '2026-12-10T11:00:00.000Z')`),
        ]);

        resetSchemaCache();
        await ensureSchema(db as unknown as SovereignD1Database);

        const ver = await db
          .prepare("SELECT value FROM byoc_meta WHERE key = 'schema_version'")
          .first<{ value: string }>();
        expect(ver?.value).toBe("4");

        const backfilled = await db
          .prepare("SELECT id, mailbox_domain, mailbox_address FROM byoc_messages ORDER BY id ASC")
          .all<{ id: string; mailbox_domain: string | null; mailbox_address: string | null }>();
        expect(backfilled.results).toEqual([
          { id: "in-1", mailbox_domain: "alpha.example", mailbox_address: "hello@alpha.example" },
          { id: "out-1", mailbox_domain: "beta.example", mailbox_address: "sales@beta.example" },
        ]);

        const aliasCols = await db.prepare("PRAGMA table_info(byoc_aliases)").all<{ name: string }>();
        const aliasColNames = new Set((aliasCols.results ?? []).map((c) => c.name));
        expect(aliasColNames.has("from_name")).toBe(true);
        expect(aliasColNames.has("signature_html")).toBe(true);

        const tables = await db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('byoc_assignments', 'byoc_internal_notes')")
          .all<{ name: string }>();
        expect((tables.results ?? []).map((t) => t.name).sort()).toEqual([
          "byoc_assignments",
          "byoc_internal_notes",
        ]);

        const indexes = await db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_byoc_%'")
          .all<{ name: string }>();
        const idxSet = new Set((indexes.results ?? []).map((i) => i.name));
        expect(idxSet.has("idx_byoc_messages_domain_folder_rec")).toBe(true);
        expect(idxSet.has("idx_byoc_messages_domain_unread")).toBe(true);
        expect(idxSet.has("idx_byoc_messages_addr_rec")).toBe(true);
        expect(idxSet.has("idx_byoc_notes_msg")).toBe(true);
      } finally {
        await mf.dispose();
      }
    });
  });

  describe("Built Sovereign Worker v3 runtime endpoints", () => {
    let mf: Miniflare;
    let db: D1Database;
    let bucket: R2Bucket;
    let worker: SovereignModule;

    beforeAll(async () => {
      mf = new Miniflare({
        script: `export default { fetch() { return new Response("ok"); } }`,
        modules: true,
        compatibilityDate: "2024-12-30",
        d1Databases: { DB: "sovereign-v3-runtime-db" },
        r2Buckets: { MAIL_BUCKET: "sovereign-v3-runtime-bucket" },
      });
      db = (await mf.getD1Database("DB")) as unknown as D1Database;
      bucket = (await mf.getR2Bucket("MAIL_BUCKET")) as unknown as R2Bucket;
      worker = await loadBundle();
    });

    afterAll(async () => {
      await mf.dispose();
    });

    beforeEach(async () => {
      const tables = await db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'byoc_%'")
        .all<{ name: string }>();
      for (const t of tables.results ?? []) {
        if (t.name === "byoc_meta") continue;
        await db.prepare(`DELETE FROM ${t.name}`).run();
      }
    });

    it("stores authResults/mailboxDomain on ingest, excludes archived from unread, filters by domain/alias with global mailboxes[], honors alias fromName/signatureHtml on /api/send, and serves assignment/notes/correspondents", async () => {
      const sentPayloads: Array<Record<string, unknown>> = [];
      const env = {
        DB: db,
        MAIL_BUCKET: bucket,
        OWNER_ACCESS_KEY: ACCESS_KEY,
        EMAIL: {
          send: async (payload: Record<string, unknown>) => {
            sentPayloads.push(payload);
            return { messageId: "<sent-sig@beta.example>" };
          },
        },
      };

      // Ingest two domains
      await worker.email(
        makeRawEmailMessage({
          from: "alice@ext.example",
          to: "hello@alpha.example",
          raw: [
            "From: Alice <alice@ext.example>",
            "To: hello@alpha.example",
            "Message-ID: <m-alpha-1@ext.example>",
            "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass",
            "Subject: Alpha Unread",
            "",
            "Hello alpha",
          ].join("\r\n"),
        }),
        env,
      );
      await worker.email(
        makeRawEmailMessage({
          from: "bob@ext.example",
          to: "sales@beta.example",
          raw: [
            "From: Bob <bob@ext.example>",
            "To: sales@beta.example",
            "Message-ID: <m-beta-1@ext.example>",
            "Authentication-Results: mx.cloudflare.net; spf=softfail; dkim=none; dmarc=fail",
            "Subject: Beta Inquiry",
            "",
            "Interested in enterprise plan",
          ].join("\r\n"),
        }),
        env,
      );

      // Archive the alpha message (while still unread) -> unread count must exclude archived!
      const allList = (await (
        await worker.fetch(req("/api/messages?folder=inbox", { headers: AUTH_HEADERS }), env)
      ).json()) as {
        items: Array<{ id: string; mailboxDomain: string; mailboxAddress: string; authResults: Record<string, unknown> }>;
        counts: { inbox: number; unread: number };
        mailboxes: Array<{ domain: string; total: number; unread: number }>;
      };
      expect(allList.items).toHaveLength(2);
      expect(allList.counts).toMatchObject({ inbox: 2, unread: 2 });
      expect(allList.mailboxes).toEqual([
        { domain: "alpha.example", total: 1, unread: 1 },
        { domain: "beta.example", total: 1, unread: 1 },
      ]);

      const alphaMsg = allList.items.find((i) => i.mailboxDomain === "alpha.example")!;
      const betaMsg = allList.items.find((i) => i.mailboxDomain === "beta.example")!;
      expect(alphaMsg.authResults).toMatchObject({ spf: "pass", dkim: "pass", dmarc: "pass" });
      expect(betaMsg.authResults).toMatchObject({ spf: "softfail", dkim: "none", dmarc: "fail" });

      await worker.fetch(
        req(`/api/messages/${alphaMsg.id}`, {
          method: "PATCH",
          headers: { ...AUTH_HEADERS, "content-type": "application/json" },
          body: JSON.stringify({ archived: true }),
        }),
        env,
      );

      // Verify unread folder & count exclude archived message!
      const unreadRes = (await (
        await worker.fetch(req("/api/messages?folder=unread", { headers: AUTH_HEADERS }), env)
      ).json()) as { items: Array<{ id: string }>; counts: { unread: number; archived: number } };
      expect(unreadRes.items.map((i) => i.id)).toEqual([betaMsg.id]);
      expect(unreadRes.counts.unread).toBe(1);
      expect(unreadRes.counts.archived).toBe(1);

      // Filter by domain & alias, while global mailboxes[] stays complete
      const betaScoped = (await (
        await worker.fetch(
          req("/api/messages?folder=inbox&domain=beta.example&alias=sales@beta.example", {
            headers: AUTH_HEADERS,
          }),
          env,
        )
      ).json()) as {
        items: Array<{ id: string }>;
        counts: { inbox: number; archived: number };
        mailboxes: Array<{ domain: string; total: number; unread: number }>;
      };
      expect(betaScoped.items.map((i) => i.id)).toEqual([betaMsg.id]);
      expect(betaScoped.counts.inbox).toBe(1);
      expect(betaScoped.counts.archived).toBe(0);
      expect(betaScoped.mailboxes.find((m) => m.domain === "beta.example")).toEqual({
        domain: "beta.example",
        total: 1,
        unread: 1,
      });

      // Alias fromName & signatureHtml CRUD + /api/send honors them
      const createAlias = await worker.fetch(
        req("/api/aliases", {
          method: "POST",
          headers: { ...AUTH_HEADERS, "content-type": "application/json" },
          body: JSON.stringify({
            address: "sales@beta.example",
            label: "Sales Desk",
            fromName: "Beta Sales Team",
            signatureHtml: "<p>Best,<br><b>Beta Team</b></p><script>evil()</script>",
          }),
        }),
        env,
      );
      expect(createAlias.status).toBe(201);
      const aliasDto = (await createAlias.json()) as { fromName: string; signatureHtml: string };
      expect(aliasDto.fromName).toBe("Beta Sales Team");
      expect(aliasDto.signatureHtml).toContain("<b>Beta Team</b>");
      expect(aliasDto.signatureHtml).not.toContain("<script>");

      const send = (from = "sales@beta.example") => worker.fetch(
        req("/api/send", {
          method: "POST",
          headers: { ...AUTH_HEADERS, "content-type": "application/json", "Idempotency-Key": "same-request" },
          body: JSON.stringify({
            from,
            to: "bob@ext.example",
            cc: ["cc@ext.example"],
            bcc: ["private@ext.example"],
            subject: "Re: Beta Inquiry",
            text: "Happy to help!",
          }),
        }),
        env,
      );
      expect((await send("unregistered@beta.example")).status).toBe(403);
      expect(sentPayloads).toHaveLength(0);
      const sendRes = await send();
      expect(sendRes.status).toBe(201);
      expect(await (await send()).json()).toEqual(await sendRes.json());
      expect(sentPayloads).toHaveLength(1);
      expect(sentPayloads[0]?.from).toEqual({ name: "Beta Sales Team", email: "sales@beta.example" });
      expect(String(sentPayloads[0]?.text)).toContain("Beta Team");
      expect(String(sentPayloads[0]?.html)).toContain("mv-signature");

      const messages = [["bob","delivered"],["cc","bounced"],["private","complained"],["bob","deferred"]]
        .map(([to,status])=>({body:{type:`cf.email.sending.message.${status}`,payload:{
          messageId:"sent-sig@beta.example",recipient:`${to}@ext.example`,bounce:{type:"hard"}}}}));
      await worker.queue({messages},env);
      await worker.queue({messages},env);
      expect((await db.prepare("SELECT address,status,suppressed FROM byoc_deliveries ORDER BY address").all()).results)
        .toEqual([{address:null,status:"complained",suppressed:1},{address:"bob@ext.example",status:"delivered",suppressed:0},
          {address:"cc@ext.example",status:"bounced",suppressed:1}]);
      const blocked = await worker.fetch(req("/api/send", {method:"POST",headers:{...AUTH_HEADERS,"content-type":"application/json"},
        body:JSON.stringify({from:"sales@beta.example",to:"cc@ext.example",subject:"Test",text:"Test"})}),env);
      expect(blocked.status).toBe(422);
      expect(sentPayloads).toHaveLength(1);

      // Assignment + Notes + Correspondents
      const putAssign = await worker.fetch(
        req(`/api/messages/${betaMsg.id}/assignment`, {
          method: "PUT",
          headers: { ...AUTH_HEADERS, "content-type": "application/json" },
          body: JSON.stringify({ assigneeEmail: "agent@beta.example", status: "PENDING", updatedBy: "lead@beta.example" }),
        }),
        env,
      );
      expect(putAssign.status).toBe(200);
      expect(await putAssign.json()).toMatchObject({
        assignment: {
          messageId: betaMsg.id,
          assigneeEmail: "agent@beta.example",
          status: "PENDING",
        },
      });

      const addNote = await worker.fetch(
        req(`/api/messages/${betaMsg.id}/notes`, {
          method: "POST",
          headers: { ...AUTH_HEADERS, "content-type": "application/json" },
          body: JSON.stringify({ body: "Follow up tomorrow", authorEmail: "lead@beta.example", authorName: "Lead" }),
        }),
        env,
      );
      expect(addNote.status).toBe(201);
      const noteJson = (await addNote.json()) as { note: { id: string; body: string } };
      expect(noteJson.note.body).toBe("Follow up tomorrow");

      const detail = (await (
        await worker.fetch(req(`/api/messages/${betaMsg.id}`, { headers: AUTH_HEADERS }), env)
      ).json()) as {
        assignment: { assigneeEmail: string } | null;
        notes: Array<{ id: string; body: string }>;
      };
      expect(detail.assignment?.assigneeEmail).toBe("agent@beta.example");
      expect(detail.notes).toHaveLength(1);

      const delNote = await worker.fetch(
        req(`/api/messages/${betaMsg.id}/notes/${noteJson.note.id}`, {
          method: "DELETE",
          headers: AUTH_HEADERS,
        }),
        env,
      );
      expect(delNote.status).toBe(200);

      const corr = (await (
        await worker.fetch(req("/api/correspondents", { headers: AUTH_HEADERS }), env)
      ).json()) as { items: Array<{ address: string; outgoing: boolean }> };
      expect(corr.items.map((c) => c.address)).toContain("bob@ext.example");
      expect(corr.items.find((c) => c.address === "bob@ext.example")?.outgoing).toBe(true);
    });
  });
});
