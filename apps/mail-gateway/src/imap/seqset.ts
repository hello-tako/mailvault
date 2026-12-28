/** IMAP sequence sets ("1:4,7,9:*"), for message sequence numbers and for UIDs. */

export type Range = [number, number];

export class SeqSetError extends Error {}

/** Parse into inclusive ranges; "*" becomes `star` (the largest number in use, or 0 when empty). */
export function parseSeqSet(text: string, star: number): Range[] {
  if (!/^[0-9*:,]+$/.test(text)) throw new SeqSetError("Invalid sequence set");
  const out: Range[] = [];
  for (const part of text.split(",")) {
    if (!part) throw new SeqSetError("Invalid sequence set");
    const bits = part.split(":");
    if (bits.length > 2) throw new SeqSetError("Invalid sequence set");
    const nums = bits.map((b) => {
      if (b === "*") return star;
      if (!/^\d+$/.test(b)) throw new SeqSetError("Invalid sequence set");
      const n = Number(b);
      if (n < 1 || n > 0xffffffff) throw new SeqSetError("Invalid sequence number");
      return n;
    });
    const a = nums[0]!;
    const b = nums.length === 2 ? nums[1]! : a;
    out.push(a <= b ? [a, b] : [b, a]);
  }
  return out;
}

/** UIDs of `uids` (ascending) that fall in the ranges. */
export function uidsInSet(uids: readonly number[], ranges: Range[]): number[] {
  return uids.filter((u) => ranges.some(([a, b]) => u >= a && u <= b));
}

/** Sequence numbers (1-based) → UIDs, given the session's ascending UID list. */
export function seqsToUids(uids: readonly number[], ranges: Range[]): number[] {
  const out = new Set<number>();
  for (const [a, b] of ranges) {
    for (let s = Math.max(1, a); s <= Math.min(b, uids.length); s += 1) out.add(uids[s - 1]!);
  }
  return [...out].sort((x, y) => x - y);
}

/** Compress ascending numbers back into a compact set string ("1:3,7"). */
export function toSeqSet(nums: readonly number[]): string {
  const sorted = [...new Set(nums)].sort((a, b) => a - b);
  const parts: string[] = [];
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j += 1;
    parts.push(i === j ? `${sorted[i]}` : `${sorted[i]}:${sorted[j]}`);
    i = j + 1;
  }
  return parts.join(",");
}

/** UID ranges compressed for the Worker's search API. */
export function toRanges(nums: readonly number[]): Range[] {
  const sorted = [...new Set(nums)].sort((a, b) => a - b);
  const out: Range[] = [];
  for (const n of sorted) {
    const last = out[out.length - 1];
    if (last && n === last[1] + 1) last[1] = n;
    else out.push([n, n]);
  }
  return out;
}
