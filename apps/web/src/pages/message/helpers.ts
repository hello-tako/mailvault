

export const SAFE_INLINE_IMAGE_RE = /^image\/(png|jpeg|gif|webp|avif)$/i;

export function readZoom(): number {
  try {
    const raw = localStorage.getItem("mailvault-zoom");
    if (raw === null) return 1;
    const n = Number(raw);
    if (Number.isNaN(n)) return 1;
    return Math.max(0, Math.min(2, Math.round(n)));
  } catch {
    return 1;
  }
}

export function saveZoom(next: number): void {
  try {
    localStorage.setItem("mailvault-zoom", String(next));
  } catch {
    /* ignore storage errors */
  }
}

export function toLocalDatetimeMin(offsetMs = 60_000): string {
  const d = new Date(Date.now() + offsetMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function extractAddresses(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  const withoutQuotes = raw.replace(/"(?:\\.|[^"\\])*"/g, " ");
  for (const part of withoutQuotes.split(/[,;]+/)) {
    const angle = /<\s*([^<>\s]+@[^<>\s]+)\s*>/.exec(part);
    const candidate = (angle ? angle[1] : part)?.trim().toLowerCase() ?? "";
    if (/^[^@\s<>]+@[^@\s<>]+$/.test(candidate)) out.push(candidate);
  }
  return out;
}

/** "Bao-cao.PDF" → "PDF": the file type the way people name it, never a MIME string. */
export function fileExt(filename: string): string {
  const m = /\.([a-z0-9]{1,5})$/i.exec(filename.trim());
  return m ? m[1]!.toUpperCase() : "FILE";
}
