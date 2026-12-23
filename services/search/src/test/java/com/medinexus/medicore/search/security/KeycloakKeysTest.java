package com.medinexus.medicore.search.security;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.io.IOException;
import java.time.Duration;
import java.time.Instant;
import java.util.Collection;
import java.util.List;

import org.jose4j.http.SimpleResponse;
import org.jose4j.jwk.JsonWebKeySet;
import org.jose4j.jwk.RsaJsonWebKey;
import org.jose4j.jwk.RsaJwkGenerator;
import org.jose4j.jws.JsonWebSignature;
import org.jose4j.lang.JoseException;
import org.jose4j.lang.UnresolvableKeyException;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/** When Search fetches Keycloak's public keys, and how long it keeps them (NIT-985). The clock is moved by hand. */
class KeycloakKeysTest {

    private Instant now = Instant.parse("2026-12-23T12:00:00Z");
    private int requests;
    private boolean down;
    private RsaJsonWebKey published;
    private final KeycloakKeys keys = new KeycloakKeys("http://keycloak.test/certs", url -> {
        requests++;
        if (down) {
            throw new IOException("connection refused");
        }
        return new Answer(new JsonWebKeySet(published).toJson());
    }, () -> now);

    private record Answer(String getBody) implements SimpleResponse {
        @Override
        public int getStatusCode() {
            return 200;
        }

        @Override
        public String getStatusMessage() {
            return "OK";
        }

        @Override
        public Collection<String> getHeaderNames() {
            return List.of();
        }

        @Override
        public List<String> getHeaderValues(String name) {
            return List.of();
        }
    }

    @BeforeEach
    void firstKey() throws JoseException {
        published = key("key-1");
    }

    private static RsaJsonWebKey key(String id) throws JoseException {
        RsaJsonWebKey key = RsaJwkGenerator.generateJwk(2048);
        key.setKeyId(id);
        return key;
    }

    private void resolve(String keyId) throws UnresolvableKeyException {
        JsonWebSignature token = new JsonWebSignature();
        token.setAlgorithmHeaderValue("RS256");
        token.setKeyIdHeaderValue(keyId);
        keys.resolveKey(token, List.of());
    }

    private void refused(String keyId) {
        assertThrows(UnresolvableKeyException.class, () -> resolve(keyId));
    }

    private void wait(Duration time) {
        now = now.plus(time);
    }

    @Test
    void keysAreKeptForFiveMinutes() throws Exception {
        resolve("key-1");
        wait(Duration.ofMinutes(4));
        resolve("key-1");
        assertEquals(1, requests);
        wait(Duration.ofMinutes(2));
        resolve("key-1");
        assertEquals(2, requests);
    }

    @Test
    void aNewKeyIsFetchedEarlierAndARemovedOneIsRefused() throws Exception {
        resolve("key-1");
        published = key("key-2");
        wait(Duration.ofSeconds(31));
        resolve("key-2");
        refused("key-1");
    }

    @Test
    void unknownKeyIdsCauseAtMostOneRequestEvery30Seconds() throws Exception {
        resolve("key-1");
        for (int i = 0; i < 20; i++) {
            refused("made-up-" + i);
        }
        assertEquals(1, requests);
        wait(Duration.ofSeconds(31));
        for (int i = 0; i < 20; i++) {
            refused("made-up-" + i);
        }
        assertEquals(2, requests);
        resolve("key-1");
    }

    @Test
    void inAnOutageTheLastKeysWorkForFourHoursAndRetriesContinue() throws Exception {
        resolve("key-1");
        down = true;
        wait(Duration.ofMinutes(6));
        resolve("key-1");
        resolve("key-1");
        assertEquals(2, requests);

        // Back after a short outage: new keys within 30 seconds, not after hours.
        down = false;
        published = key("key-2");
        wait(Duration.ofSeconds(31));
        refused("key-1");
        resolve("key-2");

        // Retrying must not extend the limit.
        down = true;
        for (int minutes = 0; minutes < 235; minutes += 5) {
            wait(Duration.ofMinutes(5));
            resolve("key-2");
        }
        wait(Duration.ofMinutes(10));
        refused("key-2");
        down = false;
        wait(Duration.ofSeconds(31));
        resolve("key-2");
    }
}
