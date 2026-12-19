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
  bcc?: string;
  sendKey?: string;
  html?: string;
  files?: {name:string;type:string;size:number;stagedId:string;expiresAt:string;inline?:boolean;cidToken?:string}[];
  subject: string;
  text: string;
  savedAt: string;
}

export type ComposeDraftFields = Omit<ComposeDraft, "savedAt">;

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
      bcc: typeof parsed.bcc === "string" ? parsed.bcc : "",
      html: typeof parsed.html==="string" ? parsed.html : undefined,
      files: Array.isArray(parsed.files) ? parsed.files.filter(f=>f && typeof f.name==="string" &&
        typeof f.type==="string" && Number.isSafeInteger(f.size) && f.size>=0 &&
        typeof f.stagedId==="string" && /^[a-zA-Z0-9_-]{1,120}$/.test(f.stagedId) &&
        typeof f.expiresAt==="string" && (!f.cidToken || (typeof f.cidToken==="string" && /^[a-z0-9-]+$/i.test(f.cidToken)))) : [],
      sendKey: typeof parsed.sendKey === "string" ? parsed.sendKey : undefined,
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

/** Nothing written anywhere — saving this would be keeping an empty promise. */
export function draftIsBlank(d: ComposeDraftFields): boolean {
  return !(d.to.trim() || d.cc.trim() || d.bcc?.trim() || d.subject.trim() || d.text.trim());
}
