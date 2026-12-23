package com.medinexus.medicore.search.security;

import java.time.InstantSource;
import java.util.List;
import java.util.Map;

import org.eclipse.microprofile.config.inject.ConfigProperty;
import org.jose4j.http.Get;
import org.jose4j.jwa.AlgorithmConstraints;
import org.jose4j.jwa.AlgorithmConstraints.ConstraintType;
import org.jose4j.jws.AlgorithmIdentifiers;
import org.jose4j.jwt.JwtClaims;
import org.jose4j.jwt.consumer.InvalidJwtException;
import org.jose4j.jwt.consumer.JwtConsumer;
import org.jose4j.jwt.consumer.JwtConsumerBuilder;

import io.smallrye.jwt.auth.principal.DefaultJWTCallerPrincipal;
import io.smallrye.jwt.auth.principal.DefaultJWTCallerPrincipalFactory;
import io.smallrye.jwt.auth.principal.JWTAuthContextInfo;
import io.smallrye.jwt.auth.principal.JWTCallerPrincipal;
import io.smallrye.jwt.auth.principal.JWTCallerPrincipalFactory;
import io.smallrye.jwt.auth.principal.ParseException;
import jakarta.annotation.Priority;
import jakarta.enterprise.context.ApplicationScoped;
import jakarta.enterprise.inject.Alternative;

/**
 * Turns a request's token into its principal: Keycloak's tokens here, MediCore's own (login cookie until MediPortal has
 * switched, service tokens until NIT-1005) with smallrye-jwt and {@link JwtVerification} as before. smallrye-jwt can
 * only be configured for one issuer; this factory is its extension point for more (NIT-985, NIT-1019).
 *
 * <p>The rules for a Keycloak token are those of {@code KeycloakClaimsConverter} in services/common: RS256 with
 * Keycloak's public keys, issuer, audience, expiry (60 s skew), {@code typ=Bearer}, an {@code email}, exactly one
 * MediCore role in {@code realm_access.roles}, and a valid {@code account_id}. {@code sub} is never used as the account.
 *
 * <p>The unverified {@code iss} only chooses the check. Each check uses its own key and algorithm and requires its own
 * issuer, so naming another issuer never gives a weaker one.
 */
@Alternative
@Priority(1)
@ApplicationScoped
public class KeycloakTokens extends JWTCallerPrincipalFactory {

    private final String issuer;
    private final JwtConsumer keycloak;
    private final JwtConsumer unverified = new JwtConsumerBuilder().setSkipAllValidators().setDisableRequireSignature()
            .setSkipSignatureVerification().build();
    private final JWTCallerPrincipalFactory medicore = new DefaultJWTCallerPrincipalFactory();

    public KeycloakTokens(@ConfigProperty(name = "medicore.keycloak.issuer") String issuer,
                          @ConfigProperty(name = "medicore.keycloak.jwks-url") String jwksUrl,
                          @ConfigProperty(name = "medicore.keycloak.audience") String audience) {
        this.issuer = issuer;
        this.keycloak = new JwtConsumerBuilder()
                .setVerificationKeyResolver(keys(jwksUrl))
                .setJwsAlgorithmConstraints(new AlgorithmConstraints(ConstraintType.PERMIT, AlgorithmIdentifiers.RSA_USING_SHA256))
                .setExpectedIssuer(issuer)
                .setExpectedAudience(audience)
                .setRequireExpirationTime()
                .setAllowedClockSkewInSeconds(JwtVerification.CLOCK_SKEW_SECONDS)
                .build();
    }

    private static KeycloakKeys keys(String url) {
        Get http = new Get();
        http.setConnectTimeout(2_000);
        http.setReadTimeout(3_000);
        http.setRetries(0);
        return new KeycloakKeys(url, http, InstantSource.system());
    }

    @Override
    public JWTCallerPrincipal parse(String token, JWTAuthContextInfo medicoreRules) throws ParseException {
        return isFromKeycloak(token) ? keycloakUser(token) : medicore.parse(token, medicoreRules);
    }

    private boolean isFromKeycloak(String token) throws ParseException {
        try {
            return issuer.equals(unverified.processToClaims(token).getClaimValue("iss"));
        } catch (InvalidJwtException malformed) {
            throw new ParseException("Malformed token", malformed);
        }
    }

    private JWTCallerPrincipal keycloakUser(String token) throws ParseException {
        JwtClaims claims;
        try {
            claims = keycloak.processToClaims(token);
        } catch (InvalidJwtException invalid) {
            throw new ParseException("The Keycloak token is invalid", invalid);
        }
        String role = role(claims.getClaimValue("realm_access"));
        if (!"Bearer".equals(claims.getClaimValue("typ")) || role == null
                || !isAccountId(claims.getClaimValue("account_id"))
                || !(claims.getClaimValue("email") instanceof String email) || email.isBlank()) {
            throw new ParseException("Unexpected token claims");
        }
        // Where smallrye-jwt expects the roles (for @RolesAllowed) and the token itself.
        claims.setClaim("groups", List.of(role));
        claims.setClaim("raw_token", token);
        return new DefaultJWTCallerPrincipal(claims);
    }

    /** The user's MediCore role; null for none or several (an account has exactly one). */
    private static String role(Object realmAccess) {
        if (!(realmAccess instanceof Map<?, ?> access) || !(access.get("roles") instanceof List<?> names)) {
            return null;
        }
        List<String> roles = MediCoreClaimsCheck.USER_ROLES.stream().filter(names::contains).toList();
        return roles.size() == 1 ? roles.getFirst() : null;
    }

    /** Digits only, no sign or leading zero, within a long. */
    private static boolean isAccountId(Object value) {
        if (!(value instanceof String id) || !id.matches("[1-9][0-9]{0,18}")) {
            return false;
        }
        try {
            Long.parseLong(id);
            return true;
        } catch (NumberFormatException tooLarge) {
            return false;
        }
    }
}
