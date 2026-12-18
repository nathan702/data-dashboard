import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { MemoryAccessList } from "./api/access.js";
import { createCustomersApi } from "./api/app.js";
import { BigQueryAdminStore, BigQueryCustomersStore } from "./api/bigqueryStore.js";
import { CachedAdminStore } from "./api/cachedAdmin.js";
import { FirestoreAccessList } from "./api/firestoreAccess.js";
import { FirestorePageSettings, loadOfficialSchools, MemoryPageSettings } from "./api/pageSettings.js";
import { BigQuerySnapshotSource, LiveCrmStore } from "./api/snapshot.js";
import { MemoryAdminStore, MemoryCrmStore, MemoryPreviewStore } from "./api/store.js";
import { googleWarmVerifier } from "./api/warm.js";
import { DEMO_CONTACTS, DEMO_HUBSPOT, DEMO_HUBSPOT_CATALOG } from "./demo.js";
import { hubspotPersonItems, previewHubspot } from "./match/hubspot.js";
import { makeLogger } from "./log.js";
import { PSEUDONYMIZATION_SECRET } from "./job.js";
import { buildActivity } from "./match/activity.js";
import { buildAid } from "./match/aid.js";
import { buildMatches } from "./match/build.js";
import { buildDetails } from "./match/details.js";
import { demoMarts } from "./match/store.js";
import { SecretManagerStore } from "./secrets.js";

/**
 * The customers-api Cloud Run service (same image as the jobs), as the
 * customers-api account. Locally: DEMO_DATA=1 AUTH_DISABLED=1 serves the
 * made-up demo people with no sign-in, on port 8081.
 */
const env = process.env;
const log = makeLogger();
const authDisabled = env.AUTH_DISABLED === "1";
if (authDisabled && env.K_SERVICE) throw new Error("AUTH_DISABLED is not allowed on Cloud Run");
const allowedDomains = (env.ALLOWED_DOMAINS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
if (!authDisabled && allowedDomains.length === 0) throw new Error("ALLOWED_DOMAINS must be set");
const demo = env.DEMO_DATA === "1";
const projectId = env.GCP_PROJECT_ID;
if (!demo && !projectId) throw new Error("GCP_PROJECT_ID is not set");
const location = env.BQ_LOCATION ?? "US";

const firebase = authDisabled && demo ? null : initializeApp(projectId ? { projectId } : undefined);
// The demo has HubSpot on (PR 10b): its made-up families are in, and the preview compares with a build without them.
const demoBuild = demo ? buildMatches([...DEMO_CONTACTS, ...DEMO_HUBSPOT.records], new Map(), undefined, DEMO_HUBSPOT.familyLinks) : null;
const demoHubspotPreview = demoBuild ? previewHubspot(buildMatches(DEMO_CONTACTS.filter((r) => r.source !== "hubspot"), new Map()), demoBuild) : null;
demoHubspotPreview?.stats.push({ metric: "state", dimension: "on", value: 1 });
const demoKey = "demo-key-for-made-up-people-only-0000";
const demoPrevious = demoBuild ? new Map(demoBuild.sourceRecords.map((r) => [`${r.source}:${r.sourceId}`, { personId: r.personId, householdIds: r.householdIds }])) : null;
const marts = demoMarts(demoKey);
const demoActivity = demoPrevious ? buildActivity(demoPrevious, marts.camp, marts.bookings, demoKey) : null;
const demoRules = [{ kind: "category" as const, value: "Financial Aid" }];
const demoAid = demoPrevious ? buildAid(demoPrevious, marts.aidCredits, demoRules, demoKey) : null;
const demoDetails = demoPrevious ? buildDetails(demoPrevious, marts.details, demoKey) : null;
const demoHubspotFacts = [...DEMO_CONTACTS, ...DEMO_HUBSPOT.records].filter((r) => r.source === "hubspot").map((r) => ({ contactId: r.sourceId, kind: r.kind, addedAt: r.addedAt ?? null, jobTitle: r.jobTitle ?? null }));
const demoHubspotItems = demoPrevious ? hubspotPersonItems(demoPrevious, { facts: demoHubspotFacts, links: DEMO_HUBSPOT.links, companies: DEMO_HUBSPOT.companies, programs: DEMO_HUBSPOT.programs }) : null;
const bq = demo ? null : new BigQueryCustomersStore(projectId!, location);
const memoryAdmin = demo ? new MemoryAdminStore() : null;
if (memoryAdmin) memoryAdmin.aidRules = demoRules;
if (memoryAdmin) memoryAdmin.hubspotSwitch = { on: true, setBy: "demo@example.com", setAt: "2026-12-18T12:00:00Z" };
// PR 7e: notes and financial-aid rules kept in memory (writes go to BigQuery first).
const cachedAdmin = demo ? null : new CachedAdminStore(new BigQueryAdminStore(projectId!, location));
const admin = memoryAdmin ?? cachedAdmin!;
// Removals gained columns in PR 8; the tables are checked once at start (and again before any write).
if (!demo) void admin.ensureTables().catch((err) => log.error("admin tables", err));
// PR 7e: the CRM tables in memory, loaded at start and by the scheduler's warm-up call; BigQuery until then.
const live = bq ? new LiveCrmStore(bq, new BigQuerySnapshotSource(bq.bq, location), admin, log) : null;
const warmAudience = env.WARM_AUDIENCE ?? "";
const warmCaller = env.WARM_CALLER ?? "";
const warmUp = async () => {
  const [out] = await Promise.all([live!.warm(), cachedAdmin!.refresh().catch((err) => log.error("admin cache", err))]);
  return out;
};
if (live) void warmUp();
const secrets = projectId ? new SecretManagerStore(projectId) : null;
const demoPreview = demoBuild ? Object.assign(new MemoryPreviewStore(demoBuild), { hubspotCatalogRows: DEMO_HUBSPOT_CATALOG, hubspotPreviewData: demoHubspotPreview }) : null;
const app = createCustomersApi({
  auth: firebase && !authDisabled ? { allowedDomains, verifyIdToken: (t) => getAuth(firebase).verifyIdToken(t, true) } : null,
  allowedDomains: allowedDomains.length ? allowedDomains : ["localhost"],
  access: firebase ? new FirestoreAccessList(getFirestore(firebase)) : new MemoryAccessList({ viewers: [], sensitive: [], admins: ["dev@localhost"] }),
  preview: demoPreview ?? bq!,
  crm: demoBuild ? new MemoryCrmStore(demoBuild, demoActivity, demoAid, memoryAdmin!.removedIds, undefined, demoDetails, demoHubspotItems) : live!,
  admin,
  log,
  hashKey: async () => (demo ? demoKey : secrets?.get(PSEUDONYMIZATION_SECRET)),
  pageSettings: firebase && !demo ? new FirestorePageSettings(getFirestore(firebase)) : new MemoryPageSettings(),
  officialSchools: demo ? [] : loadOfficialSchools(),
  warm: live && warmAudience && warmCaller ? { verify: googleWarmVerifier(warmAudience, warmCaller), run: warmUp } : undefined,
});

const port = Number(env.PORT ?? 8081);
app.listen(port, () => log.info("customers api listening", { port, demo }));
