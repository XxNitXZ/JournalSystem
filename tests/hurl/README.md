# API tests (Hurl)

Automated HTTP tests of the MediCore REST APIs, run against the local kind cluster through the Ingress (EPIC-06).
Each `.hurl` file is a list of requests with the expected status and assertions; values captured from one response
(a new id, a token) can be used in the next request.

| Folder | What it tests |
|---|---|
| `identity/`, `clinical/`, `messaging/`, `images/`, `search/` | one service's endpoints: happy paths, validation, roles (NIT-369) |
| `scenarios/` | multi-step user stories across services (US-06.02) |
| `env/local.env` | non-secret variables, e.g. `base_url` |

## Running

Prerequisites: [Hurl](https://hurl.dev) (`brew install hurl` / `winget install hurl`) and a running cluster with the
test data loaded (see [docs/kubernetes.md](../../docs/kubernetes.md)).

```
bash tests/hurl/run-api-tests.sh                   # macOS / Linux, everything
bash tests/hurl/run-api-tests.sh search            # one folder
.\tests\hurl\run-api-tests.ps1                     # Windows
```

The test users are read from `MEDICORE_{DOCTOR,STAFF,PATIENT,PATIENT2}_{EMAIL,PASSWORD}`; any that are missing are
asked for. PATIENT2 is a second patient with their own linked journal (e.g. patient2@email.com). To avoid typing them, put them in your own uncommitted `.env.local` (loaded by direnv). They are passed to Hurl as
secrets, so they show as `***` in the output and the report.

The passwords are the ones in Keycloak. Before Hurl starts, `with-tokens.mjs` signs each user in on Keycloak's own login
page and passes the access tokens to Hurl (`doctor_token` and so on), so Node.js is needed too. The tokens are valid for
5 minutes. `identity/login.hurl` and the journal access scenario do the whole login in Hurl.

The HTML report (the test evidence) is written to `tests/hurl/report/index.html`, which is not committed.

## What the service tests expect (NIT-369)

- The test data is loaded, the patient account is linked to a FHIR patient with approved journal access, and that
  patient is one of the doctor account's patients.
- Each run **writes** to that demo patient: an encounter, a note, a diagnosis and an observation (clinical), a message
  and a reply (messaging), and two small images (images). Texts are marked `Hurl test`. `bash k8s/reset.sh --data`
  followed by `bash k8s/load-test-data.sh` removes them.
- `clinical/doctor-record.hurl` can take about a minute: HAPI FHIR answers a repeated search from its cache for up to
  ~60 s, so the "new item is listed" checks retry until it shows up.
- Image fixtures are in `images/fixtures/`; the runner generates the over-10-MiB file into `.generated/` (not committed).
  File paths in `.hurl` files are relative to `tests/hurl/` (`--file-root`).
