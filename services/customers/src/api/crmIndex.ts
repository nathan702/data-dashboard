import type { ParsedSearch, SearchKey } from "../match/search.js";

/**
 * Search keys sorted by value, for the in-memory copy (PR 7e): exact and
 * prefix lookups by binary search, in milliseconds on hundreds of thousands
 * of keys. Values and person ids are kept in two parallel arrays.
 */
export class SortedKeys {
  private readonly values: string[];
  private readonly people: string[];
  constructor(pairs: Array<[value: string, personId: string]>) {
    pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    this.values = pairs.map((p) => p[0]);
    this.people = pairs.map((p) => p[1]);
  }
  get size() {
    return this.values.length;
  }
  private lowerBound(v: string) {
    let lo = 0;
    let hi = this.values.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.values[mid]! < v) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  /** People with a key starting with `prefix` (never everyone: an empty prefix finds no one), and that pass `test`. */
  withPrefix(prefix: string, out: Set<string>, test: (value: string) => boolean = () => true) {
    if (!prefix) return out;
    for (let i = this.lowerBound(prefix); i < this.values.length && this.values[i]!.startsWith(prefix); i++) {
      if (test(this.values[i]!)) out.add(this.people[i]!);
    }
    return out;
  }
  /** People with exactly this key. */
  exact(value: string, out: Set<string> = new Set()) {
    return this.withPrefix(value, out, (v) => v === value);
  }
}

export interface KeyIndex {
  email: SortedKeys;
  /** Email keys without dots, for prefixes typed with or without them (Gmail keys have none). */
  emailNoDots: SortedKeys;
  phone: SortedKeys;
  zip: SortedKeys;
  street: SortedKeys;
  address: SortedKeys;
  first: SortedKeys;
  last: SortedKeys;
}

export function keyIndex(keys: SearchKey[]): KeyIndex {
  const by: Record<SearchKey["kind"], Array<[string, string]>> = { email: [], phone: [], zip: [], street: [], address: [], first: [], last: [] };
  const noDots: Array<[string, string]> = [];
  for (const k of keys) {
    by[k.kind].push([k.value, k.personId]);
    if (k.kind === "email") noDots.push([k.value.replace(/\./g, ""), k.personId]);
  }
  return {
    email: new SortedKeys(by.email), emailNoDots: new SortedKeys(noDots), phone: new SortedKeys(by.phone), zip: new SortedKeys(by.zip),
    street: new SortedKeys(by.street), address: new SortedKeys(by.address), first: new SortedKeys(by.first), last: new SortedKeys(by.last),
  };
}

/**
 * The people a search finds: the same rules as the SQL (bigqueryStore
 * hitsSql) and keysMatch, answered from the sorted keys.
 */
export function searchIndex(s: ParsedSearch, ix: KeyIndex): Set<string> {
  switch (s.kind) {
    case "email": {
      const out = new Set<string>();
      if (s.email) ix.email.exact(s.email, out);
      ix.emailNoDots.withPrefix(s.prefix, out);
      return out;
    }
    case "phone":
      return ix.phone.exact(s.phone);
    case "zip":
      return ix.zip.exact(s.zip);
    case "address":
      return s.unit ? ix.address.exact(`${s.street}|${s.unit}`) : ix.street.withPrefix(s.street, new Set(), (v) => v === s.street || v.startsWith(`${s.street} `));
    case "name": {
      const first = new Set<string>();
      for (const f of s.first) ix.first.exact(f, first);
      ix.first.withPrefix(s.firstPrefix, first);
      const last = s.lastPrefix ? ix.last.withPrefix(s.last, new Set()) : ix.last.exact(s.last);
      const out = s.either ? new Set([...first, ...last]) : new Set([...first].filter((id) => last.has(id)));
      ix.last.withPrefix(s.wholeLast, out);
      return out;
    }
  }
}
