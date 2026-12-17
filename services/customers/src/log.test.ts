import { describe, expect, it } from "vitest";
import { DEMO_CONTACTS, demoSecrets } from "./demo.js";
import { makeLogger, scrubMessage } from "./log.js";
import { normalizeAddress } from "./normalize/address.js";
import { normalizeEmail } from "./normalize/email.js";
import { normalizePhone } from "./normalize/phone.js";

function capture() {
  const lines: string[] = [];
  return { lines, log: makeLogger((line) => lines.push(line)) };
}

describe("logging never carries contact details", () => {
  it("refuses free strings, keeps counts and labels", () => {
    const { lines, log } = capture();
    log.info("contacts read", { source: "campminder", records: 12, households: 4, sample: "Alex Brightwater", rule: "Email Match!" });
    const o = JSON.parse(lines[0]!);
    expect(o).toMatchObject({ message: "contacts read", source: "campminder", records: 12, households: 4, sample: "[refused]", rule: "[refused]" });
  });

  it("refuses a label field holding an email", () => {
    const { lines, log } = capture();
    log.info("x", { source: "jane@example.com" });
    expect(JSON.parse(lines[0]!).source).toBe("[refused]");
  });

  it("scrubs emails, numbers, quoted text and names from error messages", () => {
    const m = scrubMessage(`Insert failed for row {"email":"jane@example.com"} phone 202-555-0101 owner Jane Smith at 'x'`);
    expect(m).not.toMatch(/jane|555|Smith/i);
  });

  it("logs nothing from the demo people through a whole run of the helpers", () => {
    const { lines, log } = capture();
    let emails = 0, phones = 0, addresses = 0;
    for (const r of DEMO_CONTACTS) {
      emails += r.emails.map(normalizeEmail).filter(Boolean).length;
      phones += r.phones.map(normalizePhone).filter(Boolean).length;
      if (normalizeAddress(r.address)) addresses++;
      // A careless call passing a whole record must still leak nothing.
      log.info("record seen", r as never);
    }
    log.info("normalized", { source: "campminder", emails, phones, addresses });
    log.error("write failed", new Error(`BigQuery rejected ${JSON.stringify(DEMO_CONTACTS[0])}`), { source: "campminder" });
    log.error("write failed", `${DEMO_CONTACTS[5]!.firstName} ${DEMO_CONTACTS[5]!.lastName} <${DEMO_CONTACTS[5]!.emails[0]}>`);
    const all = lines.join("\n").toLowerCase();
    for (const secret of demoSecrets()) expect(all).not.toContain(secret.toLowerCase());
  });
});
