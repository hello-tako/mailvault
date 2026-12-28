/**
 * Modified UTF-7 (RFC 3501 §5.1.3) for mailbox names, so a label such as "Hóa đơn" reaches every
 * IMAP client intact. "&" is "&-"; non-printable-ASCII runs are base64 (with "," for "/") of
 * their UTF-16BE code units, wrapped in "&" … "-".
 */

function b64encode(units: number[]): string {
  const bytes = Buffer.alloc(units.length * 2);
  units.forEach((u, i) => bytes.writeUInt16BE(u, i * 2));
  return bytes.toString("base64").replace(/=+$/, "").replace(/\//g, ",");
}

export function encodeMutf7(input: string): string {
  let out = "";
  let pending: number[] = [];
  const flush = () => {
    if (pending.length) {
      out += `&${b64encode(pending)}-`;
      pending = [];
    }
  };
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      flush();
      out += code === 0x26 ? "&-" : input[i];
    } else {
      pending.push(code);
    }
  }
  flush();
  return out;
}

export function decodeMutf7(input: string): string {
  return input.replace(/&([^-]*)-/g, (_m, chunk: string) => {
    if (chunk === "") return "&";
    const bytes = Buffer.from(chunk.replace(/,/g, "/"), "base64");
    let s = "";
    for (let i = 0; i + 1 < bytes.length; i += 2) s += String.fromCharCode(bytes.readUInt16BE(i));
    return s;
  });
}
