package com.medinexus.medicore.security.jwt;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Date;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;

import com.nimbusds.jose.JOSEException;
import com.nimbusds.jose.JOSEObjectType;
import com.nimbusds.jose.JWSAlgorithm;
import com.nimbusds.jose.JWSHeader;
import com.nimbusds.jose.crypto.RSASSASigner;
import com.nimbusds.jose.jwk.JWKSet;
import com.nimbusds.jose.jwk.RSAKey;
import com.nimbusds.jose.jwk.gen.RSAKeyGenerator;
import com.nimbusds.jwt.JWTClaimsSet;
import com.nimbusds.jwt.SignedJWT;
import com.sun.net.httpserver.HttpServer;

/**
 * Stands in for Keycloak in tests (NIT-981): publishes a public key over HTTP and signs access tokens shaped like the
 * realm {@code medicore}'s (k8s/keycloak/medicore-realm.json). The keys are made for each run.
 */
public final class FakeKeycloak implements AutoCloseable {

    public static final String ISSUER = "http://localhost/auth/realms/medicore";
    public static final String AUDIENCE = "medicore-api";

    private final HttpServer server;
    private final AtomicInteger requests = new AtomicInteger();
    private volatile RSAKey key = newKey("key-1");
    private volatile boolean down;

    public FakeKeycloak() {
        try {
            server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        } catch (IOException failure) {
            throw new UncheckedIOException(failure);
        }
        server.createContext("/certs", exchange -> {
            requests.incrementAndGet();
            byte[] body = new JWKSet(key.toPublicJWK()).toString().getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(down ? 503 : 200, down ? -1 : body.length);
            if (!down) exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.start();
    }

    /** The value for {@code medinexus.keycloak.jwk-set-uri}. */
    public String keysUrl() {
        return "http://localhost:" + server.getAddress().getPort() + "/certs";
    }

    public int keyRequests() {
        return requests.get();
    }

    public void setDown(boolean down) {
        this.down = down;
    }

    public void rotateKey(String keyId) {
        key = newKey(keyId);
    }

    public RSAKey key() {
        return key;
    }

    public static RSAKey newKey(String keyId) {
        try {
            return new RSAKeyGenerator(2048).keyID(keyId).generate();
        } catch (JOSEException failure) {
            throw new IllegalStateException(failure);
        }
    }

    /** A valid access token of a user with this role and {@code account_id}. */
    public String token(String role, long accountId) {
        return token(role, accountId, claims -> { });
    }

    /** A valid access token with exactly these details, issued at {@code issuedAt}. */
    String token(UserClaims user, Instant issuedAt) {
        return token(user.role().name(), user.accountId(), claims -> claims
                .issueTime(Date.from(issuedAt)).expirationTime(Date.from(issuedAt.plusSeconds(300)))
                .claim("email", user.email()).claim("given_name", user.givenName())
                .claim("family_name", user.familyName()).claim("fhirPatientId", user.fhirPatientId())
                .claim("fhirPractitionerId", user.fhirPractitionerId()));
    }

    /** The same with changed claims, to make it invalid. */
    public String token(String role, long accountId, Consumer<JWTClaimsSet.Builder> change) {
        return sign(key, claims(role, accountId, change));
    }

    public static JWTClaimsSet claims(String role, long accountId, Consumer<JWTClaimsSet.Builder> change) {
        Instant now = Instant.now();
        JWTClaimsSet.Builder claims = new JWTClaimsSet.Builder().issuer(ISSUER).audience(AUDIENCE)
                .subject("e14557b0-5115-4417-a726-125675dbc6ef").issueTime(Date.from(now))
                .expirationTime(Date.from(now.plusSeconds(300))).claim("typ", "Bearer").claim("azp", "mediportal")
                .claim("realm_access", Map.of("roles", List.of(role))).claim("email", "anna@example.test")
                .claim("given_name", "Anna").claim("family_name", "Testsson")
                .claim("account_id", Long.toString(accountId));
        claims.claim("PATIENT".equals(role) ? "fhirPatientId" : "fhirPractitionerId",
                "PATIENT".equals(role) ? "syn-patient-1" : "syn-pract-1");
        change.accept(claims);
        return claims.build();
    }

    public static String sign(RSAKey key, JWTClaimsSet claims) {
        try {
            SignedJWT token = new SignedJWT(new JWSHeader.Builder(JWSAlgorithm.RS256).keyID(key.getKeyID())
                    .type(JOSEObjectType.JWT).build(), claims);
            token.sign(new RSASSASigner(key));
            return token.serialize();
        } catch (JOSEException failure) {
            throw new IllegalStateException(failure);
        }
    }

    @Override
    public void close() {
        server.stop(0);
    }
}
