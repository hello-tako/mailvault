/** Lazy chunk: QR for opening the same inbox on a phone (token in the URL fragment only). */
import qrcode from "qrcode-generator";

export function qrSvg(text: string): string {
  const q = qrcode(0, "M");
  q.addData(text);
  q.make();
  return q.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
}
