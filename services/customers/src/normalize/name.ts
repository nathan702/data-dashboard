const SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv", "v", "md", "phd", "esq"]);
const TITLES = new Set(["mr", "mrs", "ms", "miss", "mx", "dr", "rev", "prof"]);

/** Comparison form of a name: lowercase, no accents or punctuation, single spaces. */
export function nameKey(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z\s'-]/g, " ")
    .replace(/['-]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Tidy a name for display: trimmed, single spaces; ALL-CAPS or all-lowercase becomes Title Case. */
export function tidyName(raw: string | null | undefined): string | null {
  const t = raw?.replace(/\s+/g, " ").trim();
  if (!t) return null;
  if (t === t.toUpperCase() || t === t.toLowerCase()) {
    return t.toLowerCase().replace(/(^|[\s'-])\p{L}/gu, (m) => m.toUpperCase());
  }
  return t;
}

/**
 * Split a single full-name field (FareHarbor's contact name): "Jane Q. Smith Jr.",
 * "Smith, Jane", "Dr. Jane Smith". A best guess; the last word is the last name.
 */
export function splitFullName(raw: string | null | undefined): { firstName: string | null; lastName: string | null } {
  const t = raw?.replace(/\s+/g, " ").trim();
  if (!t) return { firstName: null, lastName: null };
  if (t.includes(",")) {
    const [last, rest] = t.split(",", 2) as [string, string];
    const firstWords = rest.trim().split(" ").filter((w) => !SUFFIXES.has(nameKey(w)));
    if (firstWords.length && !SUFFIXES.has(nameKey(rest))) {
      return { firstName: tidyName(firstWords[0]), lastName: tidyName(last) };
    }
  }
  const words = t.split(" ").filter((w) => !TITLES.has(nameKey(w)) && !SUFFIXES.has(nameKey(w)));
  if (words.length === 0) return { firstName: null, lastName: null };
  if (words.length === 1) return { firstName: tidyName(words[0]), lastName: null };
  return { firstName: tidyName(words[0]), lastName: tidyName(words[words.length - 1]) };
}

/** Last names match when any word of one equals any word of the other ("Garcia" ~ "Garcia Lopez"). */
export function lastNamesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const wa = nameKey(a).split(" ").filter(Boolean);
  const wb = new Set(nameKey(b).split(" ").filter(Boolean));
  return wa.length > 0 && wa.some((w) => wb.has(w));
}

/** Common nicknames; each group is one name. Lowercase, no punctuation. */
const NICKNAME_GROUPS: string[][] = [
  ["alexander", "alex", "xander", "sasha"], ["alexandra", "alex", "alexa", "lexi", "sasha"],
  ["andrew", "andy", "drew"], ["anthony", "tony"], ["benjamin", "ben", "benny"],
  ["catherine", "katherine", "kathryn", "cathy", "kathy", "kate", "katie", "kat", "kay"],
  ["charles", "charlie", "chuck", "chas"], ["christopher", "chris", "topher", "kit"],
  ["christina", "christine", "chris", "tina", "chrissy"], ["daniel", "dan", "danny"],
  ["david", "dave", "davey"], ["deborah", "debra", "deb", "debbie"], ["edward", "ed", "eddie", "ted", "ned"],
  ["elizabeth", "liz", "beth", "betsy", "eliza", "lizzie", "libby", "betty", "ellie"],
  ["eleanor", "ellie", "nora", "elle"], ["emily", "em", "emmy"], ["frederick", "fred", "freddie"],
  ["gregory", "greg"], ["james", "jim", "jimmy", "jamie"], ["jennifer", "jen", "jenny", "jenn"],
  ["jessica", "jess", "jessie"], ["john", "jack", "johnny", "jon"], ["jonathan", "jon", "jonny"],
  ["joseph", "joe", "joey"], ["joshua", "josh"], ["katherine", "kate", "katie", "kathy", "kat"],
  ["kimberly", "kim"], ["lawrence", "larry"], ["margaret", "maggie", "meg", "peggy", "greta", "marge"],
  ["matthew", "matt"], ["michael", "mike", "mikey", "mick"], ["nathaniel", "nathan", "nate", "nat"],
  ["nathan", "nate"], ["nicholas", "nick", "nicky"], ["patricia", "pat", "patty", "trish", "tricia"],
  ["patrick", "pat", "paddy"], ["peter", "pete"], ["rebecca", "becca", "becky"], ["richard", "rick", "rich", "dick", "ricky"],
  ["robert", "rob", "bob", "bobby", "robbie", "bert"], ["samantha", "sam", "sammy"], ["samuel", "sam", "sammy"],
  ["stephen", "steven", "steve"], ["susan", "sue", "susie", "suzanne"], ["theodore", "ted", "teddy", "theo"],
  ["thomas", "tom", "tommy"], ["timothy", "tim", "timmy"], ["victoria", "vicky", "tori"],
  ["william", "will", "bill", "billy", "liam", "willy"], ["zachary", "zach", "zack"],
];
const NICKNAMES = new Map<string, Set<string>>();
for (const group of NICKNAME_GROUPS) {
  for (const n of group) {
    const set = NICKNAMES.get(n) ?? new Set<string>();
    group.forEach((m) => set.add(m));
    NICKNAMES.set(n, set);
  }
}

/** A first name's known nicknames and full forms (itself included), as name keys. */
export function nicknamesOf(firstKey: string): string[] {
  return [...new Set([firstKey, ...(NICKNAMES.get(firstKey) ?? [])])].sort();
}

/**
 * Could these two first names be the same person? Same name, an initial of
 * the other ("J" ~ "Jane"), a known nickname, or one starting with the other
 * when the shorter has at least 3 letters ("Alex" ~ "Alexandra").
 */
export function firstNamesCompatible(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = nameKey(a).split(" ")[0] ?? "";
  const y = nameKey(b).split(" ")[0] ?? "";
  if (!x || !y) return false;
  if (x === y) return true;
  if (x.length === 1 || y.length === 1) return x[0] === y[0];
  if (NICKNAMES.get(x)?.has(y)) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 3 && long.startsWith(short);
}
