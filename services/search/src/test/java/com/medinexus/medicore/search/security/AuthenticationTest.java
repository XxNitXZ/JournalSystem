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

/** Who may search (US-05.01, task 3): the same token rules as the Spring services, docs/architecture.md §9. */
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
    void doctorsAndStaffMaySearchWithTheCookie(String role) {
        given().cookie(TestTokens.COOKIE, TestTokens.user(role)).when().get(SEARCH).then().statusCode(200);
    }

    @Test
    void aBearerHeaderWorksToo() {
        given().header("Authorization", "Bearer " + TestTokens.user("STAFF")).when().get(SEARCH).then().statusCode(200);
    }

    /**
     * With both a cookie and a Bearer header, smallrye-jwt uses the cookie (it reads Authorization only when there is
     * no cookie). Spring's CookieBearerTokenResolver prefers the header. Accepted difference: browsers send only the
     * cookie and services only the header, and whichever token is used must pass every check. This test pins the
     * behaviour so a change is noticed.
     */
    @Test
    void withBothTheCookieIsUsed() {
        given().header("Authorization", "Bearer abc.def.ghi")
                .cookie(TestTokens.COOKIE, TestTokens.user("DOCTOR")).when().get(SEARCH).then().statusCode(200);
        given().header("Authorization", "Bearer " + TestTokens.user("DOCTOR"))
                .cookie(TestTokens.COOKIE, "abc.def.ghi").when().get(SEARCH).then().statusCode(401);
    }

    /** An Authorization header with another scheme isn't a token: the cookie is used, as in Spring. */
    @Test
    void aNonBearerAuthorizationHeaderIsIgnored() {
        given().header("Authorization", "Basic dXNlcjpwYXNz")
                .cookie(TestTokens.COOKIE, TestTokens.user("DOCTOR")).when().get(SEARCH).then().statusCode(200);
        given().header("Authorization", "Basic dXNlcjpwYXNz").when().get(SEARCH).then().statusCode(401);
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
                Arguments.of("signed with another key", TestTokens.userClaims("DOCTOR").signWithSecret(TestTokens.OTHER_SECRET)),
                Arguments.of("expired beyond the 60 s skew", TestTokens.sign(TestTokens.userClaims("DOCTOR")
                        .issuedAt(now.minusSeconds(1800)).expiresAt(now.minusSeconds(120)))),
                Arguments.of("wrong issuer", TestTokens.sign(TestTokens.userClaims("DOCTOR").issuer("someone-else"))),
                Arguments.of("no typ", TestTokens.sign(TestTokens.userClaims("DOCTOR").remove("typ"))),
                Arguments.of("unknown typ", TestTokens.sign(TestTokens.userClaims("DOCTOR").claim("typ", "admin"))),
                Arguments.of("non-numeric subject", TestTokens.sign(TestTokens.userClaims("DOCTOR").subject("abc"))),
                Arguments.of("zero subject", TestTokens.sign(TestTokens.userClaims("DOCTOR").subject("0"))),
                Arguments.of("unknown role", TestTokens.sign(TestTokens.userClaims("ADMIN"))),
                Arguments.of("no email", TestTokens.sign(TestTokens.userClaims("DOCTOR").remove("email"))),
                Arguments.of("service type with a user role", TestTokens.sign(TestTokens.userClaims("DOCTOR")
                        .claim("typ", "service").subject("clinical"))),
                Arguments.of("unsigned (alg none)", unsigned("{\"iss\":\"medicore\",\"sub\":\"42\",\"typ\":\"user\","
                        + "\"role\":\"DOCTOR\",\"email\":\"x@example.test\",\"exp\":" + now.plusSeconds(600).getEpochSecond() + "}")));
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
        given().cookie(TestTokens.COOKIE, token).when().get(SEARCH)
                .then().statusCode(401).body("status", is(401)).body("error", is("Unauthorized"));
        fhir.verify(0, getRequestedFor(urlPathEqualTo("/fhir/Practitioner")));
    }

    @Test
    void patientsGet403() {
        given().cookie(TestTokens.COOKIE, TestTokens.user("PATIENT")).when().get(SEARCH)
                .then().statusCode(403).body("status", is(403)).body("message", is("You do not have access to this."));
    }

    @Test
    void serviceTokensGet403OnUserEndpoints() {
        given().header("Authorization", "Bearer " + TestTokens.service()).when().get(SEARCH)
                .then().statusCode(403).body("status", is(403));
    }

    @Test
    void healthAndOpenApiNeedNoTokenAndIgnoreABadOne() {
        given().cookie(TestTokens.COOKIE, "abc.def.ghi").when().get("/q/health/ready").then().statusCode(200);
        given().when().get("/q/openapi").then().statusCode(200);
    }
}
