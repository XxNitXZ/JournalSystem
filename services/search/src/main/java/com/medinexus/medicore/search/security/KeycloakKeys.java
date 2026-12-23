package com.medinexus.medicore.search.security;

import java.io.IOException;
import java.security.Key;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.List;

import org.jboss.logging.Logger;
import org.jose4j.http.SimpleGet;
import org.jose4j.jwk.JsonWebKey;
import org.jose4j.jwk.JsonWebKeySet;
import org.jose4j.jwk.VerificationJwkSelector;
import org.jose4j.jws.JsonWebSignature;
import org.jose4j.jwx.JsonWebStructure;
import org.jose4j.keys.resolvers.VerificationKeyResolver;
import org.jose4j.lang.JoseException;
import org.jose4j.lang.UnresolvableKeyException;

/**
 * Keycloak's public keys (NIT-985), with the same rules as the Spring services and Images: fetched for the first
 * Keycloak token (so Search starts without Keycloak), kept for 5 minutes, and fetched again earlier for an unknown key
 * id. At most one attempt every 30 seconds. While Keycloak is down, the last keys stay usable until 4 hours after they
 * were fetched.
 *
 * <p>Not jose4j's own {@code HttpsJwks}: after one failed fetch it would not try again for the whole outage period, and
 * a new failure would extend that period without limit.
 */
class KeycloakKeys implements VerificationKeyResolver {

    static final Duration MAX_AGE = Duration.ofMinutes(5);
    static final Duration RETRY_AFTER = Duration.ofSeconds(30);
    static final Duration OUTAGE_LIMIT = Duration.ofHours(4);

    private static final Logger LOG = Logger.getLogger(KeycloakKeys.class);

    private final String url;
    private final SimpleGet http;
    private final InstantSource clock;
    private final VerificationJwkSelector selector = new VerificationJwkSelector();

    private List<JsonWebKey> keys = List.of();
    private Instant fetchedAt = Instant.MIN;
    private Instant triedAt = Instant.MIN;

    KeycloakKeys(String url, SimpleGet http, InstantSource clock) {
        this.url = url;
        this.http = http;
        this.clock = clock;
    }

    /** One request at a time: while one fetches the keys, the others wait for them instead of fetching too. */
    @Override
    public synchronized Key resolveKey(JsonWebSignature token, List<JsonWebStructure> nesting) throws UnresolvableKeyException {
        if (olderThan(fetchedAt, MAX_AGE)) {
            fetch();
        }
        JsonWebKey key = select(token);
        if (key == null && fetch()) {
            key = select(token);
        }
        if (key == null) {
            throw new UnresolvableKeyException("No Keycloak key for this token");
        }
        return key.getKey();
    }

    private JsonWebKey select(JsonWebSignature token) throws UnresolvableKeyException {
        if (olderThan(fetchedAt, OUTAGE_LIMIT)) {
            return null;
        }
        try {
            return selector.select(token, keys);
        } catch (JoseException unusable) {
            throw new UnresolvableKeyException("The token's key can't be chosen", unusable);
        }
    }

    /** Whether new keys were read. Does nothing if the last attempt was less than 30 seconds ago. */
    private boolean fetch() {
        if (!olderThan(triedAt, RETRY_AFTER)) {
            return false;
        }
        triedAt = clock.instant();
        try {
            var response = http.get(url);
            if (response.getStatusCode() != 200) {
                throw new IOException("HTTP " + response.getStatusCode());
            }
            keys = new JsonWebKeySet(response.getBody()).getJsonWebKeys();
            fetchedAt = triedAt;
            return true;
        } catch (IOException | JoseException | RuntimeException failure) {
            LOG.warnf("Keycloak's public keys could not be read: %s", failure);
            return false;
        }
    }

    private boolean olderThan(Instant moment, Duration age) {
        return moment.equals(Instant.MIN) || moment.plus(age).isBefore(clock.instant());
    }
}
