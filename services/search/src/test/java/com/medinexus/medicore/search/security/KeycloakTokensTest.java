package com.medinexus.medicore.search.security;

import static com.github.tomakehurst.wiremock.client.WireMock.get;
import static com.github.tomakehurst.wiremock.client.WireMock.getRequestedFor;
import static com.github.tomakehurst.wiremock.client.WireMock.okJson;
import static com.github.tomakehurst.wiremock.client.WireMock.urlPathEqualTo;
import static io.restassured.RestAssured.given;
import static org.hamcrest.Matchers.is;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;

import java.util.List;
import java.util.Map;
import java.util.function.Consumer;
import java.util.stream.Stream;

import org.jose4j.jwk.JsonWebKeySet;
import org.jose4j.jwk.RsaJsonWebKey;
import org.jose4j.jwk.RsaJwkGenerator;
import org.jose4j.jwa.AlgorithmConstraints;
import org.jose4j.jws.JsonWebSignature;
import org.jose4j.jwt.JwtClaims;
import org.jose4j.jwt.NumericDate;
import org.jose4j.keys.HmacKey;
import org.jose4j.lang.JoseException;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;
import org.junit.jupiter.params.provider.ValueSource;

import com.github.tomakehurst.wiremock.WireMockServer;
import com.medinexus.medicore.search.support.FakeFhirServer;
import com.medinexus.medicore.search.support.TestTokens;

import io.quarkus.test.common.QuarkusTestResource;
import io.quarkus.test.junit.QuarkusTest;

/** Keycloak tokens in Search (NIT-985, NIT-1019): the same cases as KeycloakTokenTest in services/common. */
@QuarkusTest
@QuarkusTestResource(FakeFhirServer.class)
class KeycloakTokensTest {

    private static final String SEARCH = "/api/search/practitioners?name=Ana";
    private static final RsaJsonWebKey KEY = newKey("key-1");

    WireMockServer fhir;

    @BeforeEach
    void keycloakPublishesItsKeyAndFhirAnswersEmpty() {
        fhir.resetAll();
        fhir.stubFor(get(urlPathEqualTo("/keycloak/certs")).willReturn(okJson(new JsonWebKeySet(KEY).toJson())));
        fhir.stubFor(get(urlPathEqualTo("/fhir/Practitioner"))
                .willReturn(okJson("{\"resourceType\":\"Bundle\",\"type\":\"searchset\"}")));
    }

    private static RsaJsonWebKey newKey(String id) {
        try {
            RsaJsonWebKey key = RsaJwkGenerator.generateJwk(2048);
            key.setKeyId(id);
            return key;
        } catch (JoseException failure) {
            throw new IllegalStateException(failure);
        }
    }

    private static JwtClaims claims(String role, Consumer<JwtClaims> change) {
        JwtClaims claims = new JwtClaims();
        claims.setIssuer("http://localhost/auth/realms/medicore");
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

    private static String sign(JwtClaims claims, RsaJsonWebKey key) {
        JsonWebSignature token = new JsonWebSignature();
        token.setPayload(claims.toJson());
        token.setKey(key.getPrivateKey());
        token.setKeyIdHeaderValue(key.getKeyId());
        token.setHeader("typ", "JWT");
        token.setAlgorithmHeaderValue("RS256");
        return serialize(token);
    }

    private static String serialize(JsonWebSignature token) {
        try {
            return token.getCompactSerialization();
        } catch (JoseException failure) {
            throw new IllegalStateException(failure);
        }
    }

    private static int search(String token) {
        return given().header("Authorization", "Bearer " + token).when().get(SEARCH).statusCode();
    }

    @ParameterizedTest
    @ValueSource(strings = {"DOCTOR", "STAFF"})
    void doctorsAndStaffMaySearch(String role) {
        given().header("Authorization", "Bearer " + sign(claims(role, c -> { }), KEY)).when().get(SEARCH)
                .then().statusCode(200);
    }

    @Test
    void patientsGet403() {
        given().header("Authorization", "Bearer " + sign(claims("PATIENT", c -> { }), KEY)).when().get(SEARCH)
                .then().statusCode(403).body("status", is(403));
    }

    /** The FHIR id claim reaches the endpoint; without one "me" is a bad request, not a login problem. */
    @Test
    void theFhirIdClaimIsUsedForMe() {
        String me = "/api/search/practitioners/me/patients";
        given().header("Authorization", "Bearer " + sign(claims("DOCTOR", c -> { }), KEY)).when().get(me)
                .then().statusCode(400);
        given().header("Authorization", "Bearer " + sign(claims("DOCTOR",
                c -> c.setClaim("fhirPractitionerId", "not,an,id")), KEY)).when().get(me).then().statusCode(400);
        fhir.stubFor(get(urlPathEqualTo("/clinical/internal/patients/registered")).willReturn(okJson("[]")));
        int status = given().header("Authorization", "Bearer " + sign(claims("DOCTOR",
                c -> c.setClaim("fhirPractitionerId", "pr-own")), KEY)).when().get(me).statusCode();
        assertNotEquals(400, status);
        assertNotEquals(401, status);
    }

    static Stream<Arguments> badClaims() {
        return Stream.of(
                bad("another realm", c -> c.setIssuer("http://localhost/auth/realms/master")),
                bad("another audience", c -> c.setAudience("account")),
                bad("no audience", c -> c.unsetClaim("aud")),
                bad("expired beyond the 60 s skew", c -> c.setExpirationTime(
                        NumericDate.fromSeconds(NumericDate.now().getValue() - 90))),
                bad("no expiry", c -> c.unsetClaim("exp")),
                bad("an ID token", c -> c.setClaim("typ", "ID")),
                bad("no account_id", c -> c.unsetClaim("account_id")),
                bad("no account_id but a numeric sub", c -> {
                    c.unsetClaim("account_id");
                    c.setSubject("42");
                }),
                bad("account_id is empty", c -> c.setClaim("account_id", "")),
                bad("account_id is text", c -> c.setClaim("account_id", "42x")),
                bad("account_id is zero", c -> c.setClaim("account_id", "0")),
                bad("account_id is negative", c -> c.setClaim("account_id", "-42")),
                bad("account_id is too large", c -> c.setClaim("account_id", "9223372036854775808")),
                bad("account_id is a list", c -> c.setClaim("account_id", List.of("42", "43"))),
                bad("no roles", c -> c.unsetClaim("realm_access")),
                bad("only an unknown role", c -> c.setClaim("realm_access", Map.of("roles", List.of("offline_access")))),
                bad("roles only in groups", c -> {
                    c.unsetClaim("realm_access");
                    c.setClaim("groups", List.of("DOCTOR"));
                }),
                bad("two MediCore roles", c -> c.setClaim("realm_access", Map.of("roles", List.of("DOCTOR", "STAFF")))),
                bad("a blank email", c -> c.setClaim("email", " ")),
                bad("no email", c -> c.unsetClaim("email")));
    }

    private static Arguments bad(String why, Consumer<JwtClaims> change) {
        return Arguments.of(why, change);
    }

    @ParameterizedTest(name = "{0}")
    @MethodSource("badClaims")
    void aCorrectlySignedTokenWithWrongClaimsGives401(String why, Consumer<JwtClaims> change) {
        given().header("Authorization", "Bearer " + sign(claims("DOCTOR", change), KEY)).when().get(SEARCH)
                .then().statusCode(401).body("status", is(401)).body("error", is("Unauthorized"));
        fhir.verify(0, getRequestedFor(urlPathEqualTo("/fhir/Practitioner")));
    }

    @Test
    void forgedSignaturesGive401() {
        JwtClaims claims = claims("DOCTOR", c -> { });
        JsonWebSignature hs256 = new JsonWebSignature();
        hs256.setPayload(claims.toJson());
        hs256.setAlgorithmHeaderValue("HS256");
        hs256.setKey(new HmacKey(KEY.getPublicKey().getEncoded()));
        JsonWebSignature unsigned = new JsonWebSignature();
        unsigned.setPayload(claims.toJson());
        unsigned.setAlgorithmConstraints(AlgorithmConstraints.NO_CONSTRAINTS);
        unsigned.setAlgorithmHeaderValue("none");
        // Signed by Keycloak, but claiming to come from MediCore itself.
        String wrongSide = sign(claims("DOCTOR", c -> {
            c.setIssuer("medicore");
            c.setSubject("42");
            c.setClaim("typ", "user");
            c.setClaim("role", "DOCTOR");
        }), KEY);
        // MediCore's secret used for a token that names Keycloak.
        String ownSecret = TestTokens.sign(TestTokens.userClaims("DOCTOR").issuer("http://localhost/auth/realms/medicore"));
        for (String token : List.of(sign(claims, newKey("key-1")), sign(claims, newKey("unknown")), serialize(hs256),
                serialize(unsigned), wrongSide, ownSecret)) {
            assertEquals(401, search(token));
        }
    }
}
