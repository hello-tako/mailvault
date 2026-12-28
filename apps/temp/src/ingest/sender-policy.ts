/**
 * Sensitive-sender policy (DESIGN.md §10, decision D5). Compiled into the bundle and
 * changed through PRs: costs no row reads. A match hides the message: metadata only,
 * raw not stored, no OTP shown, and the UI says to use a real address instead.
 */
export const FINANCE_DOMAINS = [
  // Vietnam banks / wallets
  "vietcombank.com.vn", "techcombank.com.vn", "mbbank.com.vn", "vpbank.com.vn", "bidv.com.vn",
  "vietinbank.vn", "acb.com.vn", "tpb.vn", "sacombank.com", "hdbank.com.vn", "vib.com.vn",
  "shb.com.vn", "ocb.com.vn", "msb.com.vn", "agribank.com.vn", "seabank.com.vn", "momo.vn",
  "zalopay.vn", "vnpay.vn", "shopeepay.vn", "napas.com.vn",
  // Japan banks / wallets
  "mufg.jp", "bk.mufg.jp", "smbc.co.jp", "mizuhobank.co.jp", "rakuten-bank.co.jp", "jp-bank.japanpost.jp",
  "paypay.ne.jp", "paypay-bank.co.jp", "aeonbank.co.jp", "sbisec.co.jp", "resonabank.co.jp",
  "sonybank.net", "rakuten-card.co.jp", "jcb.co.jp", "saisoncard.co.jp", "linepay.line.me",
  // Global payments / banks / crypto
  "paypal.com", "stripe.com", "wise.com", "revolut.com", "chase.com", "bankofamerica.com",
  "wellsfargo.com", "citi.com", "hsbc.com", "barclays.co.uk", "americanexpress.com", "capitalone.com",
  "venmo.com", "cash.app", "klarna.com", "payoneer.com", "skrill.com", "n26.com", "monzo.com",
  "coinbase.com", "binance.com", "kraken.com", "okx.com", "bybit.com", "kucoin.com", "bitflyer.com",
  "metamask.io", "crypto.com", "gemini.com", "bitbank.cc", "coincheck.com",
];

export const GOV_SUFFIXES = [
  ".gov", ".mil", ".gov.vn", ".go.jp", ".lg.jp", ".gov.uk", ".gc.ca", ".gov.au", ".govt.nz",
  ".gouv.fr", ".gob.mx", ".gov.sg", ".gov.in", ".gov.br", ".europa.eu", ".gov.kr", ".gov.tw",
];

export type Hidden = "bank" | "gov" | null;

function suffixMatch(domain: string, list: readonly string[]): boolean {
  return list.some((d) => domain === d || domain.endsWith("." + d));
}

export function classifySender(fromAddr: string | null, dkimDomain: string | null): Hidden {
  const domains = [fromAddr?.split("@")[1], dkimDomain].filter((d): d is string => !!d).map((d) => d.toLowerCase());
  for (const d of domains) {
    if (suffixMatch(d, FINANCE_DOMAINS)) return "bank";
    if (GOV_SUFFIXES.some((s) => d.endsWith(s) || "." + d === s)) return "gov";
  }
  return null;
}

/** Message flags stored in the DO (bit set). */
export const FLAG = { spoof: 1, hiddenBank: 2, hiddenGov: 4, needsClientParse: 8 } as const;
