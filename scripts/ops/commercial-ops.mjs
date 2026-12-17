#!/usr/bin/env node
/**
 * High-level Commercial Operations & Health Verification CLI for MailVault BYOC Cloud.
 * Usage:
 *   node scripts/ops/commercial-ops.mjs health
 */

const CHECKS = [
  {
    name: "SaaS Public Health (mail.tung.codes)",
    url: "https://mail.tung.codes/api/health",
    expectStatus: 200,
    assertJson: (j) => j && j.ok === true && j.checks?.d1 === "ok" && j.checks?.r2 === "ok",
  },
  {
    name: "SaaS Public Session & Google OAuth Flag (mail.tung.codes)",
    url: "https://mail.tung.codes/api/saas/session",
    expectStatus: 200,
    assertJson: (j) =>
      j &&
      j.saasRegistrationOpen === true &&
      j.googleOAuthEnabled === true &&
      j.emailSendingAvailable === true,
  },
  {
    name: "Google OAuth 2.0 PKCE Redirect (/api/saas/auth/google/start)",
    url: "https://mail.tung.codes/api/saas/auth/google/start",
    expectStatus: 302,
    assertHeaders: (h) => {
      const loc = h.get("location") || "";
      return loc.startsWith("https://accounts.google.com/o/oauth2/v2/auth") && loc.includes("code_challenge_method=S256");
    },
  },
  {
    name: "Commercial Plans Catalog (/api/billing/plans)",
    url: "https://mail.tung.codes/api/billing/plans",
    expectStatus: 200,
    assertJson: (j) => Array.isArray(j?.plans) && j.plans.length === 4,
  },
  {
    name: "Privacy Policy (/privacy)",
    url: "https://mail.tung.codes/privacy",
    expectStatus: 200,
    assertHeaders: (h) => (h.get("content-type") || "").includes("text/html"),
  },
  {
    name: "Terms of Service (/terms)",
    url: "https://mail.tung.codes/terms",
    expectStatus: 200,
    assertHeaders: (h) => (h.get("content-type") || "").includes("text/html"),
  },
  {
    name: "Personal Access Gate Intact (mail.tungjp.store)",
    url: "https://mail.tungjp.store/api/health",
    expectStatus: [200, 302],
  },
  {
    name: "Personal Access Gate Intact (mail.omnipos.tech)",
    url: "https://mail.omnipos.tech/api/health",
    expectStatus: [200, 302],
  },
  {
    name: "Customer Code Portal Host Isolation (code.tungjp.store)",
    url: "https://code.tungjp.store/",
    expectStatus: 404,
  },
];

async function runHealthChecks() {
  let failures = 0;
  for (const check of CHECKS) {
    try {
      const res = await fetch(check.url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
      const allowed = Array.isArray(check.expectStatus)
        ? check.expectStatus
        : [check.expectStatus];
      let ok = allowed.includes(res.status);
      let detail = `HTTP ${res.status}`;

      if (ok && check.assertHeaders) {
        ok = check.assertHeaders(res.headers);
        if (!ok) detail += " (header check failed)";
      }
      if (ok && check.assertJson) {
        const json = await res.json().catch(() => null);
        ok = Boolean(check.assertJson(json));
        detail += ok ? " (JSON verified)" : ` (unexpected JSON: ${JSON.stringify(json)})`;
      }

      if (ok) {
        console.log(`PASS  ${check.name} -> ${detail}`);
      } else {
        failures += 1;
        console.error(`FAIL  ${check.name} -> expected ${allowed.join("/")}, got ${detail}`);
      }
    } catch (err) {
      failures += 1;
      console.error(`FAIL  ${check.name} -> ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (failures > 0) {
    console.error(`\n${failures} commercial ops verification check(s) failed.`);
    process.exit(1);
  }
  console.log(`\nAll ${CHECKS.length} commercial ops verification checks passed.`);
}

const cmd = process.argv[2] || "health";
if (cmd === "health") {
  await runHealthChecks();
} else {
  console.error(`Unknown subcommand: ${cmd}. Use: health`);
  process.exit(2);
}
