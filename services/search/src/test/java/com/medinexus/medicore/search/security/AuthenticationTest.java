package com.medinexus.medicore.search.security;

import static com.github.tomakehurst.wiremock.client.WireMock.aResponse;
import static com.github.tomakehurst.wiremock.client.WireMock.get;
import static com.github.tomakehurst.wiremock.client.WireMock.getRequestedFor;
import static com.github.tomakehurst.wiremock.client.WireMock.urlPathEqualTo;
import static io.restassured.RestAssured.given;
import static org.hamcrest.Matchers.is;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Base64;
import java.util.List;
import java.util.stream.Stream;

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

/**
 * Who may search (US-05.01, task 3), and MediCore's own service tokens (users' tokens: KeycloakTokensTest): the same rules
 * as the Spring services, docs/architecture.md §9.
 */
@QuarkusTest
@QuarkusTestResource(FakeFhirServer.class)
class AuthenticationTest {

    private static final String SEARCH = "/api/search/practitioners?name=Ana";

    WireMockServer fhir;

    @BeforeEach
    void fhirAnswersEmpty() {
        fhir.resetAll();
        fhir.stubFor(get(urlPathEqualTo("/fhir/Practitioner")).willReturn(aResponse().withStatus(200)
                .withHeader("Content-Type", "application/fhir+json")
                .withBody("{\"resourceType\":\"Bundle\",\"type\":\"searchset\"}")));
    }

    @ParameterizedTest
    @ValueSource(strings = {"DOCTOR", "STAFF"})
    void doctorsAndStaffMaySearch(String role) {
        given().auth().oauth2(TestTokens.user(role)).when().get(SEARCH).then().statusCode(200);
    }

    /** Only the Authorization header counts: neither the old login's cookie nor a valid token in a cookie (NIT-1021). */
    @Test
    void cookiesAreNeverRead() {
        for (String token : List.of(TestTokens.sign(TestTokens.oldLoginClaims("DOCTOR")), TestTokens.user("DOCTOR"))) {
            given().cookie("medicore_token", token).when().get(SEARCH).then().statusCode(401);
        }
        given().auth().oauth2(TestTokens.user("DOCTOR")).cookie("medicore_token", "abc.def.ghi")
                .when().get(SEARCH).then().statusCode(200);
    }

    @Test
    void anotherSchemeOrABadHeaderGives401() {
        for (String header : List.of("Basic dXNlcjpwYXNz", "Bearer", "Bearer ", "Bearer not a token")) {
            given().header("Authorization", header).when().get(SEARCH).then().statusCode(401);
        }
    }

    @Test
    void noTokenGives401BeforeAnythingElse() {
        given().when().get("/api/search/practitioners?name=a")   // also invalid input: authentication comes first
                .then().statusCode(401).body("status", is(401)).body("message", is("Sign in to continue."));
        fhir.verify(0, getRequestedFor(urlPathEqualTo("/fhir/Practitioner")));
    }

    static Stream<Arguments> unusableTokens() {
        Instant now = Instant.now();
        return Stream.of(
                Arguments.of("not a JWT", "abc.def.ghi"),
                Arguments.of("the old login's user token", TestTokens.sign(TestTokens.oldLoginClaims("DOCTOR"))),
                Arguments.of("signed with another key", TestTokens.serviceClaims().signWithSecret(TestTokens.OTHER_SECRET)),
                Arguments.of("expired beyond the 60 s skew", TestTokens.sign(TestTokens.serviceClaims()
                        .issuedAt(now.minusSeconds(1800)).expiresAt(now.minusSeconds(120)))),
                Arguments.of("wrong issuer", TestTokens.sign(TestTokens.serviceClaims().issuer("someone-else"))),
                Arguments.of("no typ", TestTokens.sign(TestTokens.serviceClaims().remove("typ"))),
                Arguments.of("unknown typ", TestTokens.sign(TestTokens.serviceClaims().claim("typ", "admin"))),
                Arguments.of("invalid service name", TestTokens.sign(TestTokens.serviceClaims().subject("42"))),
                Arguments.of("service type with a user role", TestTokens.sign(TestTokens.serviceClaims()
                        .claim("role", "DOCTOR"))),
                Arguments.of("unsigned (alg none)", unsigned("{\"iss\":\"medicore\",\"sub\":\"clinical\",\"typ\":\"service\","
                        + "\"role\":\"SERVICE\",\"exp\":" + now.plusSeconds(600).getEpochSecond() + "}")));
    }

    /** A token with {@code alg: none} and no signature, as an attacker would forge it. */
    private static String unsigned(String payloadJson) {
        Base64.Encoder url = Base64.getUrlEncoder().withoutPadding();
        return url.encodeToString("{\"alg\":\"none\",\"typ\":\"JWT\"}".getBytes(StandardCharsets.UTF_8)) + "."
                + url.encodeToString(payloadJson.getBytes(StandardCharsets.UTF_8)) + ".";
    }

    @ParameterizedTest(name = "{0}")
    @MethodSource("unusableTokens")
    void unusableTokensGive401(String why, String token) {
        given().auth().oauth2(token).when().get(SEARCH)
                .then().statusCode(401).body("status", is(401)).body("error", is("Unauthorized"));
        fhir.verify(0, getRequestedFor(urlPathEqualTo("/fhir/Practitioner")));
    }

    @Test
    void patientsGet403() {
        given().auth().oauth2(TestTokens.user("PATIENT")).when().get(SEARCH)
                .then().statusCode(403).body("status", is(403)).body("message", is("You do not have access to this."));
    }

    @Test
    void serviceTokensGet403OnUserEndpoints() {
        given().header("Authorization", "Bearer " + TestTokens.service()).when().get(SEARCH)
                .then().statusCode(403).body("status", is(403));
    }

    @Test
    void healthAndOpenApiNeedNoTokenAndIgnoreABadOne() {
        given().auth().oauth2("abc.def.ghi").when().get("/q/health/ready").then().statusCode(200);
        given().when().get("/q/openapi").then().statusCode(200);
    }
}
