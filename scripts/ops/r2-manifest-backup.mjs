#!/usr/bin/env node
/**
 * Read-only R2 object inventory & checksum manifest exporter.
 *
 * --output lists metadata only. --snapshot downloads bytes into a new private
 * directory on encrypted storage. --verify checks against an independently saved digest.
 *
 * Usage:
 *   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... \
 *     node scripts/ops/r2-manifest-backup.mjs --bucket=mail-vault-storage --output=r2-manifest.json [--prefix=]
 */
import { createHash } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { pipeline } from "node:stream/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const API = "https://api.cloudflare.com/client/v4";

export function parseR2ManifestArgs(argv) {
  let bucket = "mail-vault-storage";
  let output = "";
  let prefix = "";
  let dryRun = false;
  let snapshot = "";
  for (const arg of argv) {
    if (arg.startsWith("--bucket=")) bucket = arg.slice(9);
    else if (arg.startsWith("--output=")) output = arg.slice(9);
    else if (arg.startsWith("--prefix=")) prefix = arg.slice(9);
    else if (arg.startsWith("--snapshot=")) snapshot = arg.slice(11);
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--help" || arg === "-h") return { help: true };
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (snapshot && (dryRun || output))
    throw new Error("Use --snapshot alone, without --dry-run or --output");
  return { help: false, bucket, output, prefix, dryRun, snapshot };
}

export async function buildR2Manifest({
  accountId,
  token,
  bucket,
  prefix = "",
  fetchImpl = fetch,
}) {
  const objects = [];
  const keys = new Set();
  const cursors = new Set();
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
      redirect: "error",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`Cloudflare R2 list failed with HTTP ${res.status}`);
    }
    const body = await res.json();
    if (body?.success !== true) {
      throw new Error("Cloudflare R2 list returned success=false");
    }
    if (!Array.isArray(body.result)) throw new Error("Invalid R2 listing");
    for (const item of body.result) {
      const { key, size, etag } = item;
      const uploaded = item.last_modified ?? item.uploaded;
      if (
        !key ||
        typeof key !== "string" ||
        !key.startsWith(prefix) ||
        keys.has(key) ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        !etag ||
        typeof etag !== "string" ||
        typeof uploaded !== "string" ||
        !Number.isFinite(Date.parse(uploaded))
      ) {
        throw new Error("Invalid or duplicate R2 object metadata");
      }
      keys.add(key);
      totalBytes += size;
      objects.push({ key, size, etag, uploaded });
    }
    const next = body.result_info?.cursor;
    if (!next && !body.result_info?.is_truncated) {
      if (body.result.length >= 1000 && body.result_info?.is_truncated !== false)
        throw new Error("Incomplete R2 pagination");
      break;
    }
    if (!next || typeof next !== "string" || cursors.has(next) || page === 9999) {
      throw new Error("Incomplete R2 pagination");
    }
    cursors.add(next);
    cursor = next;
  }

  objects.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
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

async function hashStream(stream) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of stream) {
    hash.update(chunk);
    bytes += chunk.byteLength;
  }
  return { bytes, hash: hash.digest("hex") };
}

// Keys are metadata only. Object names must never become filesystem paths.
export async function verifySnapshot(directory, expectedHash) {
  const raw = readFileSync(resolve(directory, "manifest.json"));
  if (createHash("sha256").update(raw).digest("hex") !== expectedHash)
    throw new Error("Manifest checksum mismatch");
  const manifest = JSON.parse(raw);
  if (
    manifest.version !== 2 ||
    !Array.isArray(manifest.objects) ||
    manifest.objects.length !== manifest.objectCount
  ) {
    throw new Error("Invalid R2 snapshot");
  }
  let total = 0;
  for (const [i, object] of manifest.objects.entries()) {
    const { bytes, hash } = await hashStream(createReadStream(resolve(directory, i + ".blob")));
    if (object.size !== bytes || object.sha256 !== hash)
      throw new Error("Object checksum mismatch at " + i);
    total += bytes;
  }
  if (total !== manifest.totalBytes) throw new Error("Snapshot byte count mismatch");
  return manifest;
}

export async function snapshotR2(directory, opts) {
  const { accountId, bucket, token, fetchImpl = fetch } = opts;
  const manifest = await buildR2Manifest(opts);
  mkdirSync(directory, { mode: 0o700 });
  // ponytail: one object at a time. Bound concurrency only after measuring API rate limits.
  for (const [i, object] of manifest.objects.entries()) {
    if (object.key === "." || object.key === "..") throw new Error("Unsupported R2 key");
    const path = [accountId, "r2", "buckets", bucket, "objects", object.key]
      .map(encodeURIComponent)
      .join("/");
    const response = await fetchImpl(API + "/accounts/" + path, {
      method: "GET",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/octet-stream",
        "Accept-Encoding": "identity",
      },
      signal: AbortSignal.timeout(60_000),
    });
    const etag = response.headers.get("etag")?.replace(/^"|"$/g, "");
    if (response.status !== 200 || !response.body || etag !== object.etag) {
      throw new Error("Missing or changed object at " + i);
    }
    const file = resolve(directory, i + ".blob");
    const hash = createHash("sha256");
    let size = 0;
    await pipeline(
      response.body,
      async function* (stream) {
        for await (const chunk of stream) {
          size += chunk.byteLength;
          if (size > object.size) throw new Error("Object exceeds listed size at " + i);
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(file, { flags: "wx", mode: 0o600 }),
    );
    if (size !== object.size) throw new Error("Incomplete object at " + i);
    object.sha256 = hash.digest("hex");
    object.contentType = response.headers.get("content-type");
  }
  const check = await buildR2Manifest(opts);
  if (
    check.inventorySha256 !== manifest.inventorySha256 ||
    check.objects.some((o, i) => o.uploaded !== manifest.objects[i]?.uploaded)
  )
    throw new Error("R2 inventory changed during export");
  const raw = JSON.stringify({ ...manifest, version: 2 }) + "\n";
  const sha256 = createHash("sha256").update(raw).digest("hex");
  writeFileSync(resolve(directory, "manifest.json"), raw, { flag: "wx", mode: 0o600 });
  await verifySnapshot(directory, sha256);
  return sha256;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    if (process.argv[2] === "--verify" && process.argv.length === 5) {
      const verified = await verifySnapshot(process.argv[3], process.argv[4]);
      console.log("Verified R2 objects:", verified.objectCount, "bytes:", verified.totalBytes);
      process.exit(0);
    }
    const opts = parseR2ManifestArgs(process.argv.slice(2));
    if (opts.help || (!opts.output && !opts.dryRun && !opts.snapshot)) {
      console.log(
        "Usage: node scripts/ops/r2-manifest-backup.mjs --bucket=<name> [--output=<file.json> | --snapshot=<new-dir> | --dry-run] [--prefix=] or --verify <dir> <sha256>",
      );
      process.exit(opts.help ? 0 : 2);
    }
    const token = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN || "";
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID || "";
    if (!token || !accountId) {
      throw new Error("Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID before running.");
    }
    const source = { accountId, token, bucket: opts.bucket, prefix: opts.prefix };
    if (opts.snapshot) {
      console.log("Verified R2 snapshot SHA-256:", await snapshotR2(opts.snapshot, source));
      process.exit(0);
    }
    const manifest = await buildR2Manifest(source);
    if (opts.dryRun) {
      console.log(
        `DRY-RUN r2-manifest: bucket=${manifest.bucket} objects=${manifest.objectCount} bytes=${manifest.totalBytes} sha256=${manifest.inventorySha256.slice(0, 16)}...`,
      );
    } else {
      const outPath = resolve(opts.output);
      writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx", mode: 0o600 });
      console.log(
        `OK    r2-manifest: wrote ${outPath} (${manifest.objectCount} objects, ${manifest.totalBytes} bytes, sha256=${manifest.inventorySha256.slice(0, 16)}...)`,
      );
    }
  } catch (err) {
    console.error(`FAIL  ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
