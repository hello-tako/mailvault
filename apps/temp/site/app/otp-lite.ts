/**
 * Client-side fallback when the server summary has no OTP (needs_client_parse). Uses the
 * same extractor as the worker so results agree.
 */
import { extractOtp } from "../../src/ingest/otp";

export function extractOtpLite(text: string): string | null {
  const c = extractOtp(text.replace(/\s+/g, " "))[0];
  return c && c.confidence >= 0.6 ? c.value : null;
}
