// Health endpoints for the Kubernetes probes (NIT-341), like Spring Boot's actuator groups. Not routed by the
// Ingress (docs/architecture.md §8): the probes call the pod directly.
//
//   GET /health/live   UP while the process answers. Depends on nothing outside the process, so a database or
//                      Clinical outage never makes Kubernetes restart the pod.
//   GET /health/ready  UP once the migrations have run and the database answers; otherwise 503 DOWN, and the
//                      Service sends no traffic to the pod.
//   GET /health        the overall state, the same as readiness.
import type { FastifyInstance, FastifyReply } from 'fastify'

export interface HealthOptions {
  /** True when the service can do its work (migrated, database reachable). */
  isReady: () => Promise<boolean>
}

export function healthRoutes(app: FastifyInstance, options: HealthOptions): void {
  const readiness = async (_request: unknown, reply: FastifyReply) => {
    const up = await options.isReady().catch(() => false)
    return reply.code(up ? 200 : 503).send({ status: up ? 'UP' : 'DOWN' })
  }
  // The probes call these every few seconds: only warnings and errors are logged for them, not every request.
  const quiet = { logLevel: 'warn' as const }
  app.get('/health/live', quiet, () => ({ status: 'UP' }))
  app.get('/health/ready', quiet, readiness)
  app.get('/health', quiet, readiness)
}
