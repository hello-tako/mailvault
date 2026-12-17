#!/usr/bin/env node
/**
 * Read-only R2 object inventory & checksum manifest exporter.
 *
 * Lists every object in a Cloudflare R2 bucket via the REST API (without downloading
 * object bodies) and writes a deterministic JSON manifest containing key, size, ETag,
 * and upload timestamp. Use alongside `rclone sync` or cross-account R2 replication
 * to verify object-level completeness during disaster recovery.
 *
 * Usage:
 *   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... \
 *     node scripts/ops/r2-manifest-backup.mjs --bucket=mail-vault-storage --output=r2-manifest.json [--prefix=]
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const API = "https://api.cloudflare.com/client/v4";

export function parseR2ManifestArgs(argv) {
  let bucket = "mail-vault-storage";
  let output = "";
  let prefix = "";
  let dryRun = false;
  for (const arg of argv) {
    if (arg.startsWith("--bucket=")) bucket = arg.slice(9);
    else if (arg.startsWith("--output=")) output = arg.slice(9);
    else if (arg.startsWith("--prefix=")) prefix = arg.slice(9);
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--help" || arg === "-h") return { help: true };
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return { help: false, bucket, output, prefix, dryRun };
}

export async function buildR2Manifest({ accountId, token, bucket, prefix = "", fetchImpl = fetch }) {
  const objects = [];
  let cursor = "";
  let totalBytes = 0;

  for (let page = 0; page < 10_000; page += 1) {
    const url = new URL(
      `${API}/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(bucket)}/objects`,
    );
    url.searchParams.set("per_page", "1000");
    if (prefix) url.searchParams.set("prefix", prefix);
    if (cursor) url.searchParams.set("cursor", cursor);

    const res = await fetchImpl(url.toString(), {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`Cloudflare R2 list failed with HTTP ${res.status}`);
    }
    const body = await res.json();
    if (!body?.success) {
      throw new Error("Cloudflare R2 list returned success=false");
    }
    const items = Array.isArray(body.result) ? body.result : [];
    for (const item of items) {
      const size = Number(item.size ?? 0);
      totalBytes += size;
      objects.push({
        key: String(item.key ?? ""),
        size,
        etag: String(item.etag ?? ""),
        uploaded: String(item.uploaded ?? ""),
      });
    }
    const nextCursor = body.result_info?.cursor;
    const truncated = Boolean(body.result_info?.is_truncated && nextCursor);
    if (!truncated) break;
    cursor = String(nextCursor);
  }

  objects.sort((a, b) => a.key.localeCompare(b.key));
  const digest = createHash("sha256")
    .update(objects.map((o) => `${o.key}|${o.size}|${o.etag}`).join("\n"))
    .digest("hex");

  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    bucket,
    prefix,
    objectCount: objects.length,
    totalBytes,
    inventorySha256: digest,
    objects,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseR2ManifestArgs(process.argv.slice(2));
    if (opts.help || (!opts.output && !opts.dryRun)) {
      console.log(
        "Usage: node scripts/ops/r2-manifest-backup.mjs --bucket=<name> --output=<file.json> [--prefix=] [--dry-run]",
      );
      process.exit(opts.help ? 0 : 2);
    }
    const token = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN || "";
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID || "";
    if (!token || !accountId) {
      throw new Error("Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID before running.");
    }
    const manifest = await buildR2Manifest({ accountId, token, bucket: opts.bucket, prefix: opts.prefix });
    if (opts.dryRun) {
      console.log(
        `DRY-RUN r2-manifest: bucket=${manifest.bucket} objects=${manifest.objectCount} bytes=${manifest.totalBytes} sha256=${manifest.inventorySha256.slice(0, 16)}...`,
      );
    } else {
      const outPath = resolve(opts.output);
      writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
      console.log(
        `OK    r2-manifest: wrote ${outPath} (${manifest.objectCount} objects, ${manifest.totalBytes} bytes, sha256=${manifest.inventorySha256.slice(0, 16)}...)`,
      );
    }
  } catch (err) {
    console.error(`FAIL  ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
