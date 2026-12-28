import { test } from "node:test";
import assert from "node:assert/strict";
import { CommandReader, joinParts, quote, tokenize } from "../../src/imap/parser.js";
import { decodeMutf7, encodeMutf7 } from "../../src/imap/mutf7.js";
import { parseSeqSet, seqsToUids, toRanges, toSeqSet, uidsInSet } from "../../src/imap/seqset.js";
import { imapDateToIso, parseSearch } from "../../src/imap/search.js";
import { flagsFromTokens, flagsToList, imapInternalDate } from "../../src/imap/session.js";
import { signParts, sortedQuery } from "../../src/api.js";
import { createHash, createHmac } from "node:crypto";

test("tokenizer keeps fetch attributes with brackets as one atom", () => {
  const t = tokenize('a1 UID FETCH 1:* (UID FLAGS BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT)]<0.512>)', []);
  assert.equal(t[0]!.t, "atom");
  const list = t[4]!;
  assert.equal(list.t, "list");
  if (list.t !== "list") return;
  assert.deepEqual(
    list.v.map((x) => (x.t === "atom" ? x.v : x.t)),
    ["UID", "FLAGS", "BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT)]<0.512>"],
  );
});

test("tokenizer handles quoted strings, escapes, NIL and literals", () => {
  const lit = Buffer.from("pässword", "utf8");
  const t = tokenize('a LOGIN "me\\"x@y" \u00000\u0000 NIL', [lit]);
  assert.equal(t[2]!.t === "str" && t[2]!.v.toString(), 'me"x@y');
  assert.equal(t[3]!.t === "str" && t[3]!.v.toString("utf8"), "pässword");
  assert.equal(t[4]!.t, "nil");
});

test("reader asks for synchronizing literals and not for LITERAL+", () => {
  const commands: Array<[string, Buffer[]]> = [];
  let continues = 0;
  const r = new CommandReader({
    onCommand: (text, lits) => commands.push([text, lits]),
    onContinue: () => (continues += 1),
    onTooLarge: () => assert.fail("too large"),
  });
  r.feed(Buffer.from("a1 LOGIN {4}\r\n"));
  assert.equal(continues, 1);
  r.feed(Buffer.from("user {4+}\r\npass\r\na2 NOOP\r\n"));
  assert.equal(continues, 1);
  assert.equal(commands.length, 2);
  assert.deepEqual(commands[0]![1].map((b) => b.toString()), ["user", "pass"]);
  const tokens = tokenize(commands[0]![0], commands[0]![1]);
  assert.equal(tokens.length, 4);
});

test("reader refuses an oversized synchronizing literal without asking for it", () => {
  let tooBig = 0;
  const r = new CommandReader({ onCommand: () => assert.fail(), onContinue: () => assert.fail(), onTooLarge: () => (tooBig += 1) }, 1024, 10);
  r.feed(Buffer.from("a APPEND Sent {999}\r\n"));
  assert.equal(tooBig, 1);
});

test("quote uses a literal for 8-bit or multi-line values", () => {
  assert.equal(quote("plain"), '"plain"');
  assert.equal(quote('a"b'), '"a\\"b"');
  assert.equal(quote(null), "NIL");
  const lit = joinParts([quote("Hóa đơn")]);
  assert.match(lit.toString("utf8"), /^\{10\}\r\nHóa đơn$/);
});

test("modified UTF-7 round-trips Vietnamese and &", () => {
  for (const s of ["Labels/Hóa đơn", "A&B", "日本語", "INBOX"]) assert.equal(decodeMutf7(encodeMutf7(s)), s);
  assert.equal(encodeMutf7("A&B"), "A&-B");
  assert.equal(encodeMutf7("~peter/mail/台北/日本語"), "~peter/mail/&U,BTFw-/&ZeVnLIqe-");
});

test("sequence sets", () => {
  const uids = [3, 5, 9, 10];
  assert.deepEqual(parseSeqSet("1:2,4", 4), [[1, 2], [4, 4]]);
  assert.deepEqual(seqsToUids(uids, parseSeqSet("2:*", uids.length)), [5, 9, 10]);
  assert.deepEqual(uidsInSet(uids, parseSeqSet("4:9", 10)), [5, 9]);
  // n:* with n beyond the largest UID still includes the largest (RFC 3501 §6.4.8).
  assert.deepEqual(uidsInSet(uids, parseSeqSet("50:*", 10)), [10]);
  assert.equal(toSeqSet([1, 2, 3, 7, 9, 10]), "1:3,7,9:10");
  assert.deepEqual(toRanges([4, 5, 6, 9]), [[4, 6], [9, 9]]);
  assert.throws(() => parseSeqSet("1:x", 3));
});

test("search parser builds the worker tree", () => {
  const t = tokenize('a SEARCH CHARSET UTF-8 OR FROM "shop" SUBJECT invoice UNSEEN SINCE 1-Feb-2026 NOT DELETED 2:3', []);
  const node = parseSearch(t.slice(2), { uids: [10, 20, 30] });
  assert.equal(node.op, "and");
  if (node.op !== "and") return;
  assert.deepEqual(node.nodes[0], {
    op: "or",
    a: { op: "text", field: "from", value: "shop" },
    b: { op: "text", field: "subject", value: "invoice" },
  });
  assert.deepEqual(node.nodes[1], { op: "flag", flag: "seen", not: true });
  assert.deepEqual(node.nodes[2], { op: "date", field: "internal", cmp: "since", date: "2026-02-01" });
  assert.deepEqual(node.nodes[4], { op: "uid", ranges: [[20, 20], [30, 30]] });
  assert.equal(imapDateToIso("9-Dec-2026"), "2026-12-09");
});

test("flags and internal dates", () => {
  assert.equal(flagsToList(1 | 2 | 4), "\\Seen \\Flagged \\Answered");
  const flagList = tokenize("(\\Seen \\Deleted $Forwarded \\Recent custom)", [])[0]!;
  assert.equal(flagList.t, "list");
  assert.equal(flagsFromTokens(flagList.t === "list" ? flagList.v : []), 1 | 32 | 8);
  assert.equal(imapInternalDate("2026-12-28T06:05:09.000Z"), "28-Dec-2026 06:05:09 +0000");
});

test("request signing matches the worker's canonical form", () => {
  const url = new URL("https://gw.example/gw/v1/submit?rcpt=b%40x&aliasId=1&rcpt=a%40x&gw_sig=ignored");
  assert.equal(sortedQuery(url), "aliasId=1&rcpt=a%40x&rcpt=b%40x");
  const body = Buffer.from("hello");
  const s = signParts("k".repeat(40), "POST", url, body);
  const canonical = ["POST", "/gw/v1/submit", "aliasId=1&rcpt=a%40x&rcpt=b%40x", s.timestamp, s.nonce, createHash("sha256").update(body).digest("hex")].join("\n");
  assert.equal(s.signature, createHmac("sha256", "k".repeat(40)).update(canonical).digest("hex"));
});
