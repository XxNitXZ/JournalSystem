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
 * Of the tokens signed with MediCore's own secret, accepts only service tokens, the same rules as common's
 * MediCoreClaimsValidator: {@code typ=service}, {@code role=SERVICE} and a service name as {@code sub}. Anything else
 * gives 401, like a forged token, also the user tokens of the old login (NIT-1021).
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
        return keycloakIssuer.equals(token.getIssuer()) || isServiceToken(token)
                ? Uni.createFrom().item(identity)
                : Uni.createFrom().failure(new AuthenticationFailedException("Unexpected token claims"));
    }

    static boolean isServiceToken(JsonWebToken token) {
        String subject = token.getSubject();
        return "service".equals(text(token, "typ")) && "SERVICE".equals(text(token, "role"))
                && subject != null && subject.matches("[a-z][a-z0-9-]{0,31}") && token.getExpirationTime() > 0;
    }

    /** A claim as plain text; null if it's missing or not a string. */
    private static String text(JsonWebToken token, String claim) {
        Object value = token.getClaim(claim);
        if (value instanceof JsonString json) {
            return json.getString();
        }
        return value instanceof String s ? s : null;
    }
}
