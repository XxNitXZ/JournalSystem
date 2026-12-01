# MediPortal

The React + TypeScript frontend of MediNexus (Vite). It talks to the MediCore microservices — Identity, Clinical and
Messaging — never to the old monolith.

## How API calls reach the services

All calls go through `src/services/apiClient.ts` as **relative** paths (`/api/...`) on MediPortal's own origin, with
`credentials: 'include'` so the JWT cookie (`medicore_token`: HttpOnly, SameSite=Strict) goes with them. There is no
CSRF token and no API base URL.

`npm run dev` and `npm run preview` forward the paths to the services (`apiProxy.ts`, used by `vite.config.ts`). In
Kubernetes the Ingress does the same with the same prefixes (`docs/architecture.md` §8).

| Path prefix | Service | Local address |
|---|---|---|
| `/api/auth`, `/api/journal-access`, `/api/journal-access-requests`, `/api/health` | Identity | `http://localhost:8091` |
| `/api/patients`, `/api/practitioners`, `/api/organizations` | Clinical | `http://localhost:8092` |
| `/api/messages` | Messaging | `http://localhost:8093` |

Rules match whole path segments (`/api/journal-access` never catches `/api/journal-access-requests`), and nothing else
is forwarded: `/internal/**` (service-to-service only), `/actuator/**` and unknown paths never reach a service. Because
the browser only sees one origin, no CORS is needed. Other service addresses can be set in `.env.local` with
`MEDIPORTAL_IDENTITY_URL`, `MEDIPORTAL_CLINICAL_URL` and `MEDIPORTAL_MESSAGING_URL` (see `.env.example`); they are read
only by the Vite config and never built into the bundle.

## Running locally (Windows PowerShell)

1. Start PostgreSQL: `.\infrastructure\database\start-postgres.ps1` (from the repository root).
2. Start the three services, choosing the database explicitly:

   ```powershell
   .\infrastructure\local\start-services.ps1 -Database test   # medinexus_test, local in-memory FHIR server
   .\infrastructure\local\start-services.ps1 -Database dev    # medinexus_db (asks for confirmation), KTH FHIR server
   ```

   The script reads `DB_PASSWORD` (and `JWT_SECRET`: from the shell, else `.env`, else random) without printing them, checks
   the database read-only before starting, and stops all services with Ctrl+C. With `-Detach` it returns once the
   services are healthy; stop them with `.\infrastructure\local\start-services.ps1 -Stop`.
3. Start MediPortal:

   ```powershell
   cd MediPortal
   npm install
   npm run dev      # http://localhost:5173
   ```

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Vite dev server with the API proxy |
| `npm test` | All tests in `tests/` with `node:test`, one file at a time (`scripts/run-tests.mjs`) |
| `npm run build` | Type check (`tsc -b`) and production build to `dist/` |
| `npm run lint` | ESLint |
| `npm run preview` | Serves `dist/` with the same API proxy |

The end-to-end HTTP regression with the real services (`infrastructure/local/run-http-regression.ps1`) and the manual
browser checklist (`docs/manual-browser-checklist.md`) are described in `infrastructure/local/README.md`.

`npm test` starts the test runner from the real, natively cased path of the project. On Windows a terminal opened as
`c:\...` instead of `C:\...` would otherwise make Node load React twice, and rendering tests fail with
"Cannot read properties of null (reading 'useContext')".
