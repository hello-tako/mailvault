// Test-only Worker. It calls the installed mailauth package, with the pnpm patch applied,
// inside workerd, so the compatibility claim covers the real dependency rather than a copy.
// The policy is fixed here: strict parsing, and RSA-SHA1 is refused with a `policy` result.
import { dkimVerify } from "mailauth/lib/dkim/verify";
import { dohTxtResolver, verifyDkim } from "../../src/mail/dkim";

interface VerifyRequest {
  message: string;
  dns: Record<string, string[][]>;
  /** When set, verify through the production module over DNS-over-HTTPS instead of a DNS map. */
  dohEndpoint?: string;
}

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method === "GET") return Response.json({ ready: true });

    const { message, dns, dohEndpoint } = (await request.json()) as VerifyRequest;
    if (dohEndpoint) {
      const evidence = await verifyDkim(new TextEncoder().encode(message), {
        resolveTxt: dohTxtResolver(dohEndpoint),
      });
      return Response.json({ evidence });
    }

    const resolver = async (name: string, type: string) => {
      const record = dns[name];
      if (type === "TXT" && record) return record;
      throw Object.assign(new Error(`no ${type} record for ${name}`), { code: "ENOTFOUND" });
    };

    const verified = await dkimVerify(message, { strict: true, rejectRsaSha1: true, resolver });
    return Response.json({
      results: verified.results.map((r) => ({
        result: r.status.result,
        comment: r.status.comment ?? null,
        algorithm: r.algo ?? null,
      })),
    });
  },
};
