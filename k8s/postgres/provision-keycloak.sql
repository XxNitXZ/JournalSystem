-- Keycloak's own database `keycloak` and its user `keycloak_svc` (NIT-978), in the same PostgreSQL as MediCore.
--
-- A database of its own rather than a schema: Keycloak creates and upgrades its own tables, and other services must
-- not be able to read its password hashes. Safe to run any number of times; it touches nothing else, and an existing
-- keycloak_svc keeps its password.
--
-- Run as the database owner (`medinexus`), with the password in the environment variable KEYCLOAK_DB_PASSWORD (never
-- on the command line): k8s/deploy.sh / deploy.ps1, and on a first start k8s/postgres/10-init-schemas.sh.

\set ON_ERROR_STOP on
SET client_min_messages = warning;

\getenv keycloak_password KEYCLOAK_DB_PASSWORD
\if :{?keycloak_password}
\else
DO $$ BEGIN RAISE EXCEPTION 'KEYCLOAK_DB_PASSWORD is not set'; END $$;
\endif
SELECT btrim(:'keycloak_password') = '' AS keycloak_password_empty \gset
\if :keycloak_password_empty
DO $$ BEGIN RAISE EXCEPTION 'KEYCLOAK_DB_PASSWORD is empty'; END $$;
\endif

-- \gexec runs each returned row as a statement, so nothing runs when the user or database already exists.
-- (CREATE DATABASE can't run inside a DO block.)
SELECT format('CREATE ROLE keycloak_svc LOGIN PASSWORD %L', :'keycloak_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'keycloak_svc') \gexec
\unset keycloak_password

SELECT 'CREATE DATABASE keycloak OWNER keycloak_svc'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'keycloak') \gexec

-- By default every user may connect to every database. Only keycloak_svc (the owner) may connect to this one.
REVOKE CONNECT, TEMPORARY ON DATABASE keycloak FROM PUBLIC;

\echo 'provision-keycloak.sql: database keycloak ready'
