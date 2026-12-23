// Names and addresses of our cbhcloud Deployments, shared by the scripts in this folder. A Deployment's name is also its
// public address, and must be unique on the whole of cbhcloud.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const publicUrl = (name) => `https://${name}.app.cloud.cbh.kth.se`

export const POSTGRES_NAME = 'medicore-postgres'
export const KEYCLOAK_NAME = 'medicore-keycloak'
export const PORTAL_NAME = 'medicore'

/** Keycloak as the browser sees it; every token's issuer starts with it. */
export const KEYCLOAK_URL = `${publicUrl(KEYCLOAK_NAME)}/auth`
export const PORTAL_URL = publicUrl(PORTAL_NAME)
export const ADMIN_USER = 'admin'

export const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
export const GENERATED = join(REPO, 'cloud/generated')

/** Reads KEY=value lines. */
export const readEnv = (file) => Object.fromEntries(readFileSync(file, 'utf8').split(/\r?\n/)
  .filter((line) => /^\w+=/.test(line)).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
