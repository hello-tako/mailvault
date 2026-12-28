import { test } from "node:test";
import assert from "node:assert/strict";
import { bodyStructureSexp, envelopeSexp, parseAddressList, parsePart, sectionBytes } from "../../src/imap/mime.js";
import { joinParts } from "../../src/imap/parser.js";

const MULTI = [
  "From: =?UTF-8?B?VMO5bmc=?= <tung@gw.example>",
  "To: a@x.example, \"B, Person\" <b@y.example>",
  "Cc: Team: c@z.example, d@z.example;",
  "Subject: Hello",
  "Date: Mon, 28 Dec 2026 06:00:00 +0000",
  "Message-ID: <abc@gw.example>",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="XX"',
  "",
  "preamble",
  "--XX",
  "Content-Type: multipart/alternative; boundary=YY",
  "",
  "--YY",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Hi there",
  "line two",
  "--YY",
  "Content-Type: text/html; charset=utf-8",
  "Content-Transfer-Encoding: quoted-printable",
  "",
  "<p>Hi</p>",
  "--YY--",
  "--XX",
  'Content-Type: application/pdf; name="a.pdf"',
  'Content-Disposition: attachment; filename="a.pdf"',
  "Content-Transfer-Encoding: base64",
  "",
  "JVBERi0=",
  "--XX",
  "Content-Type: message/rfc822",
  "",
  "From: inner@x.example",
  "Subject: Inner",
  "",
  "inner body",
  "--XX--",
  "",
].join("\r\n");

test("multipart tree and BODYSTRUCTURE", () => {
  const buf = Buffer.from(MULTI, "latin1");
  const root = parsePart(buf);
  assert.equal(root.contentType.subtype, "mixed");
  assert.equal(root.children.length, 3);
  assert.equal(root.children[0]!.children.length, 2);
  const bs = joinParts(bodyStructureSexp(buf, root, true)).toString("latin1");
  assert.match(bs, /^\(\(\("TEXT" "PLAIN" \("CHARSET" "utf-8"\) NIL NIL "7BIT" 18 2 NIL NIL NIL NIL\)/);
  assert.match(bs, /"APPLICATION" "PDF" \("NAME" "a.pdf"\) NIL NIL "BASE64" 8 NIL \("ATTACHMENT" \("FILENAME" "a.pdf"\)\)/);
  assert.match(bs, /"MESSAGE" "RFC822" NIL NIL NIL "7BIT" \d+ \("NIL"|"MESSAGE" "RFC822" NIL NIL NIL "7BIT" \d+ \(NIL "Inner"/);
  assert.match(bs, /"MIXED" \("BOUNDARY" "XX"\) NIL NIL NIL\)$/);
});

test("sections are exact byte slices", () => {
  const buf = Buffer.from(MULTI, "latin1");
  const root = parsePart(buf);
  assert.equal(sectionBytes(buf, root, "1.1").toString(), "Hi there\r\nline two");
  assert.equal(sectionBytes(buf, root, "1.2").toString(), "<p>Hi</p>");
  assert.equal(sectionBytes(buf, root, "2").toString(), "JVBERi0=");
  assert.match(sectionBytes(buf, root, "2.MIME").toString(), /^Content-Type: application\/pdf/);
  assert.equal(sectionBytes(buf, root, "3.HEADER").toString(), "From: inner@x.example\r\nSubject: Inner\r\n\r\n");
  assert.equal(sectionBytes(buf, root, "3.TEXT").toString(), "inner body");
  assert.equal(sectionBytes(buf, root, "3.1").toString(), "inner body");
  assert.equal(sectionBytes(buf, root, "HEADER.FIELDS (SUBJECT MESSAGE-ID)").toString(), "Subject: Hello\r\nMessage-ID: <abc@gw.example>\r\n\r\n");
  assert.equal(sectionBytes(buf, root, "").length, buf.length);
  assert.ok(sectionBytes(buf, root, "TEXT").toString().startsWith("preamble"));
});

test("non-multipart message: part 1 is the body", () => {
  const buf = Buffer.from("Subject: x\r\n\r\nbody\r\n", "latin1");
  const root = parsePart(buf);
  assert.equal(sectionBytes(buf, root, "1").toString(), "body\r\n");
  const bs = joinParts(bodyStructureSexp(buf, root, false)).toString();
  assert.equal(bs, '("TEXT" "PLAIN" ("CHARSET" "us-ascii") NIL NIL "7BIT" 6 1)');
});

test("bare-LF messages still split headers from body", () => {
  const buf = Buffer.from("Subject: lf\nFrom: a@b\n\nbody\n", "latin1");
  const root = parsePart(buf);
  assert.equal(root.headers.length, 2);
  assert.equal(sectionBytes(buf, root, "TEXT").toString(), "body\n");
});

test("envelope with groups, quoted names and defaults for sender/reply-to", () => {
  const buf = Buffer.from(MULTI, "latin1");
  const env = joinParts(envelopeSexp(parsePart(buf).headers)).toString("utf8");
  assert.ok(env.startsWith('("Mon, 28 Dec 2026 06:00:00 +0000" "Hello" (("=?UTF-8?B?VMO5bmc=?=" NIL "tung" "gw.example"))'));
  assert.ok(env.includes('(("=?UTF-8?B?VMO5bmc=?=" NIL "tung" "gw.example")) (("=?UTF-8?B?VMO5bmc=?=" NIL "tung" "gw.example"))'));
  assert.ok(env.includes('((NIL NIL "a" "x.example")("B, Person" NIL "b" "y.example"))'));
  assert.ok(env.includes('((NIL NIL "Team" NIL)(NIL NIL "c" "z.example")(NIL NIL "d" "z.example")(NIL NIL NIL NIL))'));
  assert.ok(env.endsWith('NIL NIL "<abc@gw.example>")'));
});

test("address parser edge cases", () => {
  assert.deepEqual(parseAddressList("a@b.c (Comment Name)"), [{ name: "Comment Name", mailbox: "a", host: "b.c" }]);
  assert.deepEqual(parseAddressList("<x@y>"), [{ name: null, mailbox: "x", host: "y" }]);
  assert.deepEqual(parseAddressList("undisclosed-recipients:;")[0]!.group, { name: "undisclosed-recipients", members: [] });
});
