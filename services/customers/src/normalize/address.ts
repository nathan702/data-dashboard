import type { PostalAddress } from "../types.js";

/** USPS street suffix abbreviations (Publication 28, the common ones). */
const SUFFIX: Record<string, string> = {
  ALLEY: "ALY", AVENUE: "AVE", AV: "AVE", AVN: "AVE", BOULEVARD: "BLVD", BOUL: "BLVD", BRANCH: "BR", BRIDGE: "BRG",
  CENTER: "CTR", CIRCLE: "CIR", CIRC: "CIR", COURT: "CT", COVE: "CV", CRESCENT: "CRES", CREEK: "CRK", CROSSING: "XING",
  DRIVE: "DR", DRV: "DR", ESTATES: "ESTS", EXPRESSWAY: "EXPY", EXTENSION: "EXT", FERRY: "FRY", FIELD: "FLD",
  FOREST: "FRST", FORK: "FRK", GARDENS: "GDNS", GLEN: "GLN", GREEN: "GRN", GROVE: "GRV", HARBOR: "HBR",
  HEIGHTS: "HTS", HIGHWAY: "HWY", HILL: "HL", HILLS: "HLS", HOLLOW: "HOLW", ISLAND: "IS", JUNCTION: "JCT",
  KNOLL: "KNL", LAKE: "LK", LANDING: "LNDG", LANE: "LN", LOOP: "LOOP", MANOR: "MNR", MEADOW: "MDW", MEADOWS: "MDWS",
  MILL: "ML", MOUNT: "MT", MOUNTAIN: "MTN", ORCHARD: "ORCH", PARK: "PARK", PARKWAY: "PKWY", PKY: "PKWY", PASS: "PASS",
  PATH: "PATH", PIKE: "PIKE", PINES: "PNES", PLACE: "PL", PLAZA: "PLZ", POINT: "PT", RIDGE: "RDG", ROAD: "RD",
  ROUTE: "RTE", ROW: "ROW", RUN: "RUN", SPRING: "SPG", SPRINGS: "SPGS", SQUARE: "SQ", STATION: "STA", STREET: "ST",
  STR: "ST", SUMMIT: "SMT", TERRACE: "TER", TRACE: "TRCE", TRAIL: "TRL", TURNPIKE: "TPKE", VALLEY: "VLY",
  VIEW: "VW", VILLAGE: "VLG", VISTA: "VIS", WALK: "WALK", WAY: "WAY", WOODS: "WDS",
};
const DIRECTION: Record<string, string> = {
  NORTH: "N", SOUTH: "S", EAST: "E", WEST: "W", NORTHEAST: "NE", NORTHWEST: "NW", SOUTHEAST: "SE", SOUTHWEST: "SW",
};
/** Unit designators → USPS form. "#" is a unit with no designator. */
const UNIT: Record<string, string> = {
  APARTMENT: "APT", APT: "APT", UNIT: "UNIT", SUITE: "STE", STE: "STE", FLOOR: "FL", FL: "FL", BUILDING: "BLDG",
  BLDG: "BLDG", ROOM: "RM", RM: "RM", LOT: "LOT", SPACE: "SPC", SPC: "SPC", TRAILER: "TRLR", TRLR: "TRLR",
  DEPARTMENT: "DEPT", DEPT: "DEPT", PENTHOUSE: "PH", PH: "PH", BASEMENT: "BSMT", BSMT: "BSMT", "#": "#",
};
const STATES: Record<string, string> = {
  ALABAMA: "AL", ALASKA: "AK", ARIZONA: "AZ", ARKANSAS: "AR", CALIFORNIA: "CA", COLORADO: "CO", CONNECTICUT: "CT",
  DELAWARE: "DE", "DISTRICT OF COLUMBIA": "DC", "WASHINGTON DC": "DC", FLORIDA: "FL", GEORGIA: "GA", HAWAII: "HI",
  IDAHO: "ID", ILLINOIS: "IL", INDIANA: "IN", IOWA: "IA", KANSAS: "KS", KENTUCKY: "KY", LOUISIANA: "LA", MAINE: "ME",
  MARYLAND: "MD", MASSACHUSETTS: "MA", MICHIGAN: "MI", MINNESOTA: "MN", MISSISSIPPI: "MS", MISSOURI: "MO",
  MONTANA: "MT", NEBRASKA: "NE", NEVADA: "NV", "NEW HAMPSHIRE": "NH", "NEW JERSEY": "NJ", "NEW MEXICO": "NM",
  "NEW YORK": "NY", "NORTH CAROLINA": "NC", "NORTH DAKOTA": "ND", OHIO: "OH", OKLAHOMA: "OK", OREGON: "OR",
  PENNSYLVANIA: "PA", "RHODE ISLAND": "RI", "SOUTH CAROLINA": "SC", "SOUTH DAKOTA": "SD", TENNESSEE: "TN",
  TEXAS: "TX", UTAH: "UT", VERMONT: "VT", VIRGINIA: "VA", WASHINGTON: "WA", "WEST VIRGINIA": "WV",
  WISCONSIN: "WI", WYOMING: "WY", "PUERTO RICO": "PR",
};

export interface NormalAddress {
  /** House number and street in USPS form, without the unit: "123 N MAIN ST". */
  street: string;
  /** Unit in USPS form, "" when there is none: "APT 4B", "# 12". */
  unit: string;
  city: string;
  state: string;
  zip: string;
  /**
   * For matching: street, unit and ZIP (city and state when there's no ZIP).
   * Two addresses only match when the units are the same, both empty included.
   */
  matchKey: string;
}

function clean(s: string | null | undefined): string {
  return (s ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/#/g, " # ")
    .replace(/[.,;:]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Pull a unit out of a list of words: "APT 4B", "UNIT C", "# 12", "4B" after "#". */
function takeUnit(words: string[]): { rest: string[]; unit: string } {
  for (let i = 0; i < words.length; i++) {
    const designator = UNIT[words[i]!];
    if (!designator) continue;
    const value = words.slice(i + 1).join("").replace(/^#/, "");
    if (!value && designator !== "BSMT" && designator !== "PH") continue;
    return { rest: words.slice(0, i), unit: value ? `${designator} ${value}` : designator };
  }
  return { rest: words, unit: "" };
}

export function canonicalUnit(unit: string): string {
  // "APT 4B" and "# 4B" and "UNIT 4B" are the same door: match on the value.
  const value = unit.split(" ").slice(1).join(" ");
  return value || unit;
}

/**
 * Standardize an address locally (no outside service). Null when there's no
 * street line or no way to place it (no ZIP and no city + state).
 */
/**
 * The street line in USPS form and its unit, as matching sees them ("12 Heron
 * Lane Apt 3" → street "12 HERON LN", unit "APT 3"). Null without a street.
 * Also used to read a street address typed into the CRM's search box.
 */
export function normalizeStreetLine(line1: string | null | undefined, line2?: string | null): { street: string; unit: string } | null {
  const l1 = clean(line1);
  if (!l1) return null;
  let { rest, unit } = takeUnit(l1.split(" "));
  const l2 = clean(line2);
  if (!unit && l2) {
    const fromLine2 = takeUnit(l2.split(" "));
    unit = fromLine2.unit || l2.replace(/\s+/g, "");
  }
  let words = rest.map((w) => DIRECTION[w] ?? w);
  if (words[0] === "P" && words[1] === "O" && words[2] === "BOX") words = ["PO", "BOX", ...words.slice(3)];
  if (words[0] === "POST" && words[1] === "OFFICE" && words[2] === "BOX") words = ["PO", "BOX", ...words.slice(3)];
  // Abbreviate the street suffix: the last word, or the one before a trailing direction.
  const last = words.length - 1;
  const at = last > 0 && Object.values(DIRECTION).includes(words[last]!) ? last - 1 : last;
  if (at > 0 && SUFFIX[words[at]!]) words[at] = SUFFIX[words[at]!]!;
  const street = words.join(" ");
  return street ? { street, unit } : null;
}

export function normalizeAddress(a: PostalAddress | null | undefined): NormalAddress | null {
  if (!a) return null;
  const line = normalizeStreetLine(a.line1, a.line2);
  if (!line) return null;
  const { street, unit } = line;
  const zip = (a.zip ?? "").replace(/\D/g, "").slice(0, 5);
  const stateRaw = clean(a.state);
  const state = STATES[stateRaw] ?? (stateRaw.length === 2 ? stateRaw : "");
  const city = clean(a.city);
  const zipOk = zip.length === 5;
  if (!zipOk && !(city && state)) return null;
  const place = zipOk ? zip : `${city}|${state}`;
  return { street, unit, city, state, zip: zipOk ? zip : "", matchKey: `${street}|${canonicalUnit(unit)}|${place}` };
}
