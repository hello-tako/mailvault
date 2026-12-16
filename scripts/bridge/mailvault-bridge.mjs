#!/usr/bin/env node
/**
 * MailVault Desktop Bridge (`mailvault-bridge`) — Phase 6
 *
 * Lightweight zero-dependency local IMAP4rev1 (127.0.0.1:1143) + SMTP (127.0.0.1:1025) bridge
 * backed by MailVault's JMAP (RFC 8620/8621) API so Apple Mail, Outlook Desktop, and
 * Thunderbird can connect directly to your sovereign MailVault mailbox.
 *
 * Usage:
 *   MAILVAULT_URL="https://mail.yourdomain.com" \
 *   MAILVAULT_JMAP_TOKEN="mv_jmap_..." \
 *   node scripts/bridge/mailvault-bridge.mjs
 */
import net from "node:net";

const BASE_URL = (process.env.MAILVAULT_URL || "http://localhost:8787").replace(/\/+$/, "");
const TOKEN = process.env.MAILVAULT_JMAP_TOKEN || "";
const IMAP_PORT = Number(process.env.BRIDGE_IMAP_PORT || 1143);
const SMTP_PORT = Number(process.env.BRIDGE_SMTP_PORT || 1025);

if (!TOKEN) {
  console.error("[mailvault-bridge] Missing MAILVAULT_JMAP_TOKEN (create one in Settings -> JMAP).");
  process.exit(1);
}

async function jmapCall(methodCalls) {
  const res = await fetch(`${BASE_URL}/api/jmap`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      using: [
        "urn:ietf:params:jmap:core",
        "urn:ietf:params:jmap:mail",
        "urn:ietf:params:jmap:submission",
      ],
      methodCalls,
    }),
  });
  if (!res.ok) throw new Error(`JMAP HTTP ${res.status}`);
  return res.json();
}

function startImapBridge() {
  const server = net.createServer((socket) => {
    socket.write("* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] MailVault JMAP Bridge Ready\r\n");
    let buffer = "";
    let selectedIds = [];

    socket.on("data", async (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        const [tag, cmdRaw, ...rest] = line.split(" ");
        const cmd = (cmdRaw || "").toUpperCase();
        try {
          if (cmd === "CAPABILITY") {
            socket.write("* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n");
            socket.write(`${tag} OK CAPABILITY completed\r\n`);
          } else if (cmd === "LOGIN") {
            socket.write(`${tag} OK LOGIN completed\r\n`);
          } else if (cmd === "LIST") {
            const { methodResponses } = await jmapCall([["Mailbox/get", {}, "m1"]]);
            const boxes = methodResponses?.[0]?.[1]?.list ?? [];
            for (const box of boxes) {
              socket.write(`* LIST (\\HasNoChildren) "/" "${box.name}"\r\n`);
            }
            socket.write(`${tag} OK LIST completed\r\n`);
          } else if (cmd === "SELECT" || cmd === "EXAMINE") {
            const boxName = (rest.join(" ").replace(/^"|"$/g, "") || "INBOX").toLowerCase();
            const mailboxId = boxName === "inbox" ? "inbox" : boxName;
            const { methodResponses } = await jmapCall([
              ["Email/query", { filter: { inMailbox: mailboxId }, limit: 100 }, "q1"],
            ]);
            selectedIds = methodResponses?.[0]?.[1]?.ids ?? [];
            socket.write(`* ${selectedIds.length} EXISTS\r\n`);
            socket.write(`* FLAGS (\\Seen \\Flagged \\Deleted)\r\n`);
            socket.write(`${tag} OK [READ-WRITE] SELECT completed\r\n`);
          } else if (cmd === "FETCH") {
            const ids = selectedIds.slice(0, 50);
            if (ids.length > 0) {
              const { methodResponses } = await jmapCall([
                ["Email/get", { ids, fetchTextBodyValues: true }, "g1"],
              ]);
              const list = methodResponses?.[0]?.[1]?.list ?? [];
              list.forEach((em, idx) => {
                const flags = [
                  em.keywords?.$seen ? "\\Seen" : null,
                  em.keywords?.$flagged ? "\\Flagged" : null,
                ]
                  .filter(Boolean)
                  .join(" ");
                const from = em.from?.[0]?.email ?? "unknown@localhost";
                const body = `From: ${from}\r\nSubject: ${em.subject || ""}\r\nDate: ${em.receivedAt}\r\n\r\n${em.bodyValues?.text?.value ?? em.preview ?? ""}`;
                const len = Buffer.byteLength(body, "utf8");
                socket.write(`* ${idx + 1} FETCH (UID ${idx + 1} FLAGS (${flags}) RFC822 {${len}}\r\n${body})\r\n`);
              });
            }
            socket.write(`${tag} OK FETCH completed\r\n`);
          } else if (cmd === "NOOP") {
            socket.write(`${tag} OK NOOP completed\r\n`);
          } else if (cmd === "LOGOUT") {
            socket.write("* BYE MailVault Bridge closing\r\n");
            socket.write(`${tag} OK LOGOUT completed\r\n`);
            socket.end();
          } else {
            socket.write(`${tag} OK ${cmd} acknowledged\r\n`);
          }
        } catch (err) {
          socket.write(`${tag} NO ${err instanceof Error ? err.message : "bridge error"}\r\n`);
        }
      }
    });
  });

  server.listen(IMAP_PORT, "127.0.0.1", () => {
    console.log(`[mailvault-bridge] IMAP4rev1 listening on 127.0.0.1:${IMAP_PORT}`);
  });
}

function startSmtpBridge() {
  const server = net.createServer((socket) => {
    socket.write("220 mailvault-bridge ESMTP Ready\r\n");
    let from = "";
    let to = [];
    let inData = false;
    let dataBuf = "";
    let lineBuf = "";

    socket.on("data", async (chunk) => {
      const str = chunk.toString("utf8");
      if (inData) {
        dataBuf += str;
        const endIdx = dataBuf.indexOf("\r\n.\r\n");
        if (endIdx >= 0) {
          const rawMsg = dataBuf.slice(0, endIdx);
          inData = false;
          dataBuf = "";
          const split = rawMsg.indexOf("\r\n\r\n");
          const headers = split > 0 ? rawMsg.slice(0, split) : "";
          const bodyText = split > 0 ? rawMsg.slice(split + 4) : rawMsg;
          const subjMatch = /^Subject:\s*(.*)$/im.exec(headers);
          const subject = subjMatch ? subjMatch[1].trim() : "(no subject)";
          try {
            await jmapCall([
              [
                "EmailSubmission/set",
                { create: { c1: { from, to, subject, text: bodyText } } },
                "s1",
              ],
            ]);
            socket.write("250 2.0.0 Message accepted via MailVault JMAP\r\n");
          } catch (err) {
            socket.write(`451 ${err instanceof Error ? err.message : "submission failed"}\r\n`);
          }
        }
        return;
      }

      lineBuf += str;
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
          socket.write("250-mailvault-bridge\r\n250 AUTH PLAIN LOGIN\r\n");
        } else if (upper.startsWith("AUTH")) {
          socket.write("235 2.7.0 Authentication successful\r\n");
        } else if (upper.startsWith("MAIL FROM:")) {
          from = line.slice(10).replace(/[<>]/g, "").trim();
          to = [];
          socket.write("250 OK\r\n");
        } else if (upper.startsWith("RCPT TO:")) {
          to.push(line.slice(8).replace(/[<>]/g, "").trim());
          socket.write("250 OK\r\n");
        } else if (upper === "DATA") {
          inData = true;
          dataBuf = "";
          socket.write("354 End data with <CRLF>.<CRLF>\r\n");
        } else if (upper === "QUIT") {
          socket.write("221 Bye\r\n");
          socket.end();
        } else {
          socket.write("250 OK\r\n");
        }
      }
    });
  });

  server.listen(SMTP_PORT, "127.0.0.1", () => {
    console.log(`[mailvault-bridge] SMTP Submission listening on 127.0.0.1:${SMTP_PORT}`);
  });
}

startImapBridge();
startSmtpBridge();
