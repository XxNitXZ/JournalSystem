-- Passwords belong to Keycloak (NIT-1021). The old login that used these BCrypt hashes is gone, and Keycloak never got
-- them: moved accounts got a new password (k8s/move-accounts-to-keycloak.mjs). This can't be undone; the accounts, their
-- journal links and messages are not affected.

ALTER TABLE users DROP COLUMN password_hash;
