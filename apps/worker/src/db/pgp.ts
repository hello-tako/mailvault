import type { PgpKeyRecord, UploadPgpKeyInput } from "@mailvault/shared";
import { newId, nowIso } from "../lib/util";

interface PgpKeyRow {
  id: string;
  workspace_id: string;
  owner_email: string;
  label: string;
  fingerprint: string;
  algorithm: string;
  armored_public_key: string;
  encrypted_private_key: string | null;
  is_primary: number;
  created_at: string;
  updated_at: string;
}

function toPgpKey(r: PgpKeyRow, includeEncryptedBackup = false): PgpKeyRecord {
  return {
    id: r.id,
    ownerEmail: r.owner_email,
    label: r.label,
    fingerprint: r.fingerprint,
    algorithm: r.algorithm,
    armoredPublicKey: r.armored_public_key,
    hasEncryptedPrivateBackup: Boolean(r.encrypted_private_key),
    ...(includeEncryptedBackup ? { encryptedPrivateKey: r.encrypted_private_key } : {}),
    isPrimary: r.is_primary === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export async function listPgpKeys(
  db: D1Database,
  workspaceId: string,
  actorEmail?: string,
): Promise<PgpKeyRecord[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM pgp_keys WHERE workspace_id = ?1 ORDER BY is_primary DESC, created_at DESC LIMIT 50`,
    )
    .bind(workspaceId)
    .all<PgpKeyRow>();
  const normalizedActor = actorEmail?.trim().toLowerCase() ?? "";
  return (results ?? []).map((r) =>
    toPgpKey(r, Boolean(normalizedActor && r.owner_email.toLowerCase() === normalizedActor)),
  );
}

export async function savePgpKey(
  db: D1Database,
  workspaceId: string,
  ownerEmail: string,
  input: UploadPgpKeyInput,
): Promise<PgpKeyRecord> {
  const id = newId();
  const now = nowIso();
  const email = ownerEmail.toLowerCase();

  if (input.isPrimary) {
    await db
      .prepare(`UPDATE pgp_keys SET is_primary = 0 WHERE workspace_id = ?1 AND owner_email = ?2`)
      .bind(workspaceId, email)
      .run();
  }

  await db
    .prepare(
      `INSERT INTO pgp_keys (
         id, workspace_id, owner_email, label, fingerprint, algorithm,
         armored_public_key, encrypted_private_key, is_primary, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)`,
    )
    .bind(
      id,
      workspaceId,
      email,
      input.label,
      input.fingerprint.toUpperCase(),
      input.algorithm,
      input.armoredPublicKey,
      input.encryptedPrivateKey ?? null,
      input.isPrimary ? 1 : 0,
      now,
    )
    .run();

  return {
    id,
    ownerEmail: email,
    label: input.label,
    fingerprint: input.fingerprint.toUpperCase(),
    algorithm: input.algorithm,
    armoredPublicKey: input.armoredPublicKey,
    hasEncryptedPrivateBackup: Boolean(input.encryptedPrivateKey),
    encryptedPrivateKey: input.encryptedPrivateKey ?? null,
    isPrimary: input.isPrimary,
    createdAt: now,
    updatedAt: now,
  };
}

export async function lookupPublicPgpKey(
  db: D1Database,
  email: string,
): Promise<PgpKeyRecord | null> {
  const row = await db
    .prepare(
      `SELECT * FROM pgp_keys
        WHERE lower(owner_email) = lower(?1)
        ORDER BY is_primary DESC, created_at DESC
        LIMIT 1`,
    )
    .bind(email.trim())
    .first<PgpKeyRow>();
  return row ? toPgpKey(row, false) : null;
}

export async function deletePgpKey(
  db: D1Database,
  workspaceId: string,
  id: string,
  ownerEmail: string,
): Promise<boolean> {
  const res = await db
    .prepare(`DELETE FROM pgp_keys WHERE id = ?1 AND workspace_id = ?2 AND lower(owner_email) = lower(?3)`)
    .bind(id, workspaceId, ownerEmail.trim())
    .run();
  return Number(res.meta.changes ?? 0) > 0;
}
