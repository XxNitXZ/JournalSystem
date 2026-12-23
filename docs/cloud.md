# MediCore on cbhcloud

How PostgreSQL (NIT-991) and Keycloak (NIT-1089) run on [cbhcloud](https://cloud.cbh.kth.se). The application services
follow in EPIC-05. All Deployments belong to one owner, because cbhcloud only lets one owner's Deployments reach each other.

| Deployment | Visibility | Address |
|---|---|---|
| `medicore-postgres` | Private | `medicore-postgres:5432`, only for our other Deployments |
| `medicore-keycloak` | Public | `https://medicore-keycloak.app.cloud.cbh.kth.se/auth` |
| `medicore` (MediPortal, NIT-1014) | Public | `https://medicore.app.cloud.cbh.kth.se` |

The names are in [cloud/settings.mjs](../cloud/settings.mjs). They must be unique on the whole of cbhcloud.

> **Never press Restart on `medicore-postgres`, and never change its settings while it runs.** cbhcloud starts the new
> container before it stops the old one, so two PostgreSQL servers would write to the same files, which can destroy the
> database. Always stop it first, as below. Never set its Replicas higher than 1.

**Stopping and starting** (Deployment page → **Specs** → **Edit**):

- **Stop:** set Replicas to 0. PostgreSQL has stopped when `postmaster.pid` is gone from
  `/medicore/postgres-data/18/docker` in Manage storage. Never delete that file by hand.
- **Start:** set Replicas to 1 **and change RAM one step in the same save** (the slider moves in steps of 0.2, for
  example 0.7 → 0.9, next time back to 0.7). Not below 0.5 for PostgreSQL or 1.3 for Keycloak.
  Without that the Deployment stays Disabled, a [known bug in cbhcloud](https://github.com/kthcloud/go-deploy/issues/683).
  Once PostgreSQL runs, leave the new value: changing it back is a change while it runs.

**Verified (2026-12-23)** on cbhcloud: `verify-keycloak.mjs` 16/16, and `--after-restart` 3/3 after both were stopped and
started.

## 1. Prepare the files

**If the Deployments exist already**, for example on a second computer, first put the shared `secrets.env` in
`cloud/generated/`. New passwords would not match the ones PostgreSQL and Keycloak were started with.

```bash
node cloud/prepare.mjs
```

This writes to `cloud/generated/`, which Git ignores because it holds passwords:

- `postgres.env` and `keycloak.env`: the environment variables to enter in steps 3 and 4
- `upload/medicore/`: the folder to upload in step 2
- `secrets.env`: all the passwords. **Keep this file.** Running the script again never changes a password in it.

The realm is the local cluster's, except that only MediPortal's cloud address may log in; `localhost` may not.

## 2. Upload the start files

1. Open the cbhcloud dashboard and press **Manage storage**.
2. Drag the folder `cloud/generated/upload/medicore` into the file list. It must end up at the top level, so that
   `/medicore/postgres-start/10-init-schemas.sh` exists.
3. Open `medicore` and create an empty folder `postgres-data` with **New folder**.

No **Manage storage** button? Do step 3 with Replicas 0, open the Deployment, press **Manage storage** there, upload, and
then set Replicas to 1.

The files must be there before PostgreSQL starts: it runs them only once, when its data folder is empty.

## 3. Create PostgreSQL

**Create → Deployment**, with:

| Field | Value |
|---|---|
| Deployment name | `medicore-postgres` |
| Image | `postgres:18` |
| Image start arguments | empty |
| Visibility | **Private** |
| Environment variables | every line of `postgres.env`. Change the `PORT` that is already there to `5432` |
| CPU / RAM / Replicas | `0.4` / `0.7` / `1` |

Persistent storage:

| Name | Path in your app | Path in your kthcloud storage |
|---|---|---|
| `data` | `/var/lib/postgresql` | `/medicore/postgres-data` |
| `start` | `/docker-entrypoint-initdb.d` | `/medicore/postgres-start` |
| `sql` | `/medicore-init` | `/medicore/postgres-sql` |

It worked when the log shows these lines:

```
provision-images.sql: images schema ready; images_svc created
provision-keycloak.sql: database keycloak ready
PostgreSQL init process complete; ready for start up.
database system is ready to accept connections
```

## 4. Create Keycloak

**Create → Deployment**, with:

| Field | Value |
|---|---|
| Deployment name | `medicore-keycloak` |
| Image | `quay.io/keycloak/keycloak:26.8.4` |
| Image start arguments | `start --import-realm` |
| Visibility | **Public** |
| Environment variables | every line of `keycloak.env` (`PORT` stays `8080`) |
| CPU / RAM / Replicas | `0.8` / `1.5` / `1` |

Persistent storage:

| Name | Path in your app | Path in your kthcloud storage |
|---|---|---|
| `realm` | `/opt/keycloak/data/import` | `/medicore/keycloak-realm` |

Then set the **Health check path** on the Deployment's page to `/auth/realms/medicore`. cbhcloud only uses it to show the
status. It worked when the log shows `Realm 'medicore' imported` and `Listening on`.

Keycloak has no data folder of its own: users, passwords and signing keys are in the PostgreSQL database `keycloak`.

## 5. Check it

```bash
node cloud/verify-keycloak.mjs
```

This logs a test user in on the public login page and checks the token, the addresses and the administrator's password.
Expect `0 failed`. Then check that the data survives a restart:

1. Stop `medicore-keycloak`, then `medicore-postgres` (see the top of this page).
2. Start `medicore-postgres`, wait until `postmaster.pid` is back, then start `medicore-keycloak`.
3. When `https://medicore-keycloak.app.cloud.cbh.kth.se/auth/realms/medicore` answers with `{"realm":"medicore"…`:

```bash
node cloud/verify-keycloak.mjs --after-restart
node cloud/verify-keycloak.mjs --cleanup
```

The last command deletes the test user.

**Admin console:** `https://medicore-keycloak.app.cloud.cbh.kth.se/auth/admin`, user `admin`, password
`KEYCLOAK_ADMIN_PASSWORD` in `cloud/generated/secrets.env`. It is reachable from the internet, so keep that password long
and random.

## 6. Settings for the services (EPIC-05)

| Where | Setting |
|---|---|
| The five services | `KEYCLOAK_ISSUER=https://medicore-keycloak.app.cloud.cbh.kth.se/auth/realms/medicore` |
| The five services | `KEYCLOAK_JWKS_URL=http://medicore-keycloak:8080/auth/realms/medicore/protocol/openid-connect/certs` |
| Identity | `KEYCLOAK_URL=http://medicore-keycloak:8080/auth`, and `KEYCLOAK_IDENTITY_SECRET` from `secrets.env` |
| Identity, Clinical, Messaging | `DB_URL=jdbc:postgresql://medicore-postgres:5432/medinexus_db` |
| Images | `PGHOST=medicore-postgres` |
| MediPortal, when its image is built | `VITE_KEYCLOAK_URL=https://medicore-keycloak.app.cloud.cbh.kth.se/auth` |

The database passwords are in `cloud/generated/secrets.env`. Share that file through a password manager, not in Git or chat.

## 7. Troubleshooting

| Problem | Solution |
|---|---|
| `Failed to mount volume …` (exit code 32) | The storage path doesn't exist. Create the folder in Manage storage; cbhcloud tries again by itself within a few minutes |
| The log viewer is empty and says `Retrying` or `Error` | A problem in cbhcloud's viewer, not in ours. PostgreSQL runs when `postmaster.pid` exists; `/medicore/postgres-data/18/docker/base` has two folders with five-digit names when the start scripts are done. Keycloak runs when its realm address answers |
| PostgreSQL's log says `Operation not permitted` or `Permission denied` | The storage refuses the file owner PostgreSQL needs. Stop it (Replicas 0) and don't store anything in it yet |
| PostgreSQL's log doesn't show the two `provision-…` lines | The start files were not there on the first start. With no data worth keeping: Replicas 0, delete `/medicore/postgres-data` in Manage storage, check the uploaded files, Replicas 1 |
| Keycloak's log says `password authentication failed` | `KC_DB_PASSWORD` differs from `KEYCLOAK_DB_PASSWORD` on `medicore-postgres` |
| Keycloak's log says `UnknownHostException: medicore-postgres` | PostgreSQL isn't running, or has another name or owner |
| The realm address answers 404 | The realm wasn't imported: check the start arguments and the storage path |
| A changed realm file has no effect | It is only imported when the realm doesn't exist. Make the change in the admin console as well |
