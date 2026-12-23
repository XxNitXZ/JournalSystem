package com.medinexus.medicore.search.security;

import java.util.Set;

import org.eclipse.microprofile.config.inject.ConfigProperty;
import org.eclipse.microprofile.jwt.JsonWebToken;

import io.quarkus.security.AuthenticationFailedException;
import io.quarkus.security.identity.AuthenticationRequestContext;
import io.quarkus.security.identity.SecurityIdentity;
import io.quarkus.security.identity.SecurityIdentityAugmentor;
import io.smallrye.mutiny.Uni;
import jakarta.enterprise.context.ApplicationScoped;
import jakarta.json.JsonString;

/**
 * Rejects a correctly signed token whose claims don't have the shape MediCore writes, the same rules as common's
 * MediCoreClaimsValidator: a user token has {@code typ=user}, a positive numeric {@code sub}, a user role and an
 * {@code email}; a service token has {@code typ=service}, {@code role=SERVICE} and a service name as {@code sub}.
 * Anything else gives 401, like a forged token.
 *
 * <p>Keycloak's tokens have other claims, which {@link KeycloakTokens} has already checked.
 *
 * <p>smallrye-jwt has already checked the signature, issuer and expiry when this runs. An augmentor is part of
 * authentication, so a failure here is an authentication failure (401), not a missing permission (403).
 */
@ApplicationScoped
public class MediCoreClaimsCheck implements SecurityIdentityAugmentor {

    static final Set<String> USER_ROLES = Set.of("PATIENT", "DOCTOR", "STAFF");

    private final String keycloakIssuer;

    public MediCoreClaimsCheck(@ConfigProperty(name = "medicore.keycloak.issuer") String keycloakIssuer) {
        this.keycloakIssuer = keycloakIssuer;
    }

    @Override
    public Uni<SecurityIdentity> augment(SecurityIdentity identity, AuthenticationRequestContext context) {
        if (identity.isAnonymous() || !(identity.getPrincipal() instanceof JsonWebToken token)) {
            return Uni.createFrom().item(identity);
        }
        // The issuer was verified together with the signature, so it can be trusted here.
        return keycloakIssuer.equals(token.getIssuer()) || hasMediCoreShape(token)
                ? Uni.createFrom().item(identity)
                : Uni.createFrom().failure(new AuthenticationFailedException("Unexpected token claims"));
    }

    static boolean hasMediCoreShape(JsonWebToken token) {
        String type = text(token, "typ");
        String subject = token.getSubject();
        String role = text(token, "role");
        if (subject == null || role == null || token.getExpirationTime() <= 0) {
            return false;
        }
        if ("user".equals(type)) {
            return isAccountId(subject) && USER_ROLES.contains(role) && text(token, "email") != null;
        }
        if ("service".equals(type)) {
            return "SERVICE".equals(role) && subject.matches("[a-z][a-z0-9-]{0,31}");
        }
        return false;
    }

    /** A claim as plain text; null if it's missing or not a string. */
    private static String text(JsonWebToken token, String claim) {
        Object value = token.getClaim(claim);
        if (value instanceof JsonString json) {
            return json.getString();
        }
        return value instanceof String s ? s : null;
    }

    private static boolean isAccountId(String subject) {
        try {
            return Long.parseLong(subject) > 0;
        } catch (NumberFormatException notNumeric) {
            return false;
        }
    }
}
