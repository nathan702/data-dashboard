#!/usr/bin/env bash
# Build and deploy the API, connectors, transform job and web app.
# Runs automatically from GitHub Actions on pushes to the deploy branches
# (see .github/workflows/ci.yml); can also be run by hand:  bash infra/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/.."
source infra/config.sh
gcloud config set project "$PROJECT_ID" >/dev/null

API_SA="dashboard-api@$PROJECT_ID.iam.gserviceaccount.com"
CONN_SA="dashboard-connectors@$PROJECT_ID.iam.gserviceaccount.com"
XFORM_SA="dashboard-transform@$PROJECT_ID.iam.gserviceaccount.com"
SCHED_SA="dashboard-scheduler@$PROJECT_ID.iam.gserviceaccount.com"
REPO="$REGION-docker.pkg.dev/$PROJECT_ID/dashboard"

TAG=$(git rev-parse --short HEAD)
echo "==> Building images ($TAG)"
if [ "${DEPLOY_BUILDER:-cloudbuild}" = "docker" ]; then
  # GitHub Actions builds locally and pushes to Artifact Registry.
  gcloud auth configure-docker "$REGION-docker.pkg.dev" --quiet
  for img in api connectors transform customers; do
    docker build -q -f "services/$img/Dockerfile" -t "$REPO/$img:$TAG" .
    docker push -q "$REPO/$img:$TAG"
  done
else
  gcloud builds submit --config=infra/cloudbuild.yaml --substitutions=_REPO="$REPO",_TAG="$TAG" .
fi

echo "==> API"
# Firebase Hosting's /api rewrite calls Cloud Run without credentials, so the
# service must allow unauthenticated invocation. The API itself rejects any
# /api request without a valid Workspace sign-in token.
gcloud run deploy dashboard-api --image="$REPO/api:$TAG" --region="$REGION" \
  --service-account="$API_SA" --allow-unauthenticated \
  --min-instances=0 --max-instances=3 --memory=512Mi \
  --set-env-vars="GCP_PROJECT_ID=$PROJECT_ID,ALLOWED_DOMAINS=$WORKSPACE_DOMAIN,BQ_MARTS_DATASET=marts,BQ_LOCATION=$BQ_LOCATION,TRANSFORM_JOB=projects/$PROJECT_ID/locations/$REGION/jobs/dashboard-transform"

echo "==> Connectors: webhooks (public, signature-checked) and scheduled jobs (private)"
# Cloud Run's deterministic URL, known before the first deploy; it's part of Square's signatures.
WEBHOOK_BASE_URL="https://dashboard-connectors-webhooks-$PROJECT_NUMBER.$REGION.run.app"
COMMON_ENV="GCP_PROJECT_ID=$PROJECT_ID,BQ_LOCATION=$BQ_LOCATION,PUBLIC_WEBHOOK_BASE_URL=$WEBHOOK_BASE_URL"
gcloud run deploy dashboard-connectors-webhooks --image="$REPO/connectors:$TAG" --region="$REGION" \
  --service-account="$CONN_SA" --allow-unauthenticated \
  --min-instances=0 --max-instances=5 --memory=512Mi \
  --set-env-vars="$COMMON_ENV,SERVICE_ROLE=webhooks"
gcloud run deploy dashboard-connectors-jobs --image="$REPO/connectors:$TAG" --region="$REGION" \
  --service-account="$CONN_SA" --no-allow-unauthenticated --timeout=1800 \
  --min-instances=0 --max-instances=2 --memory=1Gi \
  --set-env-vars="$COMMON_ENV,SERVICE_ROLE=jobs,CAMPMINDER_SHEET_ID=$CAMPMINDER_SHEET_ID,CAMPMINDER_HISTORY_SHEET_ID=$CAMPMINDER_HISTORY_SHEET_ID,HUBSPOT_SERVICE_DATE_PROPERTY=${HUBSPOT_SERVICE_DATE_PROPERTY:-}"
gcloud run services add-iam-policy-binding dashboard-connectors-jobs --region="$REGION" \
  --member="serviceAccount:$SCHED_SA" --role=roles/run.invoker >/dev/null
JOBS_URL=$(gcloud run services describe dashboard-connectors-jobs --region="$REGION" --format='value(status.url)')

# Sources without credentials yet just report "not connected", so every source is scheduled.
# Campminder's sheet only changes once a day; hourly checks are cheap (unchanged sheets are skipped).
# FareHarbor has no "changed since" listing: hourly runs re-read upcoming dates every 6 hours and walk history in between.
for ENTRY in "shopify|*/15 * * * *" "square|*/15 * * * *" "campminder|5 * * * *" "fareharbor|35 * * * *" "hubspot|10,25,40,55 * * * *"; do
  SRC="${ENTRY%%|*}"
  if gcloud scheduler jobs describe "sync-$SRC" --location="$REGION" >/dev/null 2>&1; then SCHED_CMD=update; else SCHED_CMD=create; fi
  gcloud scheduler jobs "$SCHED_CMD" http "sync-$SRC" --location="$REGION" \
    --schedule="${ENTRY#*|}" --time-zone="America/New_York" \
    --uri="$JOBS_URL/run/$SRC" --http-method=POST --attempt-deadline=30m \
    --oidc-service-account-email="$SCHED_SA" --oidc-token-audience="$JOBS_URL" >/dev/null
done

echo "==> SQL transforms (Cloud Run job, every 15 minutes)"
gcloud run jobs deploy dashboard-transform --image="$REPO/transform:$TAG" --region="$REGION" \
  --service-account="$XFORM_SA" --task-timeout=1800 --max-retries=1 --memory=1Gi \
  --set-env-vars="GCP_PROJECT_ID=$PROJECT_ID,BQ_LOCATION=$BQ_LOCATION"
gcloud run jobs add-iam-policy-binding dashboard-transform --region="$REGION" \
  --member="serviceAccount:$SCHED_SA" --role=roles/run.invoker >/dev/null
# Saving assignments on the Settings page starts a refresh right away.
gcloud run jobs add-iam-policy-binding dashboard-transform --region="$REGION" \
  --member="serviceAccount:$API_SA" --role=roles/run.invoker >/dev/null
JOB_URI="https://run.googleapis.com/v2/projects/$PROJECT_ID/locations/$REGION/jobs/dashboard-transform:run"
if gcloud scheduler jobs describe dashboard-transform --location="$REGION" >/dev/null 2>&1; then SCHED_CMD=update; else SCHED_CMD=create; fi
gcloud scheduler jobs "$SCHED_CMD" http dashboard-transform --location="$REGION" \
  --schedule="*/15 * * * *" --time-zone="America/New_York" \
  --uri="$JOB_URI" --http-method=POST --oauth-service-account-email="$SCHED_SA"
# Build the tables once now rather than waiting for the first scheduled run.
TRANSFORM_OK=1
gcloud run jobs execute dashboard-transform --region="$REGION" --wait || TRANSFORM_OK=0

echo "==> Notifications (Cloud Run job, hourly): digests and alerts as Slack direct messages"
# The API's own image and service account, with the job's entry point. The Slack token is read from
# Secret Manager (slack-bot-token) at run time; until it's stored, nothing is sent.
gcloud run jobs deploy dashboard-digest --image="$REPO/api:$TAG" --region="$REGION" \
  --service-account="$API_SA" --task-timeout=900 --max-retries=0 --memory=512Mi \
  --command=node --args=services/api/dist/notifyJob.js \
  --set-env-vars="GCP_PROJECT_ID=$PROJECT_ID,BQ_MARTS_DATASET=marts,BQ_LOCATION=$BQ_LOCATION,APP_URL=https://data.calleva.org"
gcloud run jobs add-iam-policy-binding dashboard-digest --region="$REGION" \
  --member="serviceAccount:$SCHED_SA" --role=roles/run.invoker >/dev/null
DIGEST_URI="https://run.googleapis.com/v2/projects/$PROJECT_ID/locations/$REGION/jobs/dashboard-digest:run"
if gcloud scheduler jobs describe dashboard-digest --location="$REGION" >/dev/null 2>&1; then SCHED_CMD=update; else SCHED_CMD=create; fi
# :05 past each hour, after the :00 table rebuild has had time to finish.
gcloud scheduler jobs "$SCHED_CMD" http dashboard-digest --location="$REGION" \
  --schedule="5 * * * *" --time-zone="America/New_York" \
  --uri="$DIGEST_URI" --http-method=POST --oauth-service-account-email="$SCHED_SA"

echo "==> Customer database: contact ingestion (Cloud Run job, hourly; docs/CUSTOMER_DATABASE.md)"
# Runs as customers-ingest, which can write only raw_contacts (setup.sh). Each
# deploy runs its self-check: every BigQuery query ingestion uses, on a
# scratch table with one made-up row.
CUST_INGEST_SA="customers-ingest@$PROJECT_ID.iam.gserviceaccount.com"
CUSTOMERS_OK=1
if gcloud iam service-accounts describe "$CUST_INGEST_SA" >/dev/null 2>&1; then
  gcloud run jobs deploy customers-ingest --image="$REPO/customers:$TAG" --region="$REGION" \
    --service-account="$CUST_INGEST_SA" --task-timeout=1800 --max-retries=0 --memory=1Gi \
    --command=node --args=services/customers/dist/job.js,ingest --set-env-vars="GCP_PROJECT_ID=$PROJECT_ID,BQ_LOCATION=$BQ_LOCATION"
  gcloud run jobs add-iam-policy-binding customers-ingest --region="$REGION" \
    --member="serviceAccount:$SCHED_SA" --role=roles/run.invoker >/dev/null
  INGEST_URI="https://run.googleapis.com/v2/projects/$PROJECT_ID/locations/$REGION/jobs/customers-ingest:run"
  if gcloud scheduler jobs describe customers-ingest --location="$REGION" >/dev/null 2>&1; then SCHED_CMD=update; else SCHED_CMD=create; fi
  gcloud scheduler jobs "$SCHED_CMD" http customers-ingest --location="$REGION" \
    --schedule="50 * * * *" --time-zone="America/New_York" \
    --uri="$INGEST_URI" --http-method=POST --oauth-service-account-email="$SCHED_SA"
  gcloud run jobs execute customers-ingest --region="$REGION" --args=services/customers/dist/job.js,selfcheck --wait >/dev/null 2>&1 || CUSTOMERS_OK=0
else
  echo "   skipped: run infra/setup.sh first (no customers-ingest account yet)"
  CUSTOMERS_OK=skipped
fi

echo "==> Customer database: matching build (Cloud Run job, hourly at :25; docs/CUSTOMER_DATABASE.md)"
# Runs as customers-build: reads raw_contacts, marts and customers_admin,
# writes the customers dataset (people, households, search keys, and activity
# joined in from the marts). Each deploy runs its self-check: every query and
# load, on scratch tables with made-up people; activity from the real marts
# for the latest build, on scratch tables, whose totals must equal the marts'
# own counts for the same records. It then drops the scratch tables.
CUST_BUILD_SA="customers-build@$PROJECT_ID.iam.gserviceaccount.com"
BUILD_OK=1
if gcloud iam service-accounts describe "$CUST_BUILD_SA" >/dev/null 2>&1; then
  gcloud run jobs deploy customers-build --image="$REPO/customers:$TAG" --region="$REGION" \
    --service-account="$CUST_BUILD_SA" --task-timeout=1800 --max-retries=0 --memory=4Gi \
    --command=node --args=services/customers/dist/job.js,build --set-env-vars="GCP_PROJECT_ID=$PROJECT_ID,BQ_LOCATION=$BQ_LOCATION,NODE_OPTIONS=--max-old-space-size=3500"
  gcloud run jobs add-iam-policy-binding customers-build --region="$REGION" \
    --member="serviceAccount:$SCHED_SA" --role=roles/run.invoker >/dev/null
  BUILD_URI="https://run.googleapis.com/v2/projects/$PROJECT_ID/locations/$REGION/jobs/customers-build:run"
  if gcloud scheduler jobs describe customers-build --location="$REGION" >/dev/null 2>&1; then SCHED_CMD=update; else SCHED_CMD=create; fi
  gcloud scheduler jobs "$SCHED_CMD" http customers-build --location="$REGION" \
    --schedule="25 * * * *" --time-zone="America/New_York" \
    --uri="$BUILD_URI" --http-method=POST --oauth-service-account-email="$SCHED_SA"
  gcloud run jobs execute customers-build --region="$REGION" --args=services/customers/dist/job.js,build-selfcheck --wait >/dev/null 2>&1 || BUILD_OK=0
  # A build now (skipped when no source, setting or rule changed), so the
  # API's self-check below reads tables written by this version.
  if [ "$BUILD_OK" = 1 ]; then
    gcloud run jobs execute customers-build --region="$REGION" --wait >/dev/null 2>&1 || BUILD_OK=run_failed
  fi
else
  echo "   skipped: run infra/setup.sh first (no customers-build account yet)"
  BUILD_OK=skipped
fi

echo "==> Customer database: API (Cloud Run service customers-api; docs/CUSTOMER_DATABASE.md)"
# Runs as customers-api: reads the customers dataset, writes customers_admin
# (access log), reads Firestore config/customerAccess. Firebase Hosting's
# /customers-api rewrite calls Cloud Run without credentials, so the service
# allows unauthenticated invocation; it checks the sign-in and the customer
# access list on every request. Each deploy runs its self-check as the same
# account (customers-api-check job): every query the API runs (preview,
# each kind of search, person and household pages), against the real tables,
# an access-log row written and read on a scratch table, and one streamed into
# the real access log (action selfcheck_stream, no person), and (PR 7e) the
# memory copy loaded from the real tables and compared with BigQuery.
#
# PR 7e: customers-api keeps the CRM tables in memory, so it runs one
# instance (writes update that one copy). PR 7f: 4 GiB, so the old copy keeps
# answering while the hourly reload builds the new one (a copy is about
# 0.6-0.9 GB of heap; two at once, plus the rows being read, didn't fit in 2). Cloud Scheduler's
# customers-warm job calls /customers-api/internal/warm every 10 minutes in
# working hours (CUSTOMERS_WARM_HOURS / _DAYS in infra/config.sh), which keeps
# the instance alive and the copy current; only a Google-signed token for the
# scheduler account is accepted. min-instances stays 0: outside those hours the
# first request after a quiet spell starts it cold and is answered from
# BigQuery while the copy loads. --min-instances=1 would keep it warm always.
CUST_API_SA="customers-api@$PROJECT_ID.iam.gserviceaccount.com"
CUST_API_OK=1
if gcloud iam service-accounts describe "$CUST_API_SA" >/dev/null 2>&1; then
  # Cloud Run's deterministic URL, known before the first deploy: the warm-up token's audience.
  CUST_API_URL="https://customers-api-$PROJECT_NUMBER.$REGION.run.app"
  CUST_API_ENV="GCP_PROJECT_ID=$PROJECT_ID,BQ_LOCATION=$BQ_LOCATION,ALLOWED_DOMAINS=$WORKSPACE_DOMAIN,NODE_OPTIONS=--max-old-space-size=3400"
  gcloud run deploy customers-api --image="$REPO/customers:$TAG" --region="$REGION" \
    --service-account="$CUST_API_SA" --allow-unauthenticated \
    --min-instances=0 --max-instances=1 --memory=4Gi --cpu=1 \
    --command=node --args=services/customers/dist/server.js \
    --set-env-vars="$CUST_API_ENV,WARM_AUDIENCE=$CUST_API_URL,WARM_CALLER=$SCHED_SA"
  gcloud run jobs deploy customers-api-check --image="$REPO/customers:$TAG" --region="$REGION" \
    --service-account="$CUST_API_SA" --task-timeout=600 --max-retries=0 --memory=4Gi --cpu=1 \
    --command=node --args=services/customers/dist/job.js,api-selfcheck --set-env-vars="$CUST_API_ENV"
  gcloud run jobs execute customers-api-check --region="$REGION" --wait >/dev/null 2>&1 || CUST_API_OK=0
  if gcloud scheduler jobs describe customers-warm --location="$REGION" >/dev/null 2>&1; then SCHED_CMD=update; else SCHED_CMD=create; fi
  gcloud scheduler jobs "$SCHED_CMD" http customers-warm --location="$REGION" \
    --schedule="*/10 $CUSTOMERS_WARM_HOURS * * $CUSTOMERS_WARM_DAYS" --time-zone="America/New_York" \
    --uri="$CUST_API_URL/customers-api/internal/warm" --http-method=POST --attempt-deadline=5m \
    --oidc-service-account-email="$SCHED_SA" --oidc-token-audience="$CUST_API_URL" >/dev/null
else
  echo "   skipped: run infra/setup.sh first (no customers-api account yet)"
  CUST_API_OK=skipped
fi

echo "==> Web app"
npm ci
npm run build -w packages/shared
npm run build -w apps/web
npx -y firebase-tools@latest deploy --only hosting,firestore:rules --project "$PROJECT_ID"

echo "==> Checking the live API against the tables"
API_URL=$(gcloud run services describe dashboard-api --region="$REGION" --format='value(status.url)')
FAILED=0
if [ "$TRANSFORM_OK" != 1 ]; then
  echo "   FAILED: the SQL transform run failed. Logs: Cloud Run → Jobs → dashboard-transform → Logs"
  FAILED=1
fi
if [ "$CUSTOMERS_OK" = 1 ]; then
  echo "   ok    customer database: ingestion queries run (raw_contacts, HubSpot tables), Campminder contacts sheet readable, removal undos readable, HubSpot settings readable"
elif [ "$CUSTOMERS_OK" = 0 ]; then
  echo "   FAIL  customer database: ingestion queries, Campminder contacts sheet or HubSpot lists — Logs: Cloud Run → Jobs → customers-ingest → the selfcheck execution"
  FAILED=1
fi
if [ "$BUILD_OK" = 1 ]; then
  echo "   ok    customer database: matching build queries and loads run, activity, financial aid and detail counts match the marts, removals applied, HubSpot lists copied (customers), HubSpot family links and switch read, HubSpot preview and person rows written"
elif [ "$BUILD_OK" = 0 ]; then
  echo "   FAIL  customer database: matching build — Logs: Cloud Run → Jobs → customers-build → the build-selfcheck execution"
  FAILED=1
elif [ "$BUILD_OK" = run_failed ]; then
  echo "   FAIL  customer database: the matching build run after the self-check — Logs: Cloud Run → Jobs → customers-build → the latest execution"
  FAILED=1
fi
if [ "$CUST_API_OK" != skipped ]; then
  # Through the website, as a browser would call it, with no sign-in: must be refused (401).
  UNSIGNED=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 90 "https://$PROJECT_ID.web.app/customers-api/me" 2>/dev/null || echo 000)
  # The scheduler's warm-up address, called without its signed token, directly and through the website: refused (401).
  WARM_DIRECT=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 90 -X POST "$CUST_API_URL/customers-api/internal/warm" 2>/dev/null || echo 000)
  WARM_SITE=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 90 -X POST -H "Authorization: Bearer not-a-token" "https://$PROJECT_ID.web.app/customers-api/internal/warm" 2>/dev/null || echo 000)
  if [ "$CUST_API_OK" = 1 ] && [ "$UNSIGNED" = 401 ] && [ "$WARM_DIRECT" = 401 ] && [ "$WARM_SITE" = 401 ]; then
    echo "   ok    customer database: API queries run (preview, search incl. email prefixes, person and household pages, notes, removals, financial aid, detail, money with bookings, schools, access log page, HubSpot settings, HubSpot preview and switch), access log streams, memory copy loads and matches BigQuery, unsigned requests and warm-up calls refused"
  elif [ "$CUST_API_OK" != 1 ]; then
    echo "   FAIL  customer database: API queries or the memory copy — Logs: Cloud Run → Jobs → customers-api-check → the latest execution"
    FAILED=1
  elif [ "$UNSIGNED" != 401 ]; then
    echo "   FAIL  customer database: an unsigned request to /customers-api/me got HTTP $UNSIGNED, not 401"
    FAILED=1
  else
    echo "   FAIL  customer database: an unsigned warm-up call got HTTP $WARM_DIRECT (direct) and $WARM_SITE (website), not 401"
    FAILED=1
  fi
fi
CHECK=$(curl -sS --max-time 180 "$API_URL/healthz/deep" || echo '{"ok":false,"checks":[{"name":"reach API","ok":false}]}')
echo "$CHECK" | jq -r '.checks[] | "   \(if .ok then "ok  " else "FAIL" end)  \(.name)\(if .detail then " — \(.detail)" else "" end)"'
echo "$CHECK" | jq -e '.ok' >/dev/null || FAILED=1
if [ "$FAILED" = 1 ]; then
  echo "Deploy finished, but checks failed (see above)."
  exit 1
fi
echo "All checks passed."
