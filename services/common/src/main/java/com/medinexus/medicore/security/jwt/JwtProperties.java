package com.medinexus.medicore.security.jwt;

import java.nio.charset.StandardCharsets;
import java.time.Duration;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;

/**
 * Settings for the tokens the services sign for calls to each other (docs/architecture.md §9). Users sign in at Keycloak
 * ({@link KeycloakProperties}).
 *
 * @param secret     HS256 signing key shared by every service (env {@code JWT_SECRET}); at least 32 bytes
 * @param serviceTtl lifetime of a service-to-service token
 * @param issuer     {@code iss} claim written and required on every service token
 */
@ConfigurationProperties("medinexus.jwt")
public record JwtProperties(
        String secret,
        @DefaultValue("60s") Duration serviceTtl,
        @DefaultValue("medicore") String issuer) {

    /** HS256 needs a key of at least 256 bits. */
    static final int MIN_SECRET_BYTES = 32;

    public JwtProperties {
        // Never include the secret itself in the message.
        if (secret == null || secret.isBlank() || secret.getBytes(StandardCharsets.UTF_8).length < MIN_SECRET_BYTES) {
            throw new IllegalArgumentException("medinexus.jwt.secret (env JWT_SECRET) must be set and at least "
                    + MIN_SECRET_BYTES + " bytes long");
        }
        if (serviceTtl.isNegative() || serviceTtl.isZero()) {
            throw new IllegalArgumentException("medinexus.jwt.service-ttl must be positive");
        }
    }

    @Override
    public String toString() {
        return "JwtProperties[secret=<hidden>, serviceTtl=" + serviceTtl + ", issuer=" + issuer + "]";
    }
}
