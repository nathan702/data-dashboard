import { describe, expect, it } from "vitest";
import { MemoryPageSettings, SchoolNames, SPELLINGS_TTL_MS } from "./pageSettings.js";

describe("school names on the person and household pages", () => {
  it("reads the spellings once per SPELLINGS_TTL_MS, not on every page", async () => {
    let reads = 0;
    let now = 1_000_000;
    const names = new SchoolNames(new MemoryPageSettings(), [], async () => (reads++, [{ entered: "Poolesville Elementary", campers: 3 }]), () => now);
    await names.namer();
    await names.namer();
    expect(reads).toBe(1);
    now += SPELLINGS_TTL_MS;
    const name = await names.namer();
    expect(reads).toBe(2);
    expect(name("Poolesville Elementary")).toBeTruthy();
    expect(name(null)).toBeNull();
  });

  it("doesn't keep a failed read", async () => {
    let fail = true;
    const names = new SchoolNames(new MemoryPageSettings(), [], async () => {
      if (fail) throw new Error("not yet");
      return [];
    });
    await expect(names.namer()).rejects.toThrow("not yet");
    fail = false;
    await expect(names.namer()).resolves.toBeTypeOf("function");
  });
});
