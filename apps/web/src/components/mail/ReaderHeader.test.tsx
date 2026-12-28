import { describe, expect, it } from "vitest";
import { parsePeople, readerTime } from "./ReaderHeader";

describe("parsePeople", () => {
  it("reads names, quoted names with commas, and bare addresses", () => {
    expect(
      parsePeople(
        'hello-tako/mailvault <mailvault@noreply.github.com>, "Doe, Jane" <j@x.io>, ops@h.example',
      ),
    ).toEqual([
      { name: "hello-tako/mailvault", address: "mailvault@noreply.github.com" },
      { name: "Doe, Jane", address: "j@x.io" },
      { name: "", address: "ops@h.example" },
    ]);
    expect(parsePeople(null)).toEqual([]);
  });
});

describe("readerTime", () => {
  it("shows only the time for today and a date otherwise", () => {
    const now = new Date(2026, 11, 28, 18, 0);
    expect(readerTime(new Date(2026, 11, 28, 17, 11).toISOString(), now)).toMatch(/17:11/);
    expect(readerTime(new Date(2026, 11, 20, 9, 5).toISOString(), now)).toMatch(/20/);
    expect(readerTime(new Date(2025, 0, 3, 9, 5).toISOString(), now)).toMatch(/2025/);
  });
});
