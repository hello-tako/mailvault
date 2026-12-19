// Build an isolated config, or rehearse migration and restore entirely inside new local storage.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "./cf-infra.mjs";

const worker = fileURLToPath(new URL("../../apps/worker/", import.meta.url));
const prod = parseJsonc(readFileSync(join(worker, "wrangler.jsonc"), "utf8"));
const render = process.argv[2] === "--render";
assert(
  process.argv.length === 2 || (render && process.argv.length === 3),
  "Use no arguments for local or --render for a staging config",
);
const account = render ? process.env.STAGING_ACCOUNT_ID : "0".repeat(32);
const zone = render ? process.env.STAGING_ZONE : "staging.invalid";
const database = render ? process.env.STAGING_D1_ID : "00000000-0000-4000-8000-000000000039";
assert(
  /^[0-9a-f]{32}$/.test(account) && account !== prod.vars.CF_ACCOUNT_ID,
  "Separate STAGING_ACCOUNT_ID required",
);
assert(
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(database) &&
    !prod.d1_databases.some((d) => d.database_id === database),
  "Separate STAGING_D1_ID required",
);
assert(
  zone &&
    /^(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z]{2,63}$/.test(zone) &&
    !prod.routes.some((r) => ("." + zone).endsWith("." + r.pattern.replace(/^mail\./, ""))),
  "Separate STAGING_ZONE required",
);
if (render && process.env.CLOUDFLARE_ACCOUNT_ID)
  assert(process.env.CLOUDFLARE_ACCOUNT_ID === account, "Conflicting Wrangler account override");
const host = "mail." + zone;
const dir = mkdtempSync(join(tmpdir(), "mailvault-stage-"));
const config = join(dir, "wrangler.jsonc");
const db = "mail-vault-staging-db";
const bucket = "mail-vault-staging-storage";
const queues = structuredClone(prod.queues);
for (const q of [...queues.producers, ...queues.consumers]) {
  q.queue = "staging-" + q.queue;
  if (q.dead_letter_queue) q.dead_letter_queue = "staging-" + q.dead_letter_queue;
}
const vars = {
  ENVIRONMENT: "staging",
  DEV_AUTH_BYPASS: "false",
  MAIL_WORKER_NAME: "mail-vault-staging",
  APP_ORIGIN: "https://" + host,
  SAAS_PUBLIC_HOSTS: host,
  CF_ACCOUNT_ID: account,
  DELIVERY_EVENTS_QUEUE: "staging-mail-delivery-events",
  DODO_PAYMENTS_ENV: "test",
};
for (const tier of ["PRO", "TEAM", "AGENCY"]) {
  const key = "DODO_PRODUCT_" + tier;
  const id = render ? process.env["STAGING_" + key] : "pdt_mock_" + tier;
  assert(
    id &&
      /^pdt_[a-zA-Z0-9_]+$/.test(id) &&
      !Object.values(prod.vars).includes(id) &&
      !Object.values(vars).includes(id),
    "Distinct sandbox product required for STAGING_" + key,
  );
  vars[key] = id;
}
const migrations = join(dir, "migrations");
mkdirSync(migrations);
for (const f of readdirSync(join(worker, "migrations")).filter((f) => f.endsWith(".sql"))) {
  if (render || f < "0039") copyFileSync(join(worker, "migrations", f), join(migrations, f));
}
const conf = {
  name: vars.MAIL_WORKER_NAME,
  main: join(worker, "src/index.ts"),
  compatibility_date: prod.compatibility_date,
  compatibility_flags: prod.compatibility_flags,
  workers_dev: false,
  preview_urls: false,
  ...(render ? { account_id: account, routes: [{ pattern: host, custom_domain: true }] } : {}),
  vars,
  queues,
  durable_objects: prod.durable_objects,
  migrations: prod.migrations,
  triggers: prod.triggers,
  assets: { ...prod.assets, directory: join(worker, "../web/dist") },
  d1_databases: [
    { binding: "DB", database_name: db, database_id: database, migrations_dir: "migrations" },
  ],
  r2_buckets: [{ binding: "MAIL_BUCKET", bucket_name: bucket }],
};
writeFileSync(config, JSON.stringify(conf, null, 2));
console.log(config);
if (render) process.exit(0);
writeFileSync(
  join(dir, ".dev.vars"),
  "ENCRYPTION_MASTER_KEY=" + randomBytes(32).toString("hex") + "\n",
  { mode: 0o600 },
);
const run = (cmd, args, input) =>
  execFileSync(cmd, args, {
    cwd: dir,
    input,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      WRANGLER_SEND_METRICS: "false",
      CI: "1",
    },
  }).trim();
const wrangler = (...args) =>
  run(join(worker, "node_modules/.bin/wrangler"), [...args, "--local", "--config", config]);
const apply = () => wrangler("d1", "migrations", "apply", db);
const sql = (command) =>
  JSON.parse(wrangler("d1", "execute", db, "--command", command, "--json"))[0].results;
apply();
wrangler("d1", "execute", db, "--file", join(worker, "scripts/seed.sql"));
assert.equal(sql("SELECT COUNT(*) AS n FROM d1_migrations")[0].n, 38);
const fixture = join(worker, "test/fixtures/parsed-body-stress.json");
const key = bucket + "/parsed/seed-body-stress.json";
wrangler("r2", "object", "put", key, "--file", fixture);
const store = join(dir, ".wrangler/state/v3");
const backup = join(dir, "backup-0038");
mkdirSync(backup);
cpSync(store, join(backup, "state"), { recursive: true });
copyFileSync(config, join(backup, "wrangler.jsonc"));
writeFileSync(join(backup, "dns.json"), JSON.stringify({ zone, local: true, records: [] }));
const start = performance.now();
const migration = "0039_commercial_reliability.sql";
copyFileSync(join(worker, "migrations", migration), join(migrations, migration));
apply();
const post = sql(
  "SELECT (SELECT count(*) FROM d1_migrations) AS migrations,(SELECT COUNT(*) FROM sqlite_master WHERE type='trigger') AS triggers,(SELECT COUNT(*) FROM pragma_foreign_key_check) AS violations,(SELECT count(*) FROM billing_inbox) AS pending",
);
assert.equal(post[0].migrations, 39);
assert.equal(post[0].violations, 0);
assert.equal(post[0].triggers, 6);
assert.equal(
  sql(
    "SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('fleet_canary','fleet_cohort','billing_inbox','billing_review_log','byoc_sends','billing_refunds','plan_revisions')",
  )[0].n,
  7,
);
assert.equal(post[0].pending, 0);
assert.equal(
  sql("SELECT name FROM sqlite_master WHERE type='trigger' AND name='pin_invoice_plan'").length,
  1,
);
// D1 rejects integrity_check. Inspect the offline SQLite files after Wrangler exits.
function integrity(root) {
  const path = join(root, "d1");
  const files = readdirSync(path, { recursive: true }).filter((f) => f.endsWith(".sqlite"));
  assert(files.length > 0);
  for (const file of files)
    assert.equal(run("sqlite3", ["-readonly", join(path, file), "PRAGMA integrity_check;"]), "ok");
}
integrity(store);
const restore = join(dir, "restore");
const restoreAt = performance.now();
cpSync(join(backup, "state"), join(restore, "v3"), { recursive: true });
integrity(join(restore, "v3"));
const restored = JSON.parse(
  wrangler(
    "d1",
    "execute",
    db,
    "--persist-to",
    restore,
    "--command",
    "SELECT (SELECT count(*) FROM d1_migrations) AS migrations,(SELECT count(*) FROM aliases) AS aliases,(SELECT count(*) FROM pragma_foreign_key_check) AS violations",
    "--json",
  ),
)[0].results[0];
assert(restored.migrations === 38 && restored.aliases > 0 && restored.violations === 0);
wrangler("r2", "object", "get", key, "--persist-to", restore, "--file", "restored.json");
assert.deepEqual(readFileSync(join(dir, "restored.json")), readFileSync(fixture));
console.log(
  JSON.stringify({
    post,
    restored,
    restoreMs: Math.round(performance.now() - restoreAt),
    totalMs: Math.round(performance.now() - start),
  }),
);
