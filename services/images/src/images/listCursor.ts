// The `cursor` of GET /api/images (NIT-344): an opaque string that a client gets as `nextCursor` and sends back
// unchanged for the next page. Inside it is the position of the last image of the previous page (base64url JSON),
// but clients must not build or read it. Anything that is not exactly such a value is rejected (400 CURSOR_INVALID)
// before it reaches the database.
import type { ListPosition } from './imageRepository.ts'

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3})\d{3}Z$/
const BASE64URL = /^[A-Za-z0-9_-]{1,256}$/

export function encodeCursor(position: ListPosition): string {
  return Buffer.from(JSON.stringify({ t: position.createdAt, id: position.id }), 'utf8').toString('base64url')
}

/** The position in a cursor, or null if the cursor is not one this service issued in a valid form. */
export function decodeCursor(cursor: string): ListPosition | null {
  if (!BASE64URL.test(cursor)) return null
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { t, id, ...rest } = value as Record<string, unknown>
  if (Object.keys(rest).length > 0 || typeof t !== 'string' || typeof id !== 'string' || !UUID.test(id)) return null
  // A real instant: "2026-02-30" or hour 25 would otherwise be an error in PostgreSQL.
  const millis = TIMESTAMP.exec(t)?.[1]
  if (millis === undefined) return null
  const date = new Date(`${millis}Z`)
  if (Number.isNaN(date.getTime()) || date.toISOString() !== `${millis}Z`) return null
  return { createdAt: t, id: id.toLowerCase() }
}
