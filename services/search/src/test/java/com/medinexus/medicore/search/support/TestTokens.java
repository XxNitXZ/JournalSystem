package com.medinexus.medicore.search.support;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;

import org.jose4j.jwk.JsonWebKey.OutputControlLevel;
import org.jose4j.jwk.JsonWebKeySet;
import org.jose4j.jwk.PublicJsonWebKey;
import org.jose4j.jwk.RsaJsonWebKey;
import org.jose4j.jwk.RsaJwkGenerator;
import org.jose4j.jws.JsonWebSignature;
import org.jose4j.jwt.JwtClaims;
import org.jose4j.lang.JoseException;

import io.smallrye.jwt.build.Jwt;
import io.smallrye.jwt.build.JwtClaimsBuilder;

/**
 * Tokens for the tests (docs/architecture.md §9): users' tokens as Keycloak makes them, signed with a key made for each
 * run that {@link FakeFhirServer} publishes, and MediCore's own service tokens, signed with the test-only secret from
 * application.properties ({@code %test.medicore.jwt.secret}).
 */
public final class TestTokens {

    public static final String ISSUER = "http://localhost/auth/realms/medicore";
    public static final String OTHER_SECRET = "a-different-secret-that-is-also-32-bytes-long";
    private static final String SECRET = "test-only-search-jwt-secret-0123456789abcdef";
    private static final RsaJsonWebKey KEY = keyOfThisRun();

    private TestTokens() {
    }

    /**
     * Quarkus may load this class twice (for the test resource and for the tests); both must use the same key, so it is
     * passed on in a system property of the test process.
     */
    private static RsaJsonWebKey keyOfThisRun() {
        synchronized (System.getProperties()) {
            String existing = System.getProperty("test.keycloak.key");
            try {
                if (existing != null) {
                    return (RsaJsonWebKey) PublicJsonWebKey.Factory.newPublicJwk(existing);
                }
                RsaJsonWebKey key = newKey("key-1");
                System.setProperty("test.keycloak.key", key.toJson(OutputControlLevel.INCLUDE_PRIVATE));
                return key;
            } catch (JoseException failure) {
                throw new IllegalStateException(failure);
            }
        }
    }

    public static RsaJsonWebKey newKey(String id) {
        try {
            RsaJsonWebKey key = RsaJwkGenerator.generateJwk(2048);
            key.setKeyId(id);
            return key;
        } catch (JoseException failure) {
            throw new IllegalStateException(failure);
        }
    }

    /** What Keycloak publishes: the public key only. */
    static String publishedKeys() {
        return new JsonWebKeySet(KEY).toJson();
    }

    public static byte[] publicKeyBytes() {
        return KEY.getPublicKey().getEncoded();
    }

    /** A valid access token of a signed-in user. */
    public static String user(String role) {
        return user(role, claims -> { });
    }

    /** The same, with changed claims. */
    public static String user(String role, Consumer<JwtClaims> change) {
        return sign(userClaims(role, change), KEY);
    }

    public static JwtClaims userClaims(String role, Consumer<JwtClaims> change) {
        JwtClaims claims = new JwtClaims();
        claims.setIssuer(ISSUER);
        claims.setAudience("medicore-api");
        claims.setSubject("e14557b0-5115-4417-a726-125675dbc6ef");
        claims.setIssuedAtToNow();
        claims.setExpirationTimeMinutesInTheFuture(5);
        claims.setClaim("typ", "Bearer");
        claims.setClaim("realm_access", Map.of("roles", List.of(role)));
        claims.setClaim("email", "anna@example.test");
        claims.setClaim("account_id", "42");
        change.accept(claims);
        return claims;
    }

    public static String sign(JwtClaims claims, RsaJsonWebKey key) {
        JsonWebSignature token = new JsonWebSignature();
        token.setPayload(claims.toJson());
        token.setKey(key.getPrivateKey());
        token.setKeyIdHeaderValue(key.getKeyId());
        token.setHeader("typ", "JWT");
        token.setAlgorithmHeaderValue("RS256");
        return serialize(token);
    }

    public static String serialize(JsonWebSignature token) {
        try {
            return token.getCompactSerialization();
        } catch (JoseException failure) {
            throw new IllegalStateException(failure);
        }
    }

    /** The claims of JwtTokenService.serviceToken("clinical"); tests change single claims to make it invalid. */
    public static JwtClaimsBuilder serviceClaims() {
        Instant now = Instant.now();
        return Jwt.claims().issuer("medicore").subject("clinical").claim("typ", "service").claim("role", "SERVICE")
                .issuedAt(now).expiresAt(now.plusSeconds(60));
    }

    public static String service() {
        return sign(serviceClaims());
    }

    /** A token as the old login made it, signed with the real secret: no longer accepted (NIT-1021). */
    public static JwtClaimsBuilder oldLoginClaims(String role) {
        Instant now = Instant.now();
        return Jwt.claims().issuer("medicore").subject("42").claim("typ", "user").claim("role", role)
                .claim("email", "doctor@example.test").issuedAt(now).expiresAt(now.plusSeconds(1800));
    }

    public static String sign(JwtClaimsBuilder claims) {
        return claims.signWithSecret(SECRET);
    }
}
