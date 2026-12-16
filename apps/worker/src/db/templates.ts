import type {
  CreateMailTemplateInput,
  MailTemplate,
  UpdateMailTemplateInput,
} from "@mailvault/shared";
import { notFound } from "../lib/errors";
import { newId, nowIso } from "../lib/util";
import { sanitizeEmailHtmlAsync } from "../security/sanitize-html";

interface TemplateRow {
  id: string;
  name: string;
  subject: string;
  body_text: string;
  body_html: string | null;
  shortcut: string | null;
  created_at: string;
  updated_at: string;
}

function toTemplate(row: TemplateRow): MailTemplate {
  return {
    id: row.id,
    name: row.name,
    subject: row.subject,
    bodyText: row.body_text,
    bodyHtml: row.body_html ?? null,
    shortcut: row.shortcut ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listMailTemplates(db: D1Database): Promise<MailTemplate[]> {
  const { results } = await db
    .prepare(`SELECT * FROM mail_templates ORDER BY name ASC, updated_at DESC LIMIT 200`)
    .all<TemplateRow>();
  return (results ?? []).map(toTemplate);
}

export async function createMailTemplate(
  db: D1Database,
  input: CreateMailTemplateInput,
): Promise<MailTemplate> {
  const id = newId();
  const now = nowIso();
  const cleanHtml = input.bodyHtml
    ? await sanitizeEmailHtmlAsync(input.bodyHtml, { allowRemoteImages: true, keepCidImages: false })
    : null;
  await db
    .prepare(
      `INSERT INTO mail_templates (id, name, subject, body_text, body_html, shortcut, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)`,
    )
    .bind(
      id,
      input.name.trim(),
      input.subject ?? "",
      input.bodyText ?? "",
      cleanHtml,
      input.shortcut?.trim() || null,
      now,
    )
    .run();

  return {
    id,
    name: input.name.trim(),
    subject: input.subject ?? "",
    bodyText: input.bodyText ?? "",
    bodyHtml: cleanHtml,
    shortcut: input.shortcut?.trim() || null,
    createdAt: now,
    updatedAt: now,
  };
}

export async function updateMailTemplate(
  db: D1Database,
  id: string,
  patch: UpdateMailTemplateInput,
): Promise<MailTemplate> {
  const existing = await db
    .prepare(`SELECT * FROM mail_templates WHERE id = ?1`)
    .bind(id)
    .first<TemplateRow>();
  if (!existing) throw notFound("Template not found");

  const nextName = patch.name?.trim() || existing.name;
  const nextSubject = patch.subject !== undefined ? patch.subject : existing.subject;
  const nextText = patch.bodyText !== undefined ? patch.bodyText : existing.body_text;
  const nextHtml =
    patch.bodyHtml === undefined
      ? existing.body_html
      : patch.bodyHtml
        ? await sanitizeEmailHtmlAsync(patch.bodyHtml, { allowRemoteImages: true, keepCidImages: false })
        : null;
  const nextShortcut =
    patch.shortcut === undefined ? existing.shortcut : (patch.shortcut?.trim() || null);
  const now = nowIso();

  await db
    .prepare(
      `UPDATE mail_templates
          SET name = ?2, subject = ?3, body_text = ?4, body_html = ?5, shortcut = ?6, updated_at = ?7
        WHERE id = ?1`,
    )
    .bind(id, nextName, nextSubject, nextText, nextHtml, nextShortcut, now)
    .run();

  return {
    id,
    name: nextName,
    subject: nextSubject,
    bodyText: nextText,
    bodyHtml: nextHtml,
    shortcut: nextShortcut,
    createdAt: existing.created_at,
    updatedAt: now,
  };
}

export async function deleteMailTemplate(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare(`DELETE FROM mail_templates WHERE id = ?1`).bind(id).run();
  return Number(res.meta.changes ?? 0) > 0;
}
