/// <reference types="vite/client" />

// API calls are relative (`/api/...`) and the dev server forwards them to the services (apiProxy.ts,
// docs/architecture.md §8), so the login server is the only address MediPortal needs.
interface ImportMetaEnv {
  /** Keycloak's address in the browser; http://localhost/auth if it is not set. */
  readonly VITE_KEYCLOAK_URL?: string
}
