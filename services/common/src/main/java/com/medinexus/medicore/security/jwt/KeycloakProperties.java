package com.medinexus.medicore.security.jwt;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;

/**
 * Where user tokens from Keycloak come from (NIT-981, docs/architecture.md §9). Nothing here is secret.
 *
 * @param issuer    required {@code iss}: the realm's address as the browser sees it (env {@code KEYCLOAK_ISSUER})
 * @param jwkSetUri where this service fetches Keycloak's public keys (env {@code KEYCLOAK_JWKS_URL}). In the cluster
 *                  that is not the issuer's address, because {@code localhost} inside a pod is the pod itself.
 *                  Default: the issuer's own address.
 * @param audience  required in {@code aud}: the token was made for MediCore's API
 */
@ConfigurationProperties("medinexus.keycloak")
public record KeycloakProperties(
        @DefaultValue("http://localhost/auth/realms/medicore") String issuer,
        String jwkSetUri,
        @DefaultValue("medicore-api") String audience) {

    public KeycloakProperties {
        if (issuer == null || issuer.isBlank() || audience == null || audience.isBlank()) {
            throw new IllegalArgumentException("medinexus.keycloak.issuer and audience must not be empty");
        }
        if (jwkSetUri == null || jwkSetUri.isBlank()) jwkSetUri = issuer + "/protocol/openid-connect/certs";
    }
}
