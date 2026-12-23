#!/usr/bin/env bash
# Runs the Hurl API tests (NIT-368) against the local kind cluster. macOS and Linux; run-api-tests.ps1 on Windows.
#
#   bash tests/hurl/run-api-tests.sh                     every .hurl file (all services and the scenarios)
#   bash tests/hurl/run-api-tests.sh search scenarios    only these folders
#
# The test users come from the environment, never from the repository:
#   MEDICORE_DOCTOR_EMAIL   MEDICORE_DOCTOR_PASSWORD
#   MEDICORE_STAFF_EMAIL    MEDICORE_STAFF_PASSWORD
#   MEDICORE_PATIENT_EMAIL  MEDICORE_PATIENT_PASSWORD
#   MEDICORE_PATIENT2_EMAIL MEDICORE_PATIENT2_PASSWORD   (a second linked patient, for "other patient" checks)
# The passwords are those in Keycloak; with-tokens.mjs signs each user in there and gives Hurl the access tokens.
# Missing ones are asked for. They reach Hurl as secrets (HURL_SECRET_*), so Hurl masks them as *** in its output and
# in the HTML report, and they never appear on the command line. The report is written to tests/hurl/report/.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="$HERE/env/local.env"
REPORT="$HERE/report"
FOLDERS=(identity clinical messaging images search scenarios)

die() { echo "ERROR: $*" >&2; exit 1; }

command -v hurl >/dev/null 2>&1 || die "hurl is not installed (macOS: brew install hurl; see https://hurl.dev)."
command -v node >/dev/null 2>&1 || die "Node.js is not installed (needed to sign in at Keycloak)."

BASE_URL="$(sed -n 's/^base_url=//p' "$ENV_FILE" | tr -d '\r')"   # \r: a CRLF checkout on Windows (Git Bash, WSL)
curl -s -o /dev/null --max-time 5 "$BASE_URL/" \
  || die "$BASE_URL does not answer. Start the cluster first: bash k8s/cluster-up.sh, then bash k8s/deploy.sh."

SELECTED=("$@")
[ ${#SELECTED[@]} -eq 0 ] && SELECTED=("${FOLDERS[@]}")
FILES=()
for folder in "${SELECTED[@]}"; do
  case " ${FOLDERS[*]} " in *" $folder "*) ;; *) die "Unknown folder: $folder. Choose from: ${FOLDERS[*]}" ;; esac
  while IFS= read -r file; do FILES+=("$file"); done < <(find "$HERE/$folder" -name '*.hurl' | sort)
done
[ ${#FILES[@]} -gt 0 ] || die "No .hurl files in: ${SELECTED[*]}"

for role in DOCTOR STAFF PATIENT PATIENT2; do
  for field in EMAIL PASSWORD; do
    var="MEDICORE_${role}_${field}"
    value="${!var:-}"
    if [ -z "$value" ]; then
      if [ "$field" = PASSWORD ]; then
        read -rs -p "$var: " value; echo
      else
        read -r -p "$var: " value
      fi
      [ -n "$value" ] || die "$var is empty."
    fi
    export "HURL_SECRET_$(echo "${role}_${field}" | tr '[:upper:]' '[:lower:]')=$value"
  done
done

# A fresh synthetic patient account per run, for the journal-access scenario (NIT-373): a patient whose access can go
# from requested to approved. Random birth date (1940-1999) and last four digits; MediCore checks only that the first
# eight digits are a real date. The password is a secret like the others.
year=$((1940 + RANDOM % 60)); month=$(printf %02d $((1 + RANDOM % 12))); day=$(printf %02d $((1 + RANDOM % 28)))
last4=$(printf %04d $((RANDOM % 10000)))
export HURL_VARIABLE_scenario_birth_date="$year-$month-$day"
export HURL_VARIABLE_scenario_personnummer="$year$month$day$last4"
export HURL_VARIABLE_scenario_personnummer_fhir="$year$month$day-$last4"
export HURL_VARIABLE_scenario_email="hurl-$(date +%s)-$RANDOM@example.test"
HURL_SECRET_scenario_password="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
export HURL_SECRET_scenario_password

# An image just over the Images service's 10 MiB limit, for the 413 test. Generated, so it is never committed.
mkdir -p "$HERE/.generated"
head -c $((10 * 1024 * 1024 + 1)) /dev/zero > "$HERE/.generated/too-large.png"

rm -rf "$REPORT"
echo "==> Running ${#FILES[@]} Hurl file(s) against $BASE_URL"
status=0
node "$HERE/with-tokens.mjs" hurl --test --variables-file "$ENV_FILE" --file-root "$HERE" --report-html "$REPORT" "${FILES[@]}" || status=$?
echo "==> HTML report: $REPORT/index.html"
exit "$status"
