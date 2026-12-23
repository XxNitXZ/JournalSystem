# MediPortal

The React + TypeScript frontend of MediNexus (Vite). It talks to the MediCore microservices — Identity, Clinical,
Messaging, Images and Search — never to the old monolith.

## How API calls reach the services

All calls go through `src/services/apiClient.ts` as **relative** paths (`/api/...`) on MediPortal's own origin, with
the access token from Keycloak as `Authorization: Bearer`. No cookies are sent, so there is no CSRF token, and there is no
API base URL.

`npm run dev` and `npm run preview` forward the paths to the services (`apiProxy.ts`, used by `vite.config.ts`). In
Kubernetes the Ingress does the same with the same prefixes (`docs/architecture.md` §8).

| Path prefix | Service | Local address |
|---|---|---|
| `/api/auth`, `/api/journal-access`, `/api/journal-access-requests`, `/api/health` | Identity | `http://localhost:8091` |
| `/api/patients`, `/api/practitioners`, `/api/organizations` | Clinical | `http://localhost:8092` |
| `/api/messages` | Messaging | `http://localhost:8093` |
| `/api/images` | Images | `http://localhost:3000` |
| `/api/search` | Search | `http://localhost:8094` |

Rules match whole path segments (`/api/journal-access` never catches `/api/journal-access-requests`), and nothing else
is forwarded: `/internal/**` (service-to-service only), `/actuator/**`, Quarkus' `/q/**` and unknown paths never reach
a service. Because API calls only go to one origin, no CORS is needed. Other service addresses can be set in
`.env.local` with `MEDIPORTAL_IDENTITY_URL`, `MEDIPORTAL_CLINICAL_URL`, `MEDIPORTAL_MESSAGING_URL`,
`MEDIPORTAL_IMAGES_URL` and `MEDIPORTAL_SEARCH_URL` (see `.env.example`); they are read only by the Vite config and never
built into the bundle.

## Signing in

Users sign in on Keycloak's page (`src/features/auth/keycloak.ts`, library `keycloak-js`, authorization code with PKCE).
The token is only kept in memory; after a reload a hidden frame gets a new one (`public/silent-check-sso.html`). Our own
form creates patient accounts. Details: `docs/architecture.md` §9.

Keycloak's address is `http://localhost/auth`, the local cluster's. Another one can be set at build time with
`VITE_KEYCLOAK_URL` in `.env.local`. **Without a running Keycloak nobody can sign in**, so `npm run dev` also needs the
cluster (`docs/kubernetes.md`). Let it use the cluster's services too, with these lines in `.env.local`:

```
MEDIPORTAL_IDENTITY_URL=http://localhost
MEDIPORTAL_CLINICAL_URL=http://localhost
MEDIPORTAL_MESSAGING_URL=http://localhost
MEDIPORTAL_IMAGES_URL=http://localhost
MEDIPORTAL_SEARCH_URL=http://localhost
```

**Don't give a locally started Identity the cluster's `KEYCLOAK_IDENTITY_SECRET`.** It has its own database, where the same
account id is another person, so it could change or delete the wrong login. Without the secret it can't touch Keycloak.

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

   The script starts Identity, Clinical and Messaging only. For images and the patient and doctor search, also start
   Images (`services/images/README.md`, port 3000) and Search (`services/search/README.md`, port 8094).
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
| `npm run test:browser` | The image editor in a real browser against the local cluster (below); `-- --headed` shows the window |
| `npm run test:browser:search` | Search and Images together in a real browser against the local cluster (below); `-- --headed` shows the window |

## Image annotation (US-04.03)

On a patient's profile a DOCTOR opens an original image in the gallery and chooses **Annotate**: a modal editor
(`src/features/images/editor/`, native HTML Canvas) with these controls:

| Control | What it does |
|---|---|
| Draw | Freehand lines with a mouse, pen or finger |
| Text | Click (or press Enter on the image) to place a text; drag it, or use the arrow keys (Shift: larger steps), to move the selected text |
| Color, Line width, Text size | Six named colors; four line widths; three text sizes |
| Undo, Ctrl+Z (⌘Z) | Removes the last change (not while typing in the text field) |
| Save annotated copy | Stores the drawing flattened onto the image as a **new PNG**; the original is not changed |
| Cancel, Escape | Close the editor; with unsaved annotations it asks first |

The copy appears in the gallery with an *Annotated* badge; copies cannot be annotated again (annotate the original).
STAFF and PATIENT see the copies but no Annotate button. If the PNG would be over 10 MB, nothing is saved and the
editor offers an explicit lower resolution (**Save at W × H pixels**). Closing or reloading the page with unsaved
annotations asks first; the browser's back button does not (see `docs/architecture.md` §17).

**Browser test** (`tests/browser/image-editor.browser.mjs`, NIT-349): drives the deployed application at
http://localhost (Envoy) with `playwright-core` and the Chrome or Edge already installed (`npm install` does not
download a browser for it). It needs the synthetic accounts from `node k8s/tests/verify-platform.mjs --keep` and
creates only synthetic data (a free FHIR test patient registered for the run, generated PNGs), which it deletes at the
end, also after a failure:

**Browser test of Search and Images together** (`tests/browser/search-images.browser.mjs`): with the same fixture and
the same kind of synthetic data, STAFF finds the run's registered patient with **Find a patient** (Search), opens the
profile and sees its image (Images); the DOCTOR uses **Doctor's day**, then finds the patient, uploads an image in the
profile, annotates it and saves, and the original (unchanged bytes) and the annotated copy are both retrievable; a
PATIENT has no patient search.

```powershell
node k8s/tests/verify-platform.mjs --keep     # from the repository root: synthetic DOCTOR, STAFF, PATIENT
cd MediPortal; npm run test:browser; npm run test:browser:search
node k8s/tests/verify-platform.mjs --cleanup  # afterwards, from the repository root
```

The end-to-end HTTP regression with the real services (`infrastructure/local/run-http-regression.ps1`) and the manual
browser checklist (`docs/manual-browser-checklist.md`) are described in `infrastructure/local/README.md`.

`npm test` starts the test runner from the real, natively cased path of the project. On Windows a terminal opened as
`c:\...` instead of `C:\...` would otherwise make Node load React twice, and rendering tests fail with
"Cannot read properties of null (reading 'useContext')".
