import { describe, expect, it } from "vitest";
import { DEMO_CONTACTS, demoSecrets } from "../demo.js";
import { makeLogger } from "../log.js";
import { buildSelfCheck, runBuild } from "./run.js";
import { MemoryBuildStore } from "./store.js";

describe("matching build job", () => {
  it("builds, then skips while nothing changed, then rebuilds keeping ids", async () => {
    const store = new MemoryBuildStore();
    store.records = DEMO_CONTACTS;
    const lines: string[] = [];
    const log = makeLogger((l) => lines.push(l));
    expect(await runBuild(store, log)).toBe(true);
    expect(store.writes).toBe(1);
    const ids = store.written!.sourceRecords.map((r) => r.personId);

    expect(await runBuild(store, log)).toBe(true);
    expect(store.writes).toBe(1);
    expect(lines.at(-1)).toMatch(/unchanged/);

    store.records = [...DEMO_CONTACTS, { source: "fareharbor", sourceId: "fh-new", kind: "customer", firstName: "Ada", lastName: "Lovelace", emails: ["ada.l@example.com"], phones: [], address: null }];
    expect(await runBuild(store, log)).toBe(true);
    expect(store.writes).toBe(2);
    expect(store.written!.sourceRecords.slice(0, ids.length).map((r) => r.personId)).toEqual(ids);
  });

  it("logs counts only, never a name, email or phone", async () => {
    const store = new MemoryBuildStore();
    store.records = DEMO_CONTACTS;
    const lines: string[] = [];
    await runBuild(store, makeLogger((l) => lines.push(l)));
    const all = lines.join("\n");
    expect(all).toMatch(/"people":\d+/);
    for (const secret of demoSecrets()) expect(all).not.toContain(secret);
  });

  it("reports a failure instead of crashing", async () => {
    const store = new MemoryBuildStore();
    store.fingerprint = async () => {
      throw new Error("Query error: Unrecognized name: row_hsh");
    };
    expect(await runBuild(store, makeLogger(() => {}))).toBe(false);
  });
});

describe("build self-check", () => {
  it("passes on working stores, keeps ids across its rebuild, and drops its scratch tables", async () => {
    const real = new MemoryBuildStore();
    const scratch = Object.assign(new MemoryBuildStore(), { dropped: false, async dropScratch() { this.dropped = true; } });
    const lines: string[] = [];
    expect(await buildSelfCheck(real, scratch, makeLogger((l) => lines.push(l)))).toBe(true);
    expect(scratch.dropped).toBe(true);
    expect(lines).toHaveLength(8);
  });
  it("fails when a query fails, and still drops the scratch tables", async () => {
    const real = new MemoryBuildStore();
    real.readSettings = async () => {
      throw new Error("Access Denied: Table customers_admin.match_exclusions");
    };
    const scratch = Object.assign(new MemoryBuildStore(), { dropped: false, async dropScratch() { this.dropped = true; } });
    expect(await buildSelfCheck(real, scratch, makeLogger(() => {}))).toBe(false);
    expect(scratch.dropped).toBe(true);
  });
});
