import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { MemoryAccessList } from "./api/access.js";
import { createCustomersApi } from "./api/app.js";
import { BigQueryAdminStore, BigQueryCustomersStore } from "./api/bigqueryStore.js";
import { FirestoreAccessList } from "./api/firestoreAccess.js";
import { MemoryAdminStore, MemoryCrmStore, MemoryPreviewStore } from "./api/store.js";
import { DEMO_CONTACTS } from "./demo.js";
import { makeLogger } from "./log.js";
import { buildActivity } from "./match/activity.js";
import { buildMatches } from "./match/build.js";
import { demoMarts } from "./match/store.js";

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
const demoBuild = demo ? buildMatches(DEMO_CONTACTS, new Map()) : null;
const demoKey = "demo-key-for-made-up-people-only-0000";
const demoActivity = demoBuild
  ? buildActivity(new Map(demoBuild.sourceRecords.map((r) => [`${r.source}:${r.sourceId}`, { personId: r.personId, householdIds: r.householdIds }])), demoMarts(demoKey).camp, demoMarts(demoKey).bookings, demoKey)
  : null;
const bq = demo ? null : new BigQueryCustomersStore(projectId!, location);
const app = createCustomersApi({
  auth: firebase && !authDisabled ? { allowedDomains, verifyIdToken: (t) => getAuth(firebase).verifyIdToken(t, true) } : null,
  allowedDomains: allowedDomains.length ? allowedDomains : ["localhost"],
  access: firebase ? new FirestoreAccessList(getFirestore(firebase)) : new MemoryAccessList({ viewers: [], sensitive: [], admins: ["dev@localhost"] }),
  preview: demoBuild ? new MemoryPreviewStore(demoBuild) : bq!,
  crm: demoBuild ? new MemoryCrmStore(demoBuild, demoActivity) : bq!,
  admin: demo ? new MemoryAdminStore() : new BigQueryAdminStore(projectId!, location),
  log,
});

const port = Number(env.PORT ?? 8081);
app.listen(port, () => log.info("customers api listening", { port, demo }));
