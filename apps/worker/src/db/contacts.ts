import { newId, nowIso } from "../lib/util";
import { notFound } from "../lib/errors";

/**
 * The owner's own address book & VIP Contacts Hub (B10 + Phase 4): addresses chosen and kept,
 * with VIP prioritization offered first by the composer's autocomplete.
 */

export interface Contact {
  id: string;
  address: string;
  name: string | null;
  note: string | null;
  isVip: boolean;
  org: string | null;
  phone: string | null;
  createdAt: string;
  updatedAt: string;
}

function toContact(r: Record<string, unknown>): Contact {
  return {
    id: String(r.id),
    address: String(r.address),
    name: (r.name as string | null) ?? null,
    note: (r.note as string | null) ?? null,
    isVip: Number(r.is_vip ?? 0) === 1,
    org: (r.org as string | null) ?? null,
    phone: (r.phone as string | null) ?? null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export async function listContacts(
  db: D1Database,
  q?: string,
  opts: { vipOnly?: boolean } = {},
): Promise<Contact[]> {
  const escaped = (q ?? "").replace(/[\\%_]/g, (c) => `\\${c}`);
  const like = `%${escaped}%`;
  const where: string[] = [];
  const params: unknown[] = [];
  if (q) {
    params.push(like);
    where.push(
      `(address LIKE ?${params.length} ESCAPE '\\' OR name LIKE ?${params.length} ESCAPE '\\' OR COALESCE(org, '') LIKE ?${params.length} ESCAPE '\\')`,
    );
  }
  if (opts.vipOnly) {
    where.push(`is_vip = 1`);
  }
  const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const stmt = db.prepare(
    `SELECT * FROM contacts ${clause} ORDER BY is_vip DESC, address ASC LIMIT 200`,
  );
  const { results } = await (params.length > 0 ? stmt.bind(...params) : stmt).all<Record<string, unknown>>();
  return (results ?? []).map(toContact);
}

/** Upsert by address: saving the same sender twice is an update, never a duplicate. */
export async function upsertContact(
  db: D1Database,
  input: {
    address: string;
    name?: string | null;
    note?: string | null;
    isVip?: boolean;
    org?: string | null;
    phone?: string | null;
  },
): Promise<Contact> {
  const address = input.address.trim().toLowerCase();
  const now = nowIso();
  const id = newId();
  const vipFlag = input.isVip === undefined ? null : input.isVip ? 1 : 0;
  await db
    .prepare(
      `INSERT INTO contacts (id, address, name, note, is_vip, org, phone, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, COALESCE(?5, 0), ?6, ?7, ?8, ?8)
       ON CONFLICT(address) DO UPDATE SET
         name = COALESCE(excluded.name, contacts.name),
         note = COALESCE(excluded.note, contacts.note),
         is_vip = CASE WHEN ?5 IS NULL THEN contacts.is_vip ELSE ?5 END,
         org = COALESCE(excluded.org, contacts.org),
         phone = COALESCE(excluded.phone, contacts.phone),
         updated_at = excluded.updated_at`,
    )
    .bind(
      id,
      address,
      input.name ?? null,
      input.note ?? null,
      vipFlag,
      input.org ?? null,
      input.phone ?? null,
      now,
    )
    .run();
  const row = await db
    .prepare(`SELECT * FROM contacts WHERE address = ?1`)
    .bind(address)
    .first<Record<string, unknown>>();
  return row
    ? toContact(row)
    : {
        id,
        address,
        name: input.name ?? null,
        note: input.note ?? null,
        isVip: Boolean(input.isVip),
        org: input.org ?? null,
        phone: input.phone ?? null,
        createdAt: now,
        updatedAt: now,
      };
}

export async function updateContact(
  db: D1Database,
  id: string,
  patch: {
    name?: string | null;
    note?: string | null;
    isVip?: boolean;
    org?: string | null;
    phone?: string | null;
  },
): Promise<Contact> {
  const existing = await db
    .prepare(`SELECT * FROM contacts WHERE id = ?1`)
    .bind(id)
    .first<Record<string, unknown>>();
  if (!existing) throw notFound("Contact not found");

  const sets: string[] = [];
  const binds: unknown[] = [id];
  const put = (col: string, val: unknown) => {
    binds.push(val);
    sets.push(`${col} = ?${binds.length}`);
  };
  if ("name" in patch) put("name", patch.name ?? null);
  if ("note" in patch) put("note", patch.note ?? null);
  if ("isVip" in patch) put("is_vip", patch.isVip ? 1 : 0);
  if ("org" in patch) put("org", patch.org ?? null);
  if ("phone" in patch) put("phone", patch.phone ?? null);
  if (sets.length > 0) {
    put("updated_at", nowIso());
    await db
      .prepare(`UPDATE contacts SET ${sets.join(", ")} WHERE id = ?1`)
      .bind(...binds)
      .run();
  }
  const updated = await db
    .prepare(`SELECT * FROM contacts WHERE id = ?1`)
    .bind(id)
    .first<Record<string, unknown>>();
  return toContact(updated ?? existing);
}

export async function deleteContact(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare(`DELETE FROM contacts WHERE id = ?1`).bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}
