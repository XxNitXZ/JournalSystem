# API tests (Hurl)

Automated HTTP tests of the MediCore REST APIs, run against the local kind cluster through the Ingress (EPIC-06).
Each `.hurl` file is a list of requests with the expected status and assertions; values captured from one response
(a cookie, a new id) can be used in the next request.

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

The test users are read from `MEDICORE_{DOCTOR,STAFF,PATIENT}_{EMAIL,PASSWORD}`; any that are missing are asked for.
To avoid typing them, put them in your own uncommitted `.env.local` (loaded by direnv). They are passed to Hurl as
secrets, so they show as `***` in the output and the report. The values are placed inside JSON strings as they are,
so a test password must not contain `"` or `\`.

The HTML report (the test evidence) is written to `tests/hurl/report/index.html`, which is not committed.
