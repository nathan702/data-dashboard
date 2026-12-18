# Customer database + email sync (roadmap item 15): plan

Status: **privacy design signed off (with the changes below); build plan
agreed. Phases 1 and 2 built (through PR 8 and 7e); Phase 3 started: PR 10
(HubSpot: 10a ingestion and Settings, 10b preview and joining) built; the
birth-date change next.**

Decisions so far:
- Per-person campaign history, free-text notes and financial aid status
  **are** stored (3.3), with the safeguards in 3.4.
- HubSpot **waiver contacts** are imported (section 2).
- Statuses, filters and audiences are **not** hard-coded: admins define them,
  and new fields add new filters (section 6). The prototype's look isn't
  copied: the screens follow the dashboard's plain style.
- Everyone with an email (customers and families) may be added to the email
  tool unless unsubscribed; every email has an unsubscribe link.
- Same Google Cloud project; the screens live on the same website.

## 1. What the colleague's prototype asks for

The prototype ("Calleva Family CRM") is a working page built from one-off
exports of Campminder, Shopify and FareHarbor. It shows what a marketing user
wants to do. Each wish is listed with where it fits in this plan.

| # | Wish | Fits? |
|---|---|---|
| 1 | **Search households** by parent name, email, child's name, city or ZIP; a household list with filters (status, region, tag) and sorting (most kids, store spend, closest, longest with Calleva) | Phase 2 (lookup) |
| 2 | **Household page**: parents and their emails, children (first name, age next summer), camp sessions per child for this season and last, River Store spend, order count and categories, FareHarbor bookings (River School classes, farm events / Pizza Night, Haunted Forest tickets and seasons), FareHarbor opt-in, "also in FareHarbor as" with how it matched, which sources it came from | Phases 2–3. Children: first name and age only (see 3.3) |
| 3 | **Statuses**: Active, New, Lapsed, Past camper, Prospect (Campminder account but never enrolled), Store customer, River School, Farm & events, Haunted Forest visitor | Phase 2, but as admin-defined rules, not fixed (section 6). His list is a starting example |
| 4 | **Suggested next actions**: rules such as a re-registration reminder, win-back, a child ageing into Explorers / specialty week / High Adventure / LIT, aged out, cross-sell River School, gear, Haunted Forest, Pizza Night, horse programs | Later (Phase 6). Rules only, no AI |
| 5 | **Free-text notes and tags** per household (VIP, Donor, Scholarship family, Staff family, Board, Alumni parent, School contact, Met in person, Do not email) | Phase 2: notes and admin-managed tags. Financial aid comes from Campminder rather than a hand-set tag |
| 6 | **Audience builder**: status, program and year, child's age range, store purchases (any / bought a boat / none), camp family or not, FareHarbor activity, region, distance band, tags, flags (camped this year, teen, horse, multi-program, 3+ kids, opted in); 19 saved audiences with live counts; leaves out people with no email and people marked Do not email | Phase 4, with filters generated from a field catalog that grows (section 6). His saved audiences become examples anyone can save, not built-ins |
| 7 | **Export CSV for Emma** (emails, names, address, children's names and ages, tags) and **Copy emails** | ⚠️ **Conflicts** (3.4): replaced by the email sync, which sends an audience straight to the email tool. No bulk contact downloads |
| 8 | **Campaign tracking**: name, code, channel, audience frozen on the send date, spend, landing page, opens, clicks, registrations, revenue, ROI, registrations matched back to the audience | Phase 5: who was sent each mailing, opens and clicks per person (from the email tool), audiences frozen on the send date, and registrations matched back |
| 9 | **Marketing calendar**: key dates, campaigns, ad deadlines, each linked to an audience | Not part of item 15. A shared calendar, or HubSpot's marketing calendar, does this better |
| 10 | **Program health**: retention per program (Protect / Grow / Focus) | Already on the dashboard (Returning families, report builder). A program view of it could be a dashboard item |
| 11 | **Overview**: household counts, overlap between business lines, ages, regions, distance, store categories, River School classes, first season | Phase 4, as counts on the audience page. Most of these are already dashboard reports |
| 12 | **Data sources**: imports refreshed by hand every quarter; Square, HubSpot (school programs, horseback) and Emma (unsubscribes, opens, clicks) planned | Automatic syncs replace the quarterly exports. HubSpot is Phase 3 |

## 2. Contact data by source

None of today's connectors keep contact details, and nothing below changes
them. Contact data comes in through **new, separate ingestion paths**, run as
a new service account that writes only to the new datasets. Wherever a source
allows it, they use their own credentials.

| Source | What exists | How we'd get it | New access needed | Missing / caveats |
|---|---|---|---|---|
| **Campminder** | Campers: PersonID, name, birth date, home address. Parents (F1P1, F1P2, and F2P1, F2P2 for a second household): name, email, phones. Household ID | A **second report** written by the existing automation to a **new Google Sheet** ("Campminder contacts"), shared only with the new account. The current sheet and its connector stay as they are | Add these columns to the new report: Household ID, camper first and last name, birth date (turned into an age on import, then dropped), Addr1, **Addr2 (apartment)**, City, State, ZIP; for each parent F1P1–F2P2: first and last name, email, cell phone, home phone. Campminder's API is an alternative, but it's a separately licensed partner API, so the sheet is simpler | Email opt-out: Campminder has no marketing-consent field I can rely on. Prospects (an account but never enrolled) appear only if the report includes them |
| **FareHarbor** | Each booking's contact: one full-name field, email, phone, and whether they ticked "subscribe to email updates". No address | The same External API the dashboard already uses: re-read bookings and keep only the `contact` block, keyed by booking id | None. The same API keys cover it; the new account is given read access to those two secrets | The name is one string (splitting it into first and last is a best guess). Custom-field answers (participants' names, notes) are never read. No address, so no address matching |
| **Square** | Customer directory: given and family name, email, phone, address, and an `email_unsubscribed` preference. Orders and payments carry a `customer_id` when a customer is attached | Customers API (`ListCustomers` / `SearchCustomers`), linked to orders by `customer_id` | A **new Square application** with its own production access token, in a new secret. Square personal access tokens can't be limited to one permission, so this token is as powerful as the existing one; the gain is that only the new account can read it. (An OAuth app limited to `CUSTOMERS_READ` + `ORDERS_READ` is possible but much more work) | Most Farm Store and concession sales have no customer attached (cash, a card with no receipt email), so Square adds fewer people than its sales numbers suggest |
| **Shopify** | Customers: first and last name, email, phone, default address, email and SMS marketing consent. Orders point to a customer | Admin GraphQL `customers` query, plus each order's customer id | A **second Dev Dashboard app** ("Customer database") with `read_customers` and `read_orders` (+ `read_all_orders` for full history), and **protected customer data access** at Level 2 (name, email, phone, address), declared in the app's settings. The existing dashboard app keeps its current scopes | Guest checkouts still have a customer record with the email. Full order history needs Shopify's `read_all_orders` approval again for the new app |
| **HubSpot** | Every contact: name, email, phone, address, contact type, linked companies (schools) and programs (HubSpot's deals, renamed "Programs"). School staff contacts often carry phone, address and job title | All contacts read every hour (latest copy only) with the customer database's own service key; associations API (v4) for the links to companies and programs (decided 2026-12-18, PR 10) | A **second service key** (`hubspot-customers-key`, readable by `customers-ingest` only) with `crm.objects.contacts.read`, `crm.schemas.contacts.read`, `crm.objects.companies.read`, `crm.objects.deals.read` and `crm.schemas.deals.read`. The dashboard's key stays as it is. No custom-object or communication-preferences scopes: programs are deals, and only the waiver's "Marketing OK?" counts | School staff are "school program contacts": outside households unless their other records put them in one (a teacher who is also a camp parent) |
| **HubSpot waivers** | Waiver contacts (contact type "Waiver Submission"): name and email only (no phone or address), date added (the date signed), "Marketing OK?", birth date once the form fills a HubSpot property; linked to programs (deals), with the labels **Child** and **Parent/Guardian** between contacts and **Waiver Signer Only** on a parent's link to a program they signed for but didn't attend | The same read; the contact-to-contact labels give households directly (participant ↔ parent) | Covered by the same key. Which contact-type values mark waiver participants and school contacts, which labels mean child, parent, "leave out" and "signed only", and which properties are Marketing OK?, birth date, job title and program date are chosen on Settings → HubSpot, from HubSpot's own lists | Only allow-listed properties are asked for (name, email, phone, address, date added, Marketing OK?, birth date, job title), so nothing else is ever received: no medical, allergy or emergency-contact answers. Contacts linked only by a "leave out" label (emergency contacts) aren't imported. People who answer No to Marketing OK? are kept, marked, and never emailed |
| **Emma** (email tool) | Members: email, name fields, status (active / opted out / error), groups; mailings with opens and clicks | Emma API: account id plus public and private API keys | New secrets `emma-account-id`, `emma-public-key`, `emma-private-key`, readable only by the sync account. Read access first; write (add members to a group) only in Phase 5 | **To check before Phase 5:** that the API (now under Marigold) still offers these endpoints, and how a bulk import treats addresses that already opted out. Built behind an "email tool" interface so it can be swapped for another tool |

**One finding about today's setup:** `infra/setup.sh` gives
`dashboard-connectors` *project-wide* Secret Manager access, so it could read
any new secret, including the contact-source and Emma keys. Phase 1 changes it
to access per secret (the same secrets it uses now), so no new secret is
readable by the dashboard's accounts.

## 3. Privacy design (signed off)

### 3.1 Where it lives

- **BigQuery, the same Google Cloud project, three new datasets**, separate
  from `raw_*`, `staging` and `marts`:
  - `raw_contacts`: what each source sent, **latest copy only** (overwritten on
    each sync, not versioned like `raw_*`), so old addresses and numbers don't
    pile up. Time travel set to the 2-day minimum.
  - `customers`: the rebuilt people, households, links and summaries.
  - `customers_admin`: merge rules, removals (as keyed hashes, see 3.6),
    access log, sync log.
- Nothing about contact data is written to the existing datasets, Firestore,
  logs or Slack. The existing privacy rules don't change.
- **customers-api's memory** (PR 7e) holds a read-only copy of the
  `customers` tables it serves, plus notes and financial-aid rules, so pages
  don't wait on BigQuery. It's not a new storage location: nothing is written
  to disk, the copy is gone when the instance stops (it scales to zero
  outside working hours), it's read by the same `customers-api` account that
  reads BigQuery, and logs about it carry counts and timings only.
- Activity (camp sessions, bookings, orders) is joined in from the marts
  **one way**: the customer build reads the marts, and the marts never read
  the customer data. Joins use ids the marts already have (booking id, order
  id, the keyed camper and household hashes), so the marts gain no new
  columns.
- Alternative, if more people get Owner/Editor on `calleva-dashboard` later:
  a separate Google Cloud project for these datasets. Project-level roles
  can read every dataset, so today the boundary rests on that project having
  only one or two owners.

### 3.2 Who can read it

| Who | Access |
|---|---|
| `customers-ingest` (new account) | Writes `raw_contacts`; reads only its own secrets (+ the FareHarbor keys) |
| `customers-build` (new account) | Reads `raw_contacts`, `marts`, `customers_admin`; writes `customers` |
| `customers-api` (new account, a new Cloud Run service) | Reads `customers`; writes the access log |
| `customers-sync` (new account) | Reads `customers`; reads the Emma secrets; writes the sync log |
| Dashboard accounts (`dashboard-api`, `-connectors`, `-transform`, `-digest`) | **None** |
| Staff | Only through the app, and only people on a separate list (`config/customerAccess`: viewers, sensitive (notes and financial aid), admins). Unlike the dashboard, not everyone signed in. Admins: removals, merge rules, match preview, sync settings |
| Direct BigQuery access | Project owners only, for repairs. BigQuery's data-access audit logs (on by default) record it |

Every lookup and audience search writes an **access log** row: who, when,
which person or household they opened, what kind of search and how many
people it found (never the search text), or the audience's filters and
count. Never the contact details themselves. Admins can see it.

### 3.3 What's stored

Per **source record** (`raw_contacts`): source, source id, first and last
name, emails, phones, postal address (line 1, **unit**, city, state, ZIP),
the source's own marketing-consent flag, and the ids that link it to
activity (Campminder household ID, booking id, order id, customer id).

Per **person** (`customers`): person id; type (parent/guardian, camper,
customer, organization contact); best name; all emails and phones
(normalized); standardized address; the source records behind them and the
rule that matched each one.

- **Campers (minors):** first and last name (needed to tell siblings apart
  and to match), **age on June 1 of next summer and birth year** worked out
  on import, and their camp history from the marts. *Changed 2026-12-18,
  approved by the user (PR 10 planning):* full **birth dates** are to be
  kept for everyone (campers, HubSpot participants and parents), for
  filtering by exact age; viewers will see age and birth year, admins the
  full date. Built in its own PR after PR 10b; until then, birth year only. Not stored: birth date,
  photos. *Changed 2026-12-18, approved by the user (PR 7b):* school (named
  as on Settings → Schools), school grade, camp grade and gender per season,
  and years as a camper are now copied from the marts and shown to every CRM
  viewer.
- **Households (PR 7b, approved 2026-12-18):** parents' occupation
  categories (never the answers), "How did you hear about us" (the dropdown
  choice only, never the text added to it), and the home's location
  **rounded to about 100 m** with its distance to Poolesville, from
  Campminder's primary home. The map on the household page asks
  OpenStreetMap for tiles only; no name or address is sent.
- **Money (PR 7b, admins only):** Campminder charges and credits per season
  with their line items, and FareHarbor booking totals. Payments, refunds
  and balances owed are not copied.

Per **household**: household id, members and their roles (a camper can belong
to two households), address, and summaries worked out from the marts: first
and latest season, programs per season, store spend and order count,
FareHarbor bookings by business line, status (wish 3), distance to Poolesville
(from the map coordinates already in the marts).

**Email status:** a copy of the email tool's status for each address
(subscribed / unsubscribed / bounced / not in the tool), refreshed every
sync. The email tool is the only place it's changed.

**Tags:** a list that admins manage (VIP, Staff family, Board, Alumni parent,
School contact, Met in person, Do not email…), so tags stay consistent and
filterable.

**Notes:** free-text notes typed by staff on a person or household, with who
wrote them and when (edits keep the previous text for 30 days, then it's
gone). Notes in the source systems are **not** imported unless that's decided
per source. Notes are the one thing that can't be rebuilt from a source, so
they're kept in their own table (`customers_admin.notes`) with BigQuery's
7-day time travel as the undo.

**Financial aid:** per household and season, from Campminder's Financial
report: whether aid was given and the amount (the aid/discount lines already
imported; which financial categories or line items count as aid is chosen
later on Settings). Not the application, documents or reasons.

**Campaigns:** each mailing (from the email tool, or a campaign entered by
hand for other channels): who it was sent to, frozen on the send date, and per
person: sent, opened, clicked, bounced, unsubscribed. Registrations and orders
after the send are matched back from the marts.

### 3.4 What's never stored, and safeguards for the sensitive parts

Never stored:

- Card details of any kind (numbers, last 4, brand, expiry), bank or check
  numbers, payment and refund descriptions.
- Medical, allergy, dietary, health, disability or medication information,
  including waiver answers about them.
- Full birth dates, Social Security numbers.
- Source free-text (FareHarbor custom-field answers, HubSpot notes and
  emails, Campminder text answers) unless decided per source. *Decided for
  HubSpot (PR 10):* program (deal) names, company (school) names and school
  contacts' job titles are kept, to show how a contact is connected to
  Calleva. The user judged program names not private.
- Campminder balances owed per family (PR 7b copies charges and credits
  only, never payments or refunds, so no balance can be worked out).
- Downloaded contact files: the app has no CSV or "copy emails" for
  contact lists (wish 7). Audiences go to the email tool through the sync.

Safeguards:

- **Two access levels.** *Viewers* see contact details, activity (with the
  camper and household details above, since 2026-12-18), tags and
  campaigns. Money is for admins only, and opening it is logged
  (`money_view`). **Notes and financial aid** need the *sensitive* level, given
  per person on the access list. Admins have it.
- The notes box says what not to write (medical, custody, card details) and
  the self-check counts notes that look like a card number or SSN (count only).
- Opening notes or financial aid is written to the access log.
- Financial aid is never an audience filter for the email sync, and never
  sent to the email tool.

### 3.5 How long it's kept

- Rebuilt from the sources every run. **Someone deleted in every source
  disappears at the next rebuild.**
- **People inactive for 5 years** are left out even if a source still has
  them, and their notes and campaign history are deleted. Inactive means
  **all** of these for 5 years: no enrollment, booking, order or waiver; no
  email sent to them; not added to a list or audience. Someone still
  receiving emails stays.
- Campaign history per person: 5 years from the send date.
- `raw_contacts`: the latest copy only, with 2 days of time travel (BigQuery
  then keeps a further 7 days of fail-safe that can't be turned off).
- Access log and sync log: 1 year.
- No extra backups: everything can be rebuilt from the sources.

### 3.6 Removing a person

An admin opens the person and chooses **Remove**. This:

1. adds their emails, phones and source ids to `customers_admin.removals`
   **as keyed hashes** (the same key as the warehouse), with who, when and
   why, so the removal list itself holds no contact details;
2. deletes their notes and campaign history, and makes ingestion drop
   matching records before they're written, and the build leave them out. They're gone from `customers` immediately and from
   `raw_contacts` at the next sync (then 2 + 7 days of BigQuery retention);
3. adds them to the email tool's suppression list (Phase 5), if asked;
4. shows a checklist of the source systems where the person still is
   (Campminder, Square…), because the database is read-only and can't delete
   them there.

An "undo" removes the hashes, and the person comes back at the next sync.
(Built in PR 8: an email or phone another person also has is not hashed, so
that removing one person can't drop a shared family address; see section 11.)

### 3.7 Other safeguards

- Logs: the new services log only counts and ids, never rows. A test fails
  if a known test email, phone or name shows up in log output.
- Address standardization is done **locally** (USPS abbreviations and unit
  rules). Sending more addresses to the Census geocoder would share them with
  a third party, so it's not done without a separate OK.
- One-off contact exports (spreadsheets, files shared in Slack, copies in
  other tools) are replaced by this database and should be deleted once it
  is live.

## 4. Matching

Each source record → **person** → **household**.

**Normalizing:** emails lowercased and trimmed (+tags removed; dots ignored
only for gmail.com). Phones in E.164 (US default); extensions dropped.
Addresses: USPS street abbreviations, directions, unit designators
(Apt / Unit / # / Ste) pulled into a separate unit field, ZIP5.

**Person rules, in order:**

1. Same email → same person.
2. Same phone **and** compatible first names (same, initial, or a common
   nickname) → same person. A shared family phone without matching first
   names links the household (below) but not the person.
3. Same standardized address **and unit** + same last name + compatible
   first name → same person.

**Household rules:** the Campminder Household ID first (a camper with two
households belongs to both); then the same standardized address **and the
same unit** + the same last name; then a shared phone.

**Guards:** addresses, phones and emails shared by more than a few
unrelated households (schools, Calleva's own address and staff emails,
`info@`-style addresses) are left out of matching; groups that grow larger
than a set size are flagged instead of merged. "Always merge" / "never merge"
rules (by source record) are added only if the preview shows they're needed.

**Preview first:** matching runs in preview mode until an admin turns it
on. The preview shows people and households per source, overlaps between
sources (for example camp families who also go to Haunted Forest), how many
matches each rule made, the largest groups, and a sample of matches on each
rule to check.

## 5. Email sync (Emma today)

- **The email tool holds subscription status.** The sync reads every member
  and their status at the start of each run, including opted-out, bounced and
  deleted members.
- It **adds** people to a chosen group / audience and **updates** name
  fields. It **never** changes a member's status, never deletes, and
  **never adds an address that is opted out, bounced or deleted in the tool**,
  on the removal list, tagged Do not email, or unsubscribed in its source
  (Shopify consent, Square `email_unsubscribed`).
- **Who may be added:** every customer and family with an email, from any
  source, unless unsubscribed anywhere (decided; every email carries an
  unsubscribe link). Organization contacts (school staff) only when an
  audience includes them on purpose.
- **Dry run first:** each audience shows "would add N, update M, skip K
  (unsubscribed / suppressed)" before anything is sent. The first live runs
  have a per-run ceiling on how many it adds.
- After each run, the sync reads the tool again and checks that no opted-out
  address changed status. If one did, it stops and alerts admins.
- Built behind an email-tool interface (list members, list opt-outs, add to
  group, update fields), so a different tool means a new adapter, not a new
  design.

## 6. Flexible statuses, filters and audiences

Nothing like the prototype's fixed lists is built in.

- **Field catalog.** Every filterable fact is a field defined once in code
  (like the report builder's vetted fields): household and person fields
  (state, ZIP, distance, number of children, children's ages, tags, email
  status), and activity fields from the marts with a season or date
  parameter (enrolled in session group / program, sessions, FareHarbor
  booking in business line / item, store order with product type or
  category, spend, waiver signed, campaign sent / opened / clicked). Adding a
  source or a mart field adds filters; the UI is generated from the catalog.
- **Filters** combine with AND / OR / NOT and relative seasons ("last
  season", "this season", "any season before"), so "camped last season, not
  this season" is a filter, not a status.
- **Statuses** are named rules admins write on Settings from the same
  filters, in order (first match wins), per business line or overall. His
  nine statuses become starter rules that can be edited or deleted.
- **Audiences** are saved filters, private or shared, with live counts.
- New fields are additions to the catalog, so filters, statuses and audiences
  grow without changing the screens.

**Look:** the dashboard's existing plain style: dense tables, system font,
no hero tiles, gradients, emoji or coloured badges everywhere. The household
page is a plain page of sections (contacts, people, activity by season, notes,
campaigns), not a card grid.

## 7. Speed

The data is small (tens of thousands of people), so BigQuery scans are
small. `customers.people` clustered by normalized email and last name,
with a BigQuery search index on names, emails and phones. Single lookups
should take ~1 s, audience counts 1–3 s. (PR 7e: lookups and pages are now
served from a copy in customers-api's memory, kept warm in working hours;
see Session 4.) The new API is its own Cloud Run
service, so a cold start adds a few seconds to the first request (the same
trade-off as item 19). The self-check measures and reports both times, but
doesn't fail the deploy on them.

## 8. Testing and self-check

- Tests run against an in-memory demo with made-up people (no real data in
  the repository), including cases for every matching rule and guard, the
  never-re-add rule, removals, and the logging check.
- New deploy self-check probes for every new BigQuery query: match preview
  totals add up to the source record counts; every person is in exactly one
  cluster per rule; household summaries match the marts' totals; a lookup and
  an audience count run with typed parameters; the removal filter leaves out
  a seeded test hash; the sync dry run's totals add up. Probes report counts,
  never contact details.

## 9. Phases

**Phase 1 — foundations, Campminder + FareHarbor contacts, match preview.**
New datasets, accounts and per-secret access (including the
`dashboard-connectors` fix); ingestion of the new Campminder contacts sheet
and FareHarbor booking contacts; normalizing; matching; the **match preview
page** for admins; removals (admin-only); self-check probes. Useful on its
own: the first real count of how many families Calleva has and how much camp,
River School and Haunted Forest overlap, with matches to check. No lookup for
staff yet. *Needs from Calleva:* the new Campminder report and sheet.
Meanwhile, start the Shopify and HubSpot access requests for Phase 3.

**Phase 2 — turn matching on, lookup.** After the preview is approved:
search and household / person pages for people on the access list (viewer and
sensitive levels), tags, notes, financial aid, access log, and "always/never
merge" rules if the preview showed the need.

**Phase 3 — HubSpot (contacts and waivers), Shopify, Square.** One source per
pull request, each with its own preview before it joins. Waivers first if
they're the bigger list.

**Phase 4 — field catalog, filters, statuses, audiences** (section 6), with
saved audiences and counts, without downloads.

**Phase 5 — email sync and campaigns.** 5a: read status, mailings and
per-person sends, opens and clicks from Emma. 5b: dry runs. 5c: live adds to
Emma groups, with the ceiling. 5d: campaigns entered by hand for other
channels, and registrations matched back.

**Phase 6 — later, needs its own OK:** suggested next actions (rules).

## 10. Repository and website

**This repository**, as separate pieces: `services/customers` (ingest, build
and sync jobs) and a separate `customers-api` Cloud Run service with its own
account. **Same website, two modes** (decided after PR 6): the Dashboard
at `/` (where every existing link, saved report and Slack digest already
points) and the **CRM** at `/crm`, each with its own top bar, so neither
crowds the other. Right after signing in, people on the customer access
list choose Dashboard or CRM; a button at the top right switches. Everyone
else sees only the Dashboard. The site sends `/customers-api` to the new
service, which checks the list itself (hiding the CRM is convenience, not
the protection). This reuses the connector framework, privacy
helpers, CI, demo warehouse and deploy self-check, and keeps one place to
maintain. The boundary that matters is **who can read the data** (separate
datasets and accounts), not where the code is. Revisit when the intranet
(item 16) gives each app its own Firebase project: the Customers screens
could move to `customers.tools.calleva.org` then.

## 11. Build plan by session and pull request

Each **session** is one Claude Code session, sized to fit its work; each
starts by reading this file, `PLAN.md` and `SETUP.md`. Each **PR** is merged
only on your "merge" with CI green, deploys, and passes the deploy
self-check, including new probes for every new BigQuery query. ⏸ marks a
point where work stops for you.

Matching runs in TypeScript in the build job (in memory: tens of thousands of
records), so the rules are tested with the demo data rather than only by the
self-check. BigQuery stores the results and serves lookups and audiences.

### Session 1 — foundations (Phase 1)

**PR 1 · Infrastructure** (built; see SETUP.md → Customer database). `infra/setup.sh`: datasets `raw_contacts`,
`customers`, `customers_admin` (2-day time travel on `raw_contacts`); service
accounts `customers-ingest`, `customers-build`, `customers-api`,
`customers-sync` with the grants in 3.2; `dashboard-connectors` changed from
project-wide secret access to the secrets it uses; empty secrets for the new
sources. No app code.
- *You, after merge:* run `bash infra/setup.sh` in Cloud Shell (the deployer
  account can't create datasets or accounts), then check Data status shows
  every source syncing.

**PR 2 · Customers service skeleton** (built). `services/customers` with the
normalizing library (emails, phones, addresses with units, names and
nicknames), the removal filter, the logger that refuses anything but counts
and labels, the log-leak test, and made-up demo people. The `customers-job`
Cloud Run job is deployed from PR 3, when it first has work to do.

### Session 2 — contact ingestion (Phase 1)

**PR 3 · Campminder contacts** (built). Reads the "CRM export" report (all
of Campminder, any year), which the campminder-sync robot writes to its own
sheet, into `raw_contacts.campminder` (latest copy only), in the same hourly
`customers-ingest` job. Campers keep birth year only (age is worked out from
it). Parents have no Campminder id in the report, so each is keyed as parent
1 or 2 of family 1 or 2 of the household; F2 is the alternate home, its own
household. The sheet id is in the secret `campminder-contacts-sheet-id`; the
deploy self-check reads the header row.

**PR 4 · FareHarbor contacts** (built). Booking contact blocks into
`raw_contacts.fareharbor`, keyed by company and booking id, by the
`customers-ingest` job (hourly), which PR 4 deploys with its self-check.
Cursors are kept in `raw_contacts._state` (the account has no Firestore
access). Removals are read from `customers_admin.removals` (column `hash`)
once the API creates that table.
- *You:* two `gcloud secrets add-iam-policy-binding` commands per company
  (given in the PR) so `customers-ingest` can read the FareHarbor keys.

### Session 3 — matching and preview (Phase 1)

**PR 5 · Matching build** (built). Source records → people → households with
the rules and guards in section 4, by the `customers-build` job (hourly at
:25; skipped when no source and no setting changed). Written in TypeScript, in
memory (`services/customers/src/match/build.ts`), reusing PR 2's normalizing.
Writes `customers.source_records`, `people`, `households`,
`household_members`, `match_links` (which rule linked what, and links refused)
and `match_stats` (counts only, kept per build), and appends id changes to
`customers.person_id_changes`. Decisions made while building:
- *Email needs compatible first names too.* A family email shared by two
  parents doesn't make them one person; it links their household, as a
  shared phone does. A booking with no name still joins by email.
- *No person ever holds two incompatible first names* (the safety cap), so a
  chain like Christopher ~ Chris ~ Christina stops at Christina.
- *Campers aren't matched* (each is a Campminder PersonID); they're members
  of their Household ID, and both homes for a camper with two.
- *Households* join on the same address and unit with a matching last name,
  a shared phone with a matching last name, or a shared email between
  different first names; never into one with more than 3 last names.
  Organization contacts stay out of households.
- *Guards:* role addresses, any email, phone or address seen with more than 3
  last names, and `@calleva.org` (a default; `customers_admin.match_exclusions`
  replaces it once Settings has a list: kinds `email_domain`, `email`,
  `phone`, `address`, `max_last_names`).
- *Stable ids:* a person or household keeps the id most of its records had
  last build (bigger groups choose first); merges and splits are written to
  `customers.person_id_changes` (the build account can't write
  `customers_admin`), so notes and tags can follow in PR 8.

**PR 6 · Customers API and match preview** (built). The `customers-api`
Cloud Run service (the `services/customers` image, entry point
`dist/server.js`, as the `customers-api` account), the `/customers-api/**`
route on data.calleva.org (a Firebase Hosting rewrite), the access list
(`config/customerAccess`) and a Customers tab (now the CRM mode, PR 6b) with the admin-only
**Match preview** and **Access** pages. Decisions made while building:
- *Access:* sign-in is checked as on the dashboard (Google, allowed
  domains), then the account must be on `config/customerAccess`
  (`viewers`, `sensitive`, `admins`; the highest list an email is on
  counts). An empty list means nobody. `GET /customers-api/me` answers any
  signed-in staff account with its level (none when on no list), so the tab
  shows only for people on the list; every other route checks the level
  itself. Admins edit the list on the Access page: only allowed-domain
  emails, at least one admin, and an admin can't remove themselves. Changes
  reach every instance within 30 seconds. For now viewers and sensitive
  people see a note that lookup isn't built yet (PR 7).
- *Admins see* full names, emails and phones in the preview (decided). The
  pages have no CSV export or copy buttons.
- *Endpoints (admin only):* `/preview/summary` (the latest `match_stats`
  and build time), `/preview/list?view=largest_people|largest_households|overlap|kept_apart|guarded|id_changes&page=N`
  (50 a page; kept apart can be filtered by reason and is a stable shuffle,
  so a page mixes rules), `/preview/person/:id` and
  `/preview/household/:id` (source records side by side, links made and
  refused, id changes), `GET`/`PUT /access`.
- *Access log:* `customers_admin.access_log` (`opened_at`, who, view or `person` /
  `household` / `summary` / `access_list` / `access_update`, the id opened,
  rows returned; never contact details), daily partitions that expire after
  366 days. The row is written before the data is sent; if it can't be
  written, nothing is sent. The API also creates the empty
  `customers_admin.removals` (`hash`, `kind`, `removal_id`, `removed_by`,
  `removed_at`) that ingestion and the build already read.
- *Matching fix:* kept-apart links carry their real reason
  (`different_first_names`, `different_last_names`, `missing_name`,
  `too_many_last_names`), counted in `match_stats` as `blocked_reasons`.
  The build also writes the identifiers it left out as shared to
  `customers.match_guards` (kind, value, last names, records) for the
  "Left out of matching" list. `BUILD_VERSION` 2, so the next build reruns.
- *Deploy:* each deploy runs a matching build right after its self-check
  (skipped when nothing changed), then the API's self-check as the
  `customers-api` account (the `customers-api-check` job): every preview
  query against the real tables, the admin tables, the ingest's removals
  query (`hash` is a reserved word in BigQuery, so it's quoted), an access-log row
  written and read on `customers_admin._selfcheck_access_log` (then
  dropped), and the access list readable; then an unsigned request to
  `/customers-api/me` through the website must get 401. Line:
  "customer database: API queries run, unsigned requests refused".
- ⏸ *You:* add yourself as the first admin (SETUP.md → Customer database),
  then review the preview. If it shows the need, Session 4 adds
  always/never merge rules first. Then "turn it on".

### Session 4 — lookup (Phase 2)

**PR 6b · Dashboard and CRM modes** (built). The CRM moves to `/crm` with
its own top bar (Match preview, Access; later Search); the dashboard stays
at `/` and gets a **CRM** button at the top right, the CRM a **Dashboard**
button. After signing in, people on the customer access list are asked
which to open (`/start`); others go straight to the dashboard. `/customers`
links redirect to `/crm`, `/dashboard` to `/`.

**PR 7 · Search and person / household pages** (built). For everyone on
the access list (viewers and up); Search is the CRM's first page, and admins
keep Match preview and Access. Decisions made while building:
- *Activity from the marts* (`match/activity.ts`, one way; the marts gain
  nothing). The build writes `customers.person_activity` and
  `customers.household_activity` per season and business line: enrolled
  camp sessions (status EN) through `camper_hash` in
  `marts.fct_campminder_enrollments`, and FareHarbor bookings (not
  cancelled) and their guests through `booking_uuid` in
  `marts.fct_fareharbor_bookings`. A household is the sum over its members
  (a camper with two homes counts in both), with the campers who had
  sessions and the household's first and latest season. Rewritten on every
  hourly run, even when matching is skipped, because the marts change every
  15 minutes.
- *The keyed hash matches the marts' hash.* Checked before building: the
  customer service's `keyedHash` and the connectors' `pseudonymize` are the
  same function (HMAC-SHA256 of the trimmed, lowercased value) with the same
  secret (`pseudonymization-key`), and both hash the trimmed Campminder
  PersonID (a camper's record is `person:<PersonID>`). A test compares the
  two functions; each deploy's build self-check fails if no camper of the
  latest build has a session in the marts. The marts' `family_hash` is made
  from Primary Childhood ID, not Household ID, so households are linked
  through their campers, never through `family_hash`.
- *Seasons:* camp sessions by their Campminder season; FareHarbor bookings
  by the calendar year of the visit (the build account can't read Settings
  → Seasons in Firestore). That is every FareHarbor line's season, except a
  Haunted Forest visit after its season's end date, which counts in the
  calendar year.
- *Search* (`POST /customers-api/search`, body `{ "q": "…" }`): one box,
  read as an email (has @), a phone (10 digits, or + and a country code), a
  ZIP (5 digits or ZIP+4), a street address (starts with a house number; a
  unit after it or after a comma narrows to that door) or a name ("Jane
  Smith", "Smith, Jane", or one word for first or last name). Normalized as
  matching normalizes (email match keys, E.164 phones, USPS street forms,
  name keys with nicknames and initials; a last name or a first name of 3+
  letters also matches names that start with it). The build writes these
  keys per person to `customers.search_keys` (kind, value); a search is an
  equality or word-prefix lookup there, with fixed SQL per kind and typed
  parameters. Up to 50 people, with their households and the total found.
  **POST, not GET** (changed from the plan, agreed): the search text is never
  in a URL, so it isn't in Cloud Run's or Firebase Hosting's request logs, or
  in the browser's address bar and history. The page keeps the last search in
  memory only, so Back from a person returns to the results.
- *Pages* (`GET /customers-api/person/:id`, `/household/:id`): contacts
  (emails, phones, address, the sources' email consent), kind, where the
  person was found, households and role, and activity by season. Household:
  address, members by role (parents first), activity and first / latest
  season. **Campers** (decided): first and last name and birth year only, on
  the household page and their own page (no address or contact fields).
  Viewers can search by street address (decided). Admins get a "Match
  details" link to the preview's person and household pages, which moved to
  `/crm/preview/person/:id` and `/crm/preview/household/:id`.
- *Access log:* every search (`search`, its kind in `target_id`, people
  listed in `row_count`; never the text) and every page opened
  (`person_page`, `household_page`, with the id). A search that can't be read
  is refused (400) and not logged.
- *Self-check:* the build's, as `customers-build`: the two marts reads, the
  hash check above, and activity for the latest real build written to
  `_selfcheck_` scratch tables whose totals (sessions, bookings, guests) must
  equal the marts' own counts for the same records, counted in SQL from a
  scratch table of their keys. The API's, as `customers-api`: each kind of
  search on the real tables, the largest person found again by their own
  email and name, and the person and household pages (campers carry no
  contact fields). `BUILD_VERSION` 3, so the next build reruns and writes
  `search_keys`.
- *Fix after the first deploy:* the build's reader added each source table's
  rows with `push(...rows)`, which overflows the stack past about 100k rows
  (FareHarbor has more), so every build stopped with "Maximum call stack size
  exceeded". It now adds them one at a time; a test reads 300k rows and runs
  the build on 250k records.

**PR 8 · Notes, financial aid, removal** (built). Tags moved to their own
PR (below). Decisions made while building:
- *Sensitive level:* kept in the code (`requireLevel("sensitive")`), but for
  now only admins have it; leave Access → Sensitive empty.
- *Notes* (`customers_admin.notes`: note id, target kind and id, the person's
  source ids when written, text, author, created and edited times). A person
  note follows its person through those source ids when the build renumbers
  people. A household note follows the source records whose households are
  exactly that household, so it doesn't jump to a camper's other home.
  Editing moves the old text to `customers_admin.note_versions` (partitioned
  by `replaced_at`, 30-day expiry). Delete is a hard delete; BigQuery's 7-day
  time travel is the only undo. Max 2,000 characters; the box says what not
  to write. Note text never goes into logs, even in error messages.
  Endpoints: `GET`/`POST /customers-api/notes/:kind/:id`, `PUT`/`DELETE
  /customers-api/notes/:noteId` (sensitive). Access log: `notes_open` (target
  id, count), `note_add`, `note_edit`, `note_delete` (note id only). The API
  self-check counts notes that look like a card number or SSN (count only).
- *Financial aid:* Settings → Financial aid (admins; `GET`/`PUT
  /customers-api/settings/aid`) lists every credit category and line item in
  `marts.fct_campminder_transactions` (not reversed, not a reversal) with line
  counts and totals; ticked ones are saved in `customers_admin.aid_rules`. A
  line counts if its category **or** its line item is ticked (once). The
  hourly build writes `customers.aid_candidates` and `customers.household_aid`
  (household, season, aid, amount, lines), linked through the camper's
  `person_hash`, to every household of the camper. Lines whose camper isn't in
  the latest build are counted (`unlinkedLines` in the build log), not shown.
  In the Financial report `family_hash` is the hash of Household ID (not
  Primary Childhood ID as in the enrollments), which could serve as a fallback
  link later; not used now. The household page shows aid to sensitive users
  only (`GET /customers-api/household/:id/aid`, logged as `aid_view`). Aid is
  never a filter or export (`NEVER_FILTER_OR_EXPORT` in `@dash/shared`; a
  test keeps it so). The build self-check writes aid to `_selfcheck_` tables
  and its totals must equal a direct count from the marts; with no rules
  saved yet, every credit category stands in.
- *Remove* (admins; `POST /customers-api/person/:id/remove`, body `{ reason }`
  from a fixed list: requested, duplicate or test record, other). Writes a
  person row (`person_id`, hidden from search and pages at once) and keyed
  hashes of every source id; an email or phone is hashed only if **no other
  person** in the latest build has it (decided: shared ids are skipped, and
  the dialog says how many). Deletes the person's notes. Ingestion drops
  matching records and the build leaves them out (`BUILD_VERSION` 4; the
  removals are part of the build's fingerprint, so a removal reruns it). The
  page then shows a checklist of the sources where the person still is.
  Access log: `remove` (removal id, identifiers in `row_count`).
- *Undo:* Access → Removals (admins; `GET /customers-api/removals`, `POST
  /customers-api/removals/:id/undo`) lists when, by whom, reason and sources.
  Undo deletes the removal's rows and records the time in
  `customers_admin.removal_undos`; the next ingest re-reads the Campminder
  sheet and forces a full FareHarbor read, so the person returns at the next
  ingest and build. Access log: `removals_list`, `remove_undo` (removal id).
- *Grants:* none new; `infra/setup.sh`'s dataset-level grants already cover
  every table (the API creates the new `customers_admin` tables and columns
  on start).
- *Self-checks:* ingest adds "removal undos readable"; the build adds aid
  write-and-totals and removals readable; the API adds the note, removal and
  aid queries, and round trips (add, edit, delete note; remove and undo; save
  aid rules) in `_selfcheck_` scratch tables.

- *Fix after the first deploy* (shipped with PR 7b): two queries BigQuery
  refuses, which the in-memory tests can't catch. The build self-check's
  direct aid count matched rules with `EXISTS (… OR …)` (BigQuery refuses it
  as a join; now two equality joins), and the removals list ordered by
  `MIN(removed_at)`, which BigQuery reads as the output column (now ordered
  by a differently named one). The build self-check failed, so no build ran
  and the API's check also failed for want of the aid tables. An empty
  credit category now counts as none in SQL too, as the reader treats it.

**PR 8b · Tags.** Admin-managed tag list (section 3.3) on people and
households; its own plan first.

**PR 7b · Full person and household detail** (built). Privacy design 3.3
and 3.4 changed on 2026-12-18, approved by the user (above). Decisions made
while building:
- *Copied tables* (the build, every run, for the people of the latest build
  only, so removed people are never copied; `BUILD_VERSION` 5):
  `customers.camper_sessions` (every Campminder session of a matched camper,
  any status, with school as entered, grades, gender, years as a camper),
  `person_bookings` (FareHarbor bookings of a matched contact record,
  cancelled ones too, with guests by type and the amount),
  `money_lines` (Campminder debits and credits keyed by the camper's
  `person_hash`, not reversed and not a reversal; never payments or
  refunds), `household_facts` (rounded location, distance, occupations,
  how they heard) and `school_spellings` (the dashboard's Settings →
  Schools list: each spelling and its enrolled campers).
- *Guest types:* `marts.fct_fareharbor_bookings` gains `customer_breakdown`
  ("2 Adult, 1 Child", counts only); no grant changes.
- *Household facts* come from the household's campers' latest season, and
  only for households with a primary-family (F1) parent or no Campminder
  parent at all: Campminder's home, occupations and answer are the primary
  family's, so an alternate-family (F2) home doesn't get them. Distance is
  straight-line miles to Poolesville's centre (39.1459, −77.4169), worked
  out before rounding; stored location is rounded to 3 decimals.
- *Schools* are named at read time as on Settings → Schools: customers-api
  reads Firestore `config/schools` and the official directory the dashboard
  ships (copied into this image as `data/official-schools.json`), and
  resolves the spellings in `school_spellings`, so a renamed or merged
  school shows at once. Seasons' Campminder start dates (`config/seasons`)
  give the camp week grid its weeks.
- *Pages:* one frame for both: header, key-facts strip, timeline (one
  column per season), then tabs: Camp (week grid per season from
  `campminderCalendar`, sticky camper column, colour by program, not
  enrolled sessions greyed with their status, long programs listed below),
  Bookings (guest types, cancelled greyed, amounts for admins only), Money
  (admins; per season with line items; on a household also the financial
  aid of PR 8, which a sensitive non-admin sees there as "Financial aid"),
  Notes (sensitive level) and Sources (admins: source records and links,
  replacing the Match details link; Remove moved here). Empty tabs are
  hidden. The household page adds members and a small map.
- *API:* `GET /person/:id` and `/household/:id` gain `detail` (and `facts`);
  booking amounts are removed for everyone but admins before sending.
  `GET /person/:id/money` and `/household/:id/money` are admins only and
  logged as `money_view` (lines in `row_count`). A test checks viewers and
  the sensitive level never receive amounts, charges or credits.
- *Self-check:* the build writes the copied tables to `_selfcheck_` scratch
  tables for the latest real build, and their row counts (and money total)
  must equal the marts' own for the same people, counted in SQL. The API's
  adds the detail, money, school-naming and season-start reads.

**PR 7c · Faster pages, business lines, live search** (built, after the
user tried PR 7b: search, pages and tabs each took seconds; the timeline was
crowded; they asked for the dashboard's business lines instead of one
Bookings tab, FareHarbor money and search that narrows as you type).
Decisions made while building:
- *Access log streamed:* rows go in by BigQuery streaming (`insertAll`, tens
  of milliseconds) instead of a DML INSERT (a second or two, on every search,
  page and tab). Still written, and awaited, before anything is sent. A
  table created moments ago can't take streamed rows yet, so a refused stream
  falls back to the DML INSERT. Nothing updates or deletes access-log rows,
  so rows in the streaming buffer are never a problem.
- *Quick queries:* customers-api's BigQuery clients use
  `JOB_CREATION_OPTIONAL`, so short queries are answered by `jobs.query`
  without creating a job. Such queries still bill as before, but don't
  appear in `INFORMATION_SCHEMA.JOBS`.
- *One round per page:* each page's queries (person or household, members,
  activity, detail, facts) and the school names and season starts run
  together instead of in two or three rounds. Money checks the person or
  household exists in the same round as its lines.
- *School spellings* are kept in memory for 10 minutes (the build is
  hourly), instead of queried on every page.
- *Kept in the browser 5 minutes:* pages, tabs and searches are reused for
  5 minutes and then dropped from memory (was 1 minute), and not fetched
  again when the window regains focus. Each fetch is a query and a log row.
- *Warm instance:* not added (the user's call: maybe later).
  `--min-instances=1` in `infra/deploy.sh` would keep one warm, about
  $10–15 a month.
- *Business lines:* the timeline is a business line × season table (newest
  season first, an "All seasons" column, line names kept in view while it
  scrolls): enrolled sessions (and campers, on a household) and bookings
  that weren't cancelled, with guests. The Camp and Bookings tabs became one
  tab per business line the person or household has anything in, in the
  dashboard's order (Camp, River School, Events, Haunted Forest, CHAPs…):
  Campminder sessions of that line (week grid or list) and its FareHarbor
  bookings by season.
- *FareHarbor money:* Money lists, under each season, the Campminder lines
  and then the FareHarbor bookings that have an amount, grouped by business
  line with a total per line (cancelled ones marked). The money reply
  gains `bookingGroups`; `money_view`'s `row_count` counts booking lines too.
- *Live search:* the list follows the box 300 ms after the last key, from 2
  characters; Enter or Search goes at once. A newer search's list is never
  replaced by an older one's (results are keyed by their text; the last
  list stays, dimmed, while the next loads). Each pause is one search in the
  access log (kind and count, never the text). Names narrow from the first
  letters of a last name or 3 of a first name. *Email prefixes:* text with an
  @, or one word with a dot or underscore inside ("jane.sm", initials like
  "J.R." stay names), matches emails that start with it, compared without
  dots (Gmail keys have none) and stopping at a +tag; at least 3 letters or
  digits. A whole-looking address also matches as a prefix, so the list
  doesn't empty at "…@gmail.co". Phone numbers, ZIPs and addresses search
  once complete; until then the page says "Keep typing…" (no query, no log
  row). A ZIP is read only when typed as one, so "301-55" is the start of a
  phone number.
- *Self-check:* two email-prefix probe searches, and `access_log_stream`:
  one row streamed into the real access log (action `selfcheck_stream`, a
  made-up email, no person; the log's pages never list it) and read back;
  it fails if the stream fell back to DML.

**PR 7d · Access log page, multi-word last names** (built, after the user
tried PR 7c). Decisions made while building:
- *Access → Access log* (admins): the latest 500 rows, newest first, with
  who, when, what (in plain words), what was opened (a link to the person or
  household, or a search's kind) and how many rows; filtered by person or by
  action. Self-check rows are left out. Opening it is logged as
  `access_log_view`. The design always said admins can see the log; until
  now nothing showed it.
- *Sorting ignores case:* BigQuery sorts capitals before lowercase, so
  "de la Cruz" came after every capitalised name. Search results, household
  members and household lists now sort by `LOWER(...)`, so it files under D.
- *Last names of several words:* "de la" was read as first name "de" and
  last name "la", so it found no one. A search of two or more words now also
  matches when all the words are the start of a whole last name ("de la",
  "de la cruz"), alongside first + last ("Maria Cruz", "Maria de la Cruz").
  Typed as "de la Cruz, Maria", the first name isn't read as part of the last.
- *Self-check:* `access_log_list` runs the page's query on the real log (read
  only); the name probes run the new last-name query.

**PR 7e · The CRM in memory** (built, after measuring PR 7d: a page waited
2–3 s and a search about 2 s, because each BigQuery query costs about half a
second however small, and the first request after a quiet spell started an
instance cold). Decisions made while building:
- *A copy of the tables in customers-api's memory:* people, households,
  members, search keys, which records belong to whom, activity, financial
  aid, camp sessions, bookings, money lines, household facts and school
  spellings (about 1.4 million rows, 160 MB in BigQuery). It's read with
  `tabledata.list` (no query, so nothing billed), 10,000 rows a call, 12 calls
  at a time. Search uses sorted key lists (exact and prefix lookups by binary
  search) that give the same people as the SQL; the person, household and
  money pages are built from maps by id. See 3.1 for what this means for
  privacy (no new storage location).
- *Always the whole build, never a mix:* the copy is labelled with the
  tables' last change (`customers.__TABLES__`); after loading, the label is
  read again, and if a build finished meanwhile the new copy is discarded and
  the old one kept until the next try. Until a copy is ready (just after a
  start), every request is answered from BigQuery as before.
- *Kept warm in working hours:* Cloud Scheduler's `customers-warm` job calls
  `POST /customers-api/internal/warm` every 10 minutes, Monday to Friday 8:00
  to 19:50 Eastern (`CUSTOMERS_WARM_HOURS` and `_DAYS` in `infra/config.sh`).
  Each call checks the label (one metadata query) and reloads only after a
  build. Only a Google-signed ID token for the scheduler's service account,
  made for customers-api's own address, is accepted; anything else gets 401
  and runs nothing, and the deploy checks that an unsigned call is refused
  (directly and through the website). Outside those hours the instance stops
  after a quiet spell; the next request starts it, is answered from BigQuery,
  and starts the load. A request more than 10 minutes after the last check
  also starts one in the background.
- *One instance, 2 GiB:* `--max-instances=1` so a write updates the only copy;
  `--memory=2Gi`. A reload keeps the old copy serving unless the heap is past
  700 MB, when it's dropped first (BigQuery answers during the load).
  (Changed in PR 7f: 4 GiB, and the old copy is always kept.)
  Request-based billing is kept: the scheduler's calls keep the instance
  alive without paying for idle time. Expected cost: about $0–2 a month.
- *Writes:* notes, aid rules and removals go to BigQuery first, then memory
  is updated (notes and rules are read again; removals are re-read and hidden
  at once). Match preview pages and the access-log page stay on BigQuery
  (admins only, rarely opened). Access-log rows are still written before any
  data is sent.
- *Self-check:* `memory_copy` loads the copy from the real tables as the
  service does, logs how long it took, the heap it used and the rows per
  table, then compares memory with BigQuery for real searches of each kind
  (picked from the keys, never logged), the largest person and household
  (pages, money, aid, removal info, note records), aid candidates and school
  spellings. A difference fails the deploy, logging which part differed as
  booleans only. The tests write the demo build exactly as the build loads
  it, read it back as `tabledata.list` returns it, and require identical
  answers.
- *First deploy (PR 7e fix):* the copy loaded in 36 s using about 590 MB of
  heap, and memory answered the self-check's searches in 6 ms against
  7.8 s for BigQuery. Everything matched except the build time shown on
  Settings → Financial aid: `tabledata.list` returns it with fractions of a
  second, the BigQuery store in whole seconds. The copy now rounds it the
  same way, and the tests write the build time with fractions.

**PR 7f · Keeping the copy fast all day** (built, after the first day
live). The service log showed loads of 44–52 s when a request was waiting
on them, but 4–9 minutes after a fresh start, and a fresh start in the
middle of working hours after a reload had reached 1.36 GB of the 1.7 GB
heap (most likely out of memory). Meanwhile everything ran at BigQuery speed,
which is what users noticed. Decisions:
- *4 GiB, and the old copy is never dropped:* it keeps answering while the
  hourly reload builds the new one (the 700 MB rule from PR 7e is gone).
  Heap limit 3.4 GB. Still billed only while handling requests: cents more
  a month.
- *Reloads come from the warm-up call:* Cloud Run nearly stops the processor
  between requests, so a load started in the background by a page view
  crawled. The scheduler's call waits for its load, so it has the processor.
  A request starts a load only when there's no copy (after a fresh start;
  retried after a minute) or the copy hasn't been checked for an hour
  (outside the scheduler's hours).
- *The real size:* after a load, a full garbage collection runs before the
  heap is measured, so `crm copy … heapMb` and the self-check report what
  the copy really keeps, not the rows it was read from.
- Still slow: the first minutes after a fresh start outside working hours
  (BigQuery speed while the copy loads). Keeping one instance always on
  would remove that; see SETUP.md.

**PR 9 · Always/never merge rules** (only if the preview showed the need).

### Session 5 — HubSpot (Phase 3)

**PR 10 · HubSpot contacts and waivers**, in two pull requests (agreed):
10a reads HubSpot into `raw_contacts` with Settings → HubSpot, and nothing
joins matching; 10b adds HubSpot's own preview, then joins it.

**PR 10a · HubSpot ingestion and Settings** (built). Decisions made while
planning and building (answers of 2026-12-18):
- *Every contact, every hour.* All HubSpot contacts are read (not only
  waivers or deal contacts), in the hourly `customers-ingest` job after
  Campminder: the contact list, then their links to other contacts,
  companies and programs (batch reads), then the companies' and programs'
  names. The whole read replaces `raw_contacts.hubspot` and its companion
  tables at once (load jobs), so a changed "Marketing OK?", a new link or a
  deleted contact shows within the hour; nothing is written unless the read
  finished. HubSpot gets 6 minutes; FareHarbor then gets 20 minutes less
  HubSpot's time (at least 5), so a run ends no later than before.
- *Its own key*, `hubspot-customers-key`, readable by `customers-ingest`
  only; customers-api never holds it (option a). Settings gets HubSpot's
  lists through the tables: each run writes them to
  `raw_contacts.hubspot_catalog` (property names, labels and choices,
  association labels, and the run's counts; never a contact's details), and
  every build copies that to `customers.hubspot_catalog` for the API.
- *Allow-list:* HubSpot is asked only for first and last name, email, phone,
  mobile phone, street, city, state, ZIP, date added (`createdate`, a
  waiver's date signed), and the properties chosen on Settings (contact
  type, Marketing OK?, birth date, job title); deals for name, pipeline and
  the program date (`start_datetime` unless changed); companies for name.
  Job title is kept for school program contacts only. Birth dates are kept
  as a birth year until the birth-date PR.
- *Kinds:* a contact that is someone's parent (by the labels) is a guardian;
  a child, or a contact type chosen for waiver participants, a participant;
  a contact type chosen for school staff (or, if switched on, any contact
  linked to a company) a school program contact (`org_contact`); everyone
  else a customer. Most contact types are blank, hence the company switch,
  off by default because waiver children may be linked to their school.
- *Labels:* contact-to-contact labels are chosen as the Child side, the
  Parent/Guardian side, or "leave out" (emergency contacts: such a contact
  isn't stored unless they're in a program or a parent). Whether a label
  read on A's link to B describes A (HubSpot's usual) or B is a setting,
  to be checked in 10b's preview. Links are stored derived, as `parent_of` /
  `child_of`, `company`, `program` / `signer_only` (the program labels chosen
  as Waiver Signer Only); links by other labels aren't stored.
- *Marketing OK?* becomes the record's email consent: the values chosen as
  No mean never emailed (section 5 already never adds an address a source
  marks unsubscribed); blank or anything else is unknown (decided).
- *Tables:* `raw_contacts.hubspot` (the contact columns plus `added_at` and
  `job_title`, added to every source's table as empty columns),
  `hubspot_links`, `hubspot_companies`, `hubspot_programs`,
  `hubspot_catalog`; `customers.hubspot_catalog`;
  `customers_admin.hubspot_settings` (one row per save, as JSON, with who and
  when; the ingest reads the latest).
- *Kept out of matching:* the build no longer reads `raw_contacts.hubspot`
  until 10b turns it on.
- *Settings → HubSpot* (admins; `GET`/`PUT /customers-api/settings/hubspot`,
  logged as `hubspot_settings` and `hubspot_settings_update`): the contact
  type values with their counts (fixed-choice properties only, never free
  text), the labels, the program date, Marketing OK? and its answers, birth
  date and job title, and the last read's counts.
- *Self-check:* ingest, a whole-table replace with the new columns (and an
  empty one), each companion table loaded and counted on `_selfcheck_`
  tables, the settings readable, and HubSpot's lists read with the key
  (counts logged; "not connected" before the key exists, which passes). The
  build: the catalog copied to a scratch table with every row. The API: the
  catalog read, and a settings save and read back on a scratch table.
- *You:* the key with the scopes above, stored with the `gcloud` command in
  SETUP.md, then `bash infra/setup.sh`; then choose the settings.

**PR 10b · HubSpot preview, then joining** (built). Decisions made while
planning and building (answers of 2026-12-18):
- *Parent/child links join households* (rule `household_parent`), whatever
  the two last names, never past the 3-last-name limit, and before the
  address, phone and email rules. A contact labelled parent of **more than
  10** children (decided) is guarded: none of their links is used, and the
  preview lists them.
- *Waiver children who are campers* (decided): a HubSpot child or waiver
  participant is one person with a Campminder camper (rule `child_camper`)
  when the camper is in the Campminder household of the child's labelled
  parent (or of someone sharing the child's email), the first names are
  compatible (nicknames count: Sammy and Samuel), the last names match, and
  the birth years are equal or one is missing; only when exactly one camper
  fits. Merging other people by hand stays PR 9's (on hold).
- *Preview, then switch:* every build makes the live build without HubSpot
  and, when there are HubSpot contacts, a second one with them; the live
  build is the second once an admin turns HubSpot on. Comparing the two
  gives **Match preview → HubSpot** (`customers.hubspot_preview`, counts,
  and `hubspot_preview_items`, at most 500 per list, names as in the rest of
  the preview): HubSpot contacts by kind; people joining someone here (by
  rule), new, or making two people here one; households gaining people,
  new, or made one; family links used, already together, guarded, refused,
  for a contact not stored, or looking backwards (the "parent" is a
  Campminder camper, the "child" a Campminder parent, or born later: the
  check of 10a's label-direction setting); ids here that would change.
  The switch is `customers_admin.hubspot_join` (one row per change, who and
  when; `GET /preview/hubspot`, `PUT /preview/hubspot/switch`, admins,
  logged as `hubspot_preview` and `hubspot_switch`), read by the build,
  whose fingerprint includes it and HubSpot's family links. Turning it off
  takes HubSpot out at the next build. The build job has 4 GiB for the two
  builds (it logs its heap).
- *Person pages:* a HubSpot tab with programs (taken part, or "signed the
  waiver for" by the Waiver Signer Only label), newest first, schools
  (companies) and the waiver date (a waiver participant's date added to
  HubSpot), and job title for school program contacts among the key facts.
  `customers.person_hubspot`, rewritten every build like activity (empty
  while HubSpot is off), is in the memory copy; viewers see it (decided).
  Marketing OK? No already shows as "Unsubscribed" on the page.
- *Self-check:* build, HubSpot's family links and switch read, the preview
  of made-up families and the real person rows written to scratch tables
  and counted; API, every preview list and the switch read on the real
  tables, the switch written and read back on scratch, and the memory copy
  compared with BigQuery for a person with a HubSpot section. `BUILD_VERSION`
  6, so the first build after the deploy rebuilds.
- *You:* check Match preview → HubSpot, then Turn HubSpot on.

### Session 6 — Shopify and Square (Phase 3)

**PR 11 · Shopify customers.** *You:* the second Dev Dashboard app, its
protected-customer-data declaration, and its secrets.

**PR 12 · Square customers.** *You:* the new Square application and its
token.

### Session 7 — filters, statuses, audiences (Phase 4)

**PR 13 · Field catalog and filter builder** (AND / OR / NOT, relative
seasons) with live counts.

**PR 14 · Statuses** as ordered rules on Settings, with the prototype's
nine as editable starters.

**PR 15 · Saved audiences**, private or shared.

### Session 8 — email tool and campaigns (Phase 5)

**PR 16 · Email-tool interface and Emma (read only).** Members and status,
mailings, per-person sends, opens, clicks, bounces and unsubscribes; email
status on people pages and as filters.
- *You:* the three Emma secrets.

**PR 17 · Campaigns.** Mailings from Emma plus campaigns entered by hand
for other channels; audience frozen on the send date; registrations and
orders matched back.

### Session 9 — email sync (Phase 5)

**PR 18 · Sync dry run.** Per audience: would add / update / skip, with
reasons; the never-re-add checks.
- ⏸ *You:* check a dry run.

**PR 19 · Live sync** to Emma groups with the per-run ceiling and the
after-run check that alerts admins.

### Later (each needs its own OK)

Suggested next actions (rules).

