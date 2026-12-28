/**
 * IMAP SEARCH criteria → the Worker's search tree. Sequence sets are turned into UID ranges here
 * because only the session knows which UID sits at which sequence number.
 */
import { tokText, type Token } from "./parser.js";
import { parseSeqSet, seqsToUids, toRanges, uidsInSet } from "./seqset.js";

export type SearchNode =
  | { op: "all" }
  | { op: "none" }
  | { op: "flag"; flag: "seen" | "flagged" | "answered" | "deleted" | "draft"; not?: boolean }
  | { op: "uid"; ranges: Array<[number, number]> }
  | { op: "date"; field: "internal" | "sent"; cmp: "before" | "on" | "since"; date: string }
  | { op: "text"; field: "from" | "to" | "cc" | "bcc" | "subject" | "body" | "text"; value: string }
  | { op: "header"; name: string; value: string }
  | { op: "size"; cmp: "larger" | "smaller"; n: number }
  | { op: "not"; node: SearchNode }
  | { op: "or"; a: SearchNode; b: SearchNode }
  | { op: "and"; nodes: SearchNode[] };

export class SearchParseError extends Error {}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export function imapDateToIso(text: string): string {
  const m = /^"?(\d{1,2})-([A-Za-z]{3})-(\d{4})"?$/.exec(text.trim());
  if (!m) throw new SearchParseError(`Bad date ${text}`);
  const month = MONTHS.indexOf(m[2]!.toLowerCase());
  if (month < 0) throw new SearchParseError(`Bad date ${text}`);
  return `${m[3]}-${String(month + 1).padStart(2, "0")}-${m[1]!.padStart(2, "0")}`;
}

export interface SearchContext {
  uids: readonly number[];
}

export function parseSearch(tokens: Token[], ctx: SearchContext): SearchNode {
  let i = 0;
  const maxUid = ctx.uids.length ? ctx.uids[ctx.uids.length - 1]! : 0;
  // CHARSET x is accepted and ignored: the Worker compares UTF-8 text.
  if (tokText(tokens[0])?.toUpperCase() === "CHARSET") i = 2;

  const str = (): string => {
    const t = tokens[i++];
    const v = tokText(t);
    if (v === null) throw new SearchParseError("Missing search argument");
    return v;
  };

  const one = (): SearchNode => {
    const tok = tokens[i++];
    if (!tok) throw new SearchParseError("Missing search key");
    if (tok.t === "list") return { op: "and", nodes: parseSearchList(tok.v, ctx) };
    const key = (tokText(tok) ?? "").toUpperCase();
    switch (key) {
      case "ALL":
      case "OLD":
      case "UNKEYWORD":
        if (key === "UNKEYWORD") str();
        return { op: "all" };
      case "RECENT":
        return { op: "none" };
      case "NEW":
      case "UNSEEN":
        return { op: "flag", flag: "seen", not: true };
      case "SEEN":
        return { op: "flag", flag: "seen" };
      case "ANSWERED":
        return { op: "flag", flag: "answered" };
      case "UNANSWERED":
        return { op: "flag", flag: "answered", not: true };
      case "DELETED":
        return { op: "flag", flag: "deleted" };
      case "UNDELETED":
        return { op: "flag", flag: "deleted", not: true };
      case "DRAFT":
        return { op: "flag", flag: "draft" };
      case "UNDRAFT":
        return { op: "flag", flag: "draft", not: true };
      case "FLAGGED":
        return { op: "flag", flag: "flagged" };
      case "UNFLAGGED":
        return { op: "flag", flag: "flagged", not: true };
      case "KEYWORD":
        // Custom keywords are not stored; nothing carries one.
        str();
        return { op: "none" };
      case "BEFORE":
        return { op: "date", field: "internal", cmp: "before", date: imapDateToIso(str()) };
      case "ON":
        return { op: "date", field: "internal", cmp: "on", date: imapDateToIso(str()) };
      case "SINCE":
        return { op: "date", field: "internal", cmp: "since", date: imapDateToIso(str()) };
      case "SENTBEFORE":
        return { op: "date", field: "sent", cmp: "before", date: imapDateToIso(str()) };
      case "SENTON":
        return { op: "date", field: "sent", cmp: "on", date: imapDateToIso(str()) };
      case "SENTSINCE":
        return { op: "date", field: "sent", cmp: "since", date: imapDateToIso(str()) };
      case "FROM":
      case "TO":
      case "CC":
      case "BCC":
      case "SUBJECT":
      case "BODY":
      case "TEXT":
        return { op: "text", field: key.toLowerCase() as "from", value: str().slice(0, 200) };
      case "HEADER": {
        const name = str();
        return { op: "header", name: name.slice(0, 80), value: str().slice(0, 200) };
      }
      case "LARGER":
        return { op: "size", cmp: "larger", n: Number(str()) || 0 };
      case "SMALLER":
        return { op: "size", cmp: "smaller", n: Number(str()) || 0 };
      case "NOT":
        return { op: "not", node: one() };
      case "OR": {
        const a = one();
        const b = one();
        return { op: "or", a, b };
      }
      case "UID": {
        const set = str();
        const uids = uidsInSet(ctx.uids, parseSeqSet(set, maxUid));
        return { op: "uid", ranges: toRanges(uids) };
      }
      default: {
        if (/^[0-9*:,]+$/.test(key)) {
          const uids = seqsToUids(ctx.uids, parseSeqSet(key, ctx.uids.length));
          return { op: "uid", ranges: toRanges(uids) };
        }
        throw new SearchParseError(`Unsupported search key ${key}`);
      }
    }
  };

  const nodes: SearchNode[] = [];
  while (i < tokens.length) nodes.push(one());
  if (nodes.length === 0) throw new SearchParseError("Empty search");
  return nodes.length === 1 ? nodes[0]! : { op: "and", nodes };
}

function parseSearchList(tokens: Token[], ctx: SearchContext): SearchNode[] {
  const node = parseSearch(tokens, ctx);
  return node.op === "and" ? node.nodes : [node];
}
