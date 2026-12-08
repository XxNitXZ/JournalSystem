-- MediCore Images service (NIT-342): the `images` schema and its database user `images_svc`, like the three
-- schemas of init-schemas.sql (NIT-324) and with the same rules: the user owns its schema only, has no rights on
-- other schemas or on `public`, and cannot create schemas. docs/architecture.md §7.
--
-- A separate script, so it can be added to a database that already exists without touching anything else:
-- it creates or updates `images_svc` and `images` only, and never drops, renames or changes other roles, schemas
-- or data. Safe to run any number of times: on a database that is already provisioned it changes nothing.
--
-- Credentials are preserved: an existing `images_svc` keeps its password. IMAGES_DB_PASSWORD is used when the user
-- is created, and to replace an existing password only when IMAGES_DB_PASSWORD_RESET=1 is set as well (the
-- provision-images scripts: -ResetPassword / --reset-password). The last line of output says which happened.
--
-- Run as the database owner (`medinexus`), with the password in the environment variable IMAGES_DB_PASSWORD (never
-- on the command line, where it would be visible in the process list):
--
--   local Docker:  infrastructure/database/provision-images.ps1 / provision-images.sh
--   Kubernetes:    k8s/deploy.ps1 / deploy.sh (step "Provision database"), and on a first start
--                  k8s/postgres/10-init-schemas.sh
--
-- k8s/postgres/provision-images.sql is an identical copy (kustomize can only read files inside k8s/). Change both,
-- and check with:
--   diff infrastructure/database/provision-images.sql k8s/postgres/provision-images.sql

\set ON_ERROR_STOP on
-- Only warnings and errors: no NOTICE for objects that already exist (CREATE ... IF NOT EXISTS).
SET client_min_messages = warning;

-- psql 15+: read the password from the environment into a psql variable.
\getenv images_password IMAGES_DB_PASSWORD
\if :{?images_password}
\else
DO $$ BEGIN RAISE EXCEPTION 'IMAGES_DB_PASSWORD is not set'; END $$;
\endif

\getenv images_password_reset IMAGES_DB_PASSWORD_RESET
\if :{?images_password_reset}
\else
\set images_password_reset ''
\endif

-- psql only substitutes :'var' outside dollar-quoted blocks, so the values reach the DO block through session
-- settings (cleared again at the end). The SELECT's output is not shown.
\o /dev/null
SELECT set_config('medicore.images_password', :'images_password', false),
       set_config('medicore.images_password_reset', :'images_password_reset', false),
       set_config('medicore.images_outcome', '', false);
\o
\unset images_password

DO $$
DECLARE
    password text := current_setting('medicore.images_password');
    reset boolean := current_setting('medicore.images_password_reset') = '1';
    outcome text;
BEGIN
    IF password IS NULL OR btrim(password) = '' THEN
        RAISE EXCEPTION 'IMAGES_DB_PASSWORD is empty';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'images_svc') THEN
        EXECUTE format('CREATE ROLE images_svc LOGIN PASSWORD %L', password);
        outcome := 'images_svc created';
    ELSIF reset THEN
        EXECUTE format('ALTER ROLE images_svc LOGIN PASSWORD %L', password);
        outcome := 'password of images_svc replaced (IMAGES_DB_PASSWORD_RESET=1)';
    ELSE
        -- The existing password is kept; only a missing LOGIN right is restored.
        IF NOT (SELECT rolcanlogin FROM pg_roles WHERE rolname = 'images_svc') THEN
            ALTER ROLE images_svc LOGIN;
        END IF;
        outcome := 'images_svc exists, password kept';
    END IF;
    PERFORM set_config('medicore.images_outcome', outcome, false);

    -- The service user owns its schema, so the service's own migrations can create tables there.
    CREATE SCHEMA IF NOT EXISTS images AUTHORIZATION images_svc;
    ALTER SCHEMA images OWNER TO images_svc;

    -- Unqualified table names resolve to the service's own schema.
    ALTER ROLE images_svc SET search_path = images;

    -- It may connect to the database; it has no CREATE right on the database, so it can't add schemas.
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO images_svc', current_database());
END
$$;

\o /dev/null
SELECT set_config('medicore.images_password', '', false), current_setting('medicore.images_outcome') AS images_outcome
\gset
\o
\echo 'provision-images.sql: images schema ready;' :images_outcome
