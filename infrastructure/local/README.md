# Local run and regression tests

> **`run-http-regression.ps1` no longer passes (US-03.02).** It registers doctors through the API and starts no Keycloak,
> which registration now needs. Use `node k8s/tests/verify-platform.mjs` against the cluster instead (docs/kubernetes.md §10).

Tools for running MediCore's microservices on one Windows machine (Windows PowerShell 5.1, Docker Desktop with the
`medinexus-postgres` container) and for the regression tests of US-02.04 (NIT-338 to NIT-340).

| File | Purpose |
|---|---|
| `start-services.ps1` | Starts Identity (8091), Clinical (8092) and Messaging (8093) against `medinexus_test` or `medinexus_db` |
| `LocalFhirStub.java` | In-memory FHIR server for test runs (Clinical's test helper `LocalFhirServer`), seeded with one synthetic Practitioner, one active Organization and one unregistered Patient |
| `run-http-regression.ps1` | Full HTTP regression: services + MediPortal + `http-regression.mjs`, then cleanup |
| `http-regression.mjs` | 117 HTTP checks of the Lab 1 user flows through MediPortal's Vite proxy |

## Full regression (NIT-340)

Run from the repository root, with `medinexus-postgres` running and `medinexus_test` prepared (`init-schemas.sql`,
Flyway V1 in `identity`, `clinical` and `messaging`):

```powershell
# 1. Frontend
cd MediPortal; npm test; npm run build; npm run lint; cd ..

# 2. Backend, only the new modules, database tests against medinexus_test (never medinexus_db)
$env:DB_URL = 'jdbc:postgresql://localhost:5432/medinexus_test'
# DB_PASSWORD, IDENTITY_DB_PASSWORD, CLINICAL_DB_PASSWORD, MESSAGING_DB_PASSWORD: the value of DB_PASSWORD in .env
.\mvnw.cmd -pl services/common,services/identity,services/clinical,services/messaging test
Remove-Item Env:DB_URL, Env:DB_PASSWORD, Env:IDENTITY_DB_PASSWORD, Env:CLINICAL_DB_PASSWORD, Env:MESSAGING_DB_PASSWORD

# 3. HTTP regression through MediPortal
.\infrastructure\local\run-http-regression.ps1          # add -Build after code changes
```

The database tests only run when `DB_URL` is exactly `jdbc:postgresql://localhost:5432/medinexus_test` (or
`127.0.0.1`); otherwise they are skipped (docs/architecture.md section 15). The monolith is not part of this
regression; 13 of its old integration tests are known to fail (section 15).

## What `run-http-regression.ps1` guarantees

- **Only `medinexus_test`.** The services are started with `start-services.ps1 -Database test -Fhir local`, and
  `http-regression.mjs` stops (exit code 1) unless the running services were started against `medinexus_test`.
  `medinexus_db` is only read: a fingerprint (row counts, sequence values, write counters) is taken before and after,
  and the run fails if it changed.
- **Never the KTH FHIR server.** Clinical uses the local in-memory FHIR server; the flow script checks that its address
  is `http://127.0.0.1:...` before the first request.
- **Real processes.** Identity, Clinical, Messaging and the FHIR stub run as separate `java` processes; the runner
  checks each process and its listening port. MediPortal runs as the Vite dev server (`npm run dev`), and every check
  goes through its proxy on `http://localhost:5173`, so JWT cookies and the service-to-service calls (C1, C4, D3, D5,
  Messaging to Identity) are real.
- **Synthetic data, cleaned up.** Each run gets a random run tag; all accounts are `e2e-<tag>-*@example.test` with
  fictional names and personnummer. Afterwards exactly this run's rows are deleted from `medinexus_test` (accounts,
  journal access requests, registry rows, messages); FHIR data lives only in the stopped in-memory server.
- **No secrets.** `DB_PASSWORD` is read from `.env` into the process environment, `JWT_SECRET` is random for the run;
  neither is printed or written to a log. Logs go to `%LOCALAPPDATA%\MediCore\logs\<time>\`.
- **Exit code.** 0 only if all 117 checks passed, the cleanup succeeded and `medinexus_db` is unchanged; otherwise 1.

The checks cover: registration, login and logout; profile and password; journal access request, registration by a
doctor, approval, rejection and reopening; the own record after approval (token renewal); patient search, profile,
edit and import; Encounter, Condition, Observation and clinical notes; practitioners and organizations; messaging;
expired, tampered and missing tokens; and 404/502/503 with Identity and the FHIR server really stopped.

These are automated HTTP checks. They do not replace looking at the user interface:
[docs/manual-browser-checklist.md](../../docs/manual-browser-checklist.md).
