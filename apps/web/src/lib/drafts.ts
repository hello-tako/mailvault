/**
 * One compose draft, kept on the device the owner is typing on.
 *
 * A draft is a convenience, not a record: it lives in localStorage only, it is never sent
 * anywhere, and clearing it is always safe. Replies are anchored to the message they
 * answer and stay out of this entirely — the draft slot belongs to "I started writing
 * something and got interrupted".
 */
export interface ComposeDraft {
  from: string;
  to: string;
  cc: string;
  subject: string;
  text: string;
  savedAt: string;
}

export type ComposeDraftFields = Omit<ComposeDraft, "savedAt">;

export interface LocalDraftEntry {
  /** Exact localStorage key, used for removal. */
  storageKey: string;
  /** Null is the standalone compose slot; other values are dock slot IDs. */
  slot: string | null;
  draft: ComposeDraft;
}

const KEY = "mailvault-draft";

export function readDraft(slot = KEY): ComposeDraft | null {
  try {
    const raw = localStorage.getItem(slot || KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ComposeDraft>;
    if (typeof parsed.from !== "string") return null;
    return {
      from: parsed.from,
      to: typeof parsed.to === "string" ? parsed.to : "",
      cc: typeof parsed.cc === "string" ? parsed.cc : "",
      subject: typeof parsed.subject === "string" ? parsed.subject : "",
      text: typeof parsed.text === "string" ? parsed.text : "",
      savedAt: typeof parsed.savedAt === "string" ? parsed.savedAt : "",
    };
  } catch {
    return null;
  }
}

export function saveDraft(fields: ComposeDraftFields, slot = KEY): void {
  try {
    localStorage.setItem(slot || KEY, JSON.stringify({ ...fields, savedAt: new Date().toISOString() }));
  } catch {
    // Quota or privacy mode: losing a draft beats crashing the composer.
  }
}

export function clearDraft(slot = KEY): void {
  try {
    localStorage.removeItem(slot || KEY);
  } catch {
    /* nothing to do */
  }
}

/** List only non-empty local compose drafts; server-side replies/forwards are not included. */
export function listDrafts(): LocalDraftEntry[] {
  try {
    const drafts: LocalDraftEntry[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const storageKey = localStorage.key(index);
      if (!storageKey || (storageKey !== KEY && !storageKey.startsWith(`${KEY}:`))) continue;
      const draft = readDraft(storageKey);
      if (!draft || draftIsBlank(draft)) continue;
      drafts.push({
        storageKey,
        slot: storageKey === KEY ? null : storageKey.slice(KEY.length + 1),
        draft,
      });
    }
    return drafts.sort((a, b) => b.draft.savedAt.localeCompare(a.draft.savedAt));
  } catch {
    return [];
  }
}

/** Nothing written anywhere — saving this would be keeping an empty promise. */
export function draftIsBlank(d: ComposeDraftFields): boolean {
  return !(d.to.trim() || d.cc.trim() || d.subject.trim() || d.text.trim());
}
