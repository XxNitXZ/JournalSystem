package com.medinexus.medicore.security.jwt;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;

import org.springframework.security.oauth2.jose.jws.MacAlgorithm;
import org.springframework.security.oauth2.jwt.JwsHeader;
import org.springframework.security.oauth2.jwt.JwtClaimsSet;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.JwtEncoderParameters;

/**
 * Real tokens for tests: users' from a {@link FakeKeycloak} that all tests in the JVM share, and services' signed with
 * the test-only key from config/application.properties. A Spring test that signs users in must point the service at that
 * Keycloak's keys: {@code registry.add("medinexus.keycloak.jwk-set-uri", TestTokens::keysUrl)}.
 */
public final class TestTokens {

    /** Same value as src/test/resources/config/application.properties. */
    public static final String SECRET = "test-only-jwt-secret-for-medicore-unit-tests-0123456789";

    private static final FakeKeycloak KEYCLOAK = new FakeKeycloak();

    private TestTokens() {
    }

    public static JwtProperties properties() {
        return new JwtProperties(SECRET, Duration.ofSeconds(60), "medicore");
    }

    /** The decoder every service uses, with the shared Keycloak's keys. */
    public static JwtDecoder decoder() {
        return decoder(keysUrl());
    }

    public static JwtDecoder decoder(String keysUrl) {
        return new JwtSecurityConfig().jwtDecoder(properties(),
                new KeycloakProperties(FakeKeycloak.ISSUER, keysUrl, FakeKeycloak.AUDIENCE));
    }

    public static String keysUrl() {
        return KEYCLOAK.keysUrl();
    }

    /** A token service that signs with the test key, as of {@code now}. */
    public static JwtTokenService tokens(Instant now) {
        JwtProperties properties = properties();
        return new JwtTokenService(new JwtSecurityConfig().jwtEncoder(properties), properties,
                Clock.fixed(now, ZoneOffset.UTC));
    }

    public static JwtTokenService tokens() {
        return tokens(Instant.now());
    }

    /** A user's access token from the shared Keycloak. */
    public static String userToken(UserClaims user) {
        return userToken(user, Instant.now());
    }

    /** The same, issued at {@code issuedAt} and valid for five minutes from then. */
    public static String userToken(UserClaims user, Instant issuedAt) {
        return KEYCLOAK.token(user, issuedAt);
    }

    /** The {@code Authorization} header of a signed-in user. */
    public static String bearer(UserClaims user) {
        return "Bearer " + userToken(user);
    }

    /** What the old login (removed in NIT-1021) put in its cookie: signed with the shared secret, but a user. */
    public static String oldLoginToken(UserClaims user) {
        Instant now = Instant.now();
        var claims = JwtClaimsSet.builder().issuer("medicore")
                .subject(user.accountId().toString()).issuedAt(now).expiresAt(now.plusSeconds(600))
                .claim("typ", "user").claim("role", user.role().name()).claim("email", user.email()).build();
        var header = JwsHeader.with(MacAlgorithm.HS256).build();
        return new JwtSecurityConfig().jwtEncoder(properties())
                .encode(JwtEncoderParameters.from(header, claims))
                .getTokenValue();
    }
}
