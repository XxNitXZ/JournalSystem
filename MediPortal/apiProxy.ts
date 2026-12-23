import type { ProxyOptions } from 'vite'

/**
 * Where the Vite dev server and `vite preview` forward MediPortal's API calls (NIT-338): the same path prefixes as the
 * Kubernetes Ingress (docs/architecture.md §8). API calls only ever go to MediPortal's own origin, so no CORS
 * is needed. Keycloak is not forwarded: the browser opens it at its own address (src/features/auth/keycloak.ts).
 *
 * Every rule matches whole path segments: `/api/journal-access` matches `/api/journal-access/me` but not
 * `/api/journal-access-requests` (its own rule), and `/api/patientsx` matches nothing. Paths that no rule matches,
 * such as `/internal/**` (service-to-service only) and `/actuator/**`, are never forwarded.
 */

export type ServiceName = 'identity' | 'clinical' | 'messaging' | 'images' | 'search'

/** Local development ports of the services (docs/architecture.md §8). */
export const DEFAULT_SERVICE_URLS: Readonly<Record<ServiceName, string>> = {
  identity: 'http://localhost:8091',
  clinical: 'http://localhost:8092',
  messaging: 'http://localhost:8093',
  images: 'http://localhost:3000',
  search: 'http://localhost:8094',
}

export const API_ROUTES: ReadonlyArray<{ readonly prefix: string; readonly service: ServiceName }> = [
  { prefix: '/api/auth', service: 'identity' },
  { prefix: '/api/journal-access', service: 'identity' },
  { prefix: '/api/journal-access-requests', service: 'identity' },
  { prefix: '/api/health', service: 'identity' },
  { prefix: '/api/patients', service: 'clinical' },
  { prefix: '/api/practitioners', service: 'clinical' },
  { prefix: '/api/organizations', service: 'clinical' },
  { prefix: '/api/messages', service: 'messaging' },
  { prefix: '/api/images', service: 'images' },
  { prefix: '/api/search', service: 'search' },
]

/** The Vite proxy key for a prefix: a regular expression (Vite treats keys starting with ^ as one) for whole segments. */
export function proxyKey(prefix: string): string {
  return `^${prefix.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')}(?:[/?#]|$)`
}

/** The service a request URL (path and query) is forwarded to, or null if MediPortal never forwards it. */
export function serviceFor(url: string): ServiceName | null {
  const route = API_ROUTES.find(({ prefix }) => new RegExp(proxyKey(prefix)).test(url))
  return route ? route.service : null
}

/**
 * The proxy table for `server.proxy` and `preview.proxy`. Blank or missing overrides fall back to the local ports.
 * The Host and Authorization headers are passed through unchanged.
 */
export function apiProxy(overrides: Partial<Record<ServiceName, string | undefined>> = {}): Record<string, ProxyOptions> {
  const target = (service: ServiceName) => overrides[service]?.trim() || DEFAULT_SERVICE_URLS[service]
  return Object.fromEntries(API_ROUTES.map(({ prefix, service }) =>
    [proxyKey(prefix), { target: target(service), changeOrigin: false, xfwd: true }]))
}
