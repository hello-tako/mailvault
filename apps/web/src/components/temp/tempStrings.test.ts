import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { TEMP_STRINGS, tempLang, tt } from "./tempStrings";

describe("Tempmail card strings", () => {
  test("VI / EN / JA have the same keys, none empty, same placeholders", () => {
    const keys = Object.keys(TEMP_STRINGS.vi).sort();
    for (const l of ["en", "ja"] as const) expect(Object.keys(TEMP_STRINGS[l]).sort()).toEqual(keys);
    for (const k of keys) {
      const ph = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join();
      for (const l of ["vi", "en", "ja"] as const) {
        const v = TEMP_STRINGS[l][k as keyof typeof TEMP_STRINGS.vi];
        expect(v, `${l}.${k}`).not.toBe("");
        expect(ph(v), `${l}.${k}`).toBe(ph(TEMP_STRINGS.vi[k as keyof typeof TEMP_STRINGS.vi]));
      }
    }
  });

  test("card language: vi landing → vi; en landing + Japanese browser → ja", () => {
    expect(tempLang("vi", "ja-JP")).toBe("vi");
    expect(tempLang("en", "ja-JP")).toBe("ja");
    expect(tempLang("en", "en-US")).toBe("en");
    expect(tt("en", "codeCopied", { code: "123456" })).toBe("Copied code 123456");
  });

  test("tempSeal.ts is a byte-identical copy of apps/temp/src/seal.ts", () => {
    const web = readFileSync(`${process.cwd()}/src/lib/tempSeal.ts`, "utf8");
    const temp = readFileSync(`${process.cwd()}/../temp/src/seal.ts`, "utf8");
    expect(web).toBe(temp);
  });
});
