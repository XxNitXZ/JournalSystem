package com.medinexus.medicore.search.support;

import java.time.Instant;

import io.smallrye.jwt.build.Jwt;
import io.smallrye.jwt.build.JwtClaimsBuilder;

/**
 * Signs test tokens shaped like the ones Identity issues (docs/architecture.md §9), with the test-only key from
 * application.properties ({@code %test.smallrye.jwt.verify.secretkey}).
 */
public final class TestTokens {

    public static final String COOKIE = "medicore_token";
    public static final String SECRET = "test-only-search-jwt-secret-0123456789abcdef";
    public static final String OTHER_SECRET = "a-different-secret-that-is-also-32-bytes-long";

    private TestTokens() {
    }

    /** The claims of a valid user token; tests change single claims to make it invalid. */
    public static JwtClaimsBuilder userClaims(String role) {
        Instant now = Instant.now();
        return Jwt.claims()
                .issuer("medicore")
                .subject("42")
                .claim("typ", "user")
                .claim("role", role)
                .claim("email", "doctor@example.test")
                .issuedAt(now)
                .expiresAt(now.plusSeconds(1800));
    }

    public static String user(String role) {
        return sign(userClaims(role));
    }

    /** A service token, as JwtTokenService.serviceToken("clinical") makes it. */
    public static String service() {
        Instant now = Instant.now();
        return sign(Jwt.claims().issuer("medicore").subject("clinical").claim("typ", "service").claim("role", "SERVICE")
                .issuedAt(now).expiresAt(now.plusSeconds(60)));
    }

    public static String sign(JwtClaimsBuilder claims) {
        return claims.signWithSecret(SECRET);
    }
}
