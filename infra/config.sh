# Project settings used by setup.sh and deploy.sh. No secrets here.
PROJECT_ID="calleva-dashboard"
REGION="us-east1"            # Cloud Run / Scheduler region (South Carolina)
BQ_LOCATION="US"             # BigQuery multi-region
WORKSPACE_DOMAIN="calleva.org"
# People who can see the admin bits (comma-separated). Everyone in the domain can view dashboards.
ADMIN_EMAILS="nathan@calleva.org"
# Project number (Firebase console → Project settings). Used for URLs and GitHub sign-in.
PROJECT_NUMBER="679066930064"
# GitHub repository and branches allowed to deploy automatically.
GITHUB_REPO="nathan702/data-dashboard"
DEPLOY_BRANCHES="main"
# Google Sheet the Campminder report automation writes to (share it with the
# connectors service account as Viewer). The sheet id isn't a secret.
CAMPMINDER_SHEET_ID="12_XrzB1Qhv9SJH5lZ5uy5sfL-zI6ykGhtmjEomddbCI"
# Optional sheet of past seasons, one tab per season named by its year ("2022").
CAMPMINDER_HISTORY_SHEET_ID="19NuOxcVlp9svYARGRI-1Sx5W79_hyTfOQ0oV80BY4k0"
# HubSpot deal property holding the program/event date (internal name, e.g. "program_date"); empty = use the close date.
HUBSPOT_SERVICE_DATE_PROPERTY="start_datetime"
# Customer database: when Cloud Scheduler keeps customers-api's memory copy warm (every 10 minutes,
# America/New_York). Hours are cron hours: "8-19" runs 8:00 to 19:50. Days: 1-5 is Monday to Friday.
CUSTOMERS_WARM_HOURS="8-19"
CUSTOMERS_WARM_DAYS="1-5"
