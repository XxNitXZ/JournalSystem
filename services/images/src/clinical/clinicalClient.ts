// Calls Clinical's internal API (NIT-341), following services/common ServiceClients and GlobalExceptionHandler:
//
// - A fresh 60-second service token (sub=images) as `Authorization: Bearer` on every call.
// - 3 s to connect, 10 s for the answer (docs/architecture.md §10). No retries: the caller decides.
// - Unreachable or too slow -> 503; any other answer than the expected ones -> 502; 404 is a normal result.
//
// C5: GET /internal/patients/{id}/exists -> 204 (registered in MediCore and present in FHIR) or 404.
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { IncomingMessage } from 'node:http'
import { HttpError } from '../errors.ts'
import { signServiceToken } from '../auth/tokens.ts'

export interface PatientDirectory {
  /** True if the patient exists, false for 404. Throws HttpError(503 or 502) when Clinical can't answer properly. */
  patientExists(patientId: string): Promise<boolean>
}

export interface ClinicalClientOptions {
  baseUrl: string
  serviceName: string
  jwtSecret: Uint8Array
  connectTimeoutMs: number
  responseTimeoutMs: number
}

type Outcome = { status: number } | { failure: 'unavailable' }

export class ClinicalClient implements PatientDirectory {
  private readonly options: ClinicalClientOptions

  constructor(options: ClinicalClientOptions) {
    this.options = options
  }

  async patientExists(patientId: string): Promise<boolean> {
    const token = await signServiceToken(this.options.serviceName, this.options.jwtSecret)
    const outcome = await this.get(`/internal/patients/${encodeURIComponent(patientId)}/exists`, token)
    if ('failure' in outcome) throw new HttpError(503)
    if (outcome.status === 204) return true
    if (outcome.status === 404) return false
    throw new HttpError(502)
  }

  /** One GET; the body is read and discarded (C5 answers carry none that matters). */
  private get(path: string, token: string): Promise<Outcome> {
    const { baseUrl, connectTimeoutMs, responseTimeoutMs } = this.options
    const url = new URL(path, baseUrl + '/')
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest
    return new Promise((resolve) => {
      let settled = false
      const timers: { connect?: NodeJS.Timeout; response?: NodeJS.Timeout } = {}
      const finish = (outcome: Outcome) => {
        if (settled) return
        settled = true
        clearTimeout(timers.connect)
        clearTimeout(timers.response)
        resolve(outcome)
      }
      const req = send(url, {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
        agent: false,
      }, (res: IncomingMessage) => {
        res.resume()
        res.on('end', () => finish({ status: res.statusCode ?? 0 }))
        res.on('error', () => finish({ failure: 'unavailable' }))
      })
      // Connect timeout: until the TCP connection is up. Response timeout: from then until the whole answer is read.
      timers.connect = setTimeout(() => { req.destroy(); finish({ failure: 'unavailable' }) }, connectTimeoutMs)
      req.on('socket', (socket) => {
        socket.once('connect', () => {
          clearTimeout(timers.connect)
          timers.response = setTimeout(() => { req.destroy(); finish({ failure: 'unavailable' }) }, responseTimeoutMs)
        })
      })
      req.on('error', () => finish({ failure: 'unavailable' }))
      req.end()
    })
  }
}
