package com.medinexus.medicore.config;

import static com.medinexus.medicore.common.exception.ApiErrorMatchers.genericError;
import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.request;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Arrays;
import java.util.Map;
import java.util.stream.Stream;

import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.EnumSource;
import org.junit.jupiter.params.provider.MethodSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.jdbc.autoconfigure.DataSourceAutoConfiguration;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.oauth2.jose.jws.MacAlgorithm;
import org.springframework.security.oauth2.jwt.JwsHeader;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.jwt.JwtClaimsSet;
import org.springframework.security.oauth2.jwt.JwtEncoderParameters;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

import com.medinexus.medicore.auth.dto.UserDto;
import com.medinexus.medicore.auth.entity.Role;
import com.medinexus.medicore.common.exception.GlobalExceptionHandler;
import com.medinexus.medicore.security.jwt.FakeKeycloak;
import com.medinexus.medicore.security.jwt.JwtProperties;
import com.medinexus.medicore.security.jwt.JwtSecurityConfig;
import com.medinexus.medicore.security.jwt.JwtTokenService;
import com.medinexus.medicore.security.jwt.ServicePrincipal;
import com.medinexus.medicore.security.jwt.TestTokens;
import com.medinexus.medicore.security.jwt.UserClaims;

import jakarta.servlet.http.Cookie;

/**
 * NIT-332: Clinical's security with real HS256 tokens signed by the test key (the same format Identity issues), over
 * the real filter chain. No database: the datasource is left out, so these tests always run.
 *
 * <p>Only the security layer is loaded here, not the clinical controllers (their own tests cover them). So that the
 * principal a controller receives can be checked, the test context adds {@link PrincipalEcho}, which exists only in
 * this test (nested test classes are never picked up by component scanning). Every other allowed request reaches no
 * handler and gets 404/405, which proves that security let it through.
 */
@SpringBootTest(classes = SecurityConfigTest.TestApplication.class)
@AutoConfigureMockMvc
class SecurityConfigTest {

    @Configuration(proxyBeanMethods = false)
    @EnableAutoConfiguration(exclude = DataSourceAutoConfiguration.class)
    @Import({SecurityConfig.class, GlobalExceptionHandler.class, PrincipalEcho.class})
    static class TestApplication {
    }

    /** Test-only: answers with the principal and authorities that security handed to the controller. */
    @RestController
    static class PrincipalEcho {

        @GetMapping("/api/patients/me")
        Map<String, Object> user(@AuthenticationPrincipal UserDto user, Authentication authentication) {
            return Map.of("id", user.id(), "email", user.email(), "role", user.role().name(),
                    "authorities", authorities(authentication), "credentials", credentials(authentication));
        }

        @GetMapping("/internal/patients/registered")
        Map<String, Object> service(@AuthenticationPrincipal ServicePrincipal service, Authentication authentication) {
            return Map.of("service", service.name(), "authorities", authorities(authentication));
        }

        /** What SignedInAccounts relies on: the verified Jwt still being the credentials after authentication. */
        private static String credentials(Authentication authentication) {
            return authentication.getCredentials() instanceof Jwt jwt ? "jwt:" + jwt.getSubject() : "none";
        }

        private static String authorities(Authentication authentication) {
            return String.join(",", authentication.getAuthorities().stream().map(GrantedAuthority::getAuthority)
                    .sorted().toList());
        }
    }

    private static final FakeKeycloak KEYCLOAK = new FakeKeycloak();

    @AfterAll
    static void stopKeycloak() {
        KEYCLOAK.close();
    }

    @DynamicPropertySource
    static void keycloakKeys(DynamicPropertyRegistry registry) {
        registry.add("medinexus.keycloak.jwk-set-uri", KEYCLOAK::keysUrl);
    }

    @Autowired
    private MockMvc mvc;

    /** NIT-981, NIT-1019: the same principal and role rules as with MediCore's own token; the id is account_id. */
    @Test
    void aKeycloakTokenGivesTheSamePrincipalAndRoleRules() throws Exception {
        mvc.perform(get("/api/patients/me").header("Authorization", "Bearer " + KEYCLOAK.token("PATIENT", 42)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.id").value(42))
                .andExpect(jsonPath("$.email").value("anna@example.test"))
                .andExpect(jsonPath("$.authorities").value("ROLE_PATIENT"))
                .andExpect(jsonPath("$.credentials").value("jwt:42"));
        mvc.perform(get("/api/patients/me").header("Authorization", "Bearer " + KEYCLOAK.token("DOCTOR", 42)))
                .andExpect(status().isForbidden());
        mvc.perform(get("/api/practitioners").header("Authorization", "Bearer " + KEYCLOAK.token("PATIENT", 42)))
                .andExpect(status().isForbidden());
        mvc.perform(get("/internal/patients/registered")
                .header("Authorization", "Bearer " + KEYCLOAK.token("DOCTOR", 42))).andExpect(status().isForbidden());
    }

    @Test
    void aKeycloakTokenWithoutAccountIdGives401() throws Exception {
        mvc.perform(get("/api/patients/me").header("Authorization",
                "Bearer " + KEYCLOAK.token("PATIENT", 42, claims -> claims.claim("account_id", null))))
                .andExpect(status().isUnauthorized()).andExpect(jsonPath("$.status").value(401));
    }

    private static String userToken(Role role) {
        return TestTokens.tokens().userToken(new UserClaims(42L, "user@example.com", role, "Anna", "Testsson",
                role == Role.PATIENT ? "syn-patient-1" : null, role == Role.PATIENT ? null : "syn-pract-1"));
    }

    private static Cookie cookie(Role role) {
        return new Cookie(TestTokens.COOKIE, userToken(role));
    }

    private static String serviceToken() {
        return TestTokens.tokens().serviceToken("identity");
    }

    private static MockHttpServletRequestBuilder bearer(MockHttpServletRequestBuilder request, String token) {
        return request.header(HttpHeaders.AUTHORIZATION, "Bearer " + token);
    }

    /** A token with the right shape but signed or issued differently. */
    private static String foreignToken(String secret, String issuer, Instant now) {
        JwtProperties properties = new JwtProperties(secret, Duration.ofMinutes(30), Duration.ofSeconds(60),
                TestTokens.COOKIE, issuer, false);
        return new JwtTokenService(new JwtSecurityConfig().jwtEncoder(properties), properties,
                java.time.Clock.fixed(now, ZoneOffset.UTC))
                .userToken(new UserClaims(42L, "user@example.com", Role.DOCTOR, null, null, null, null));
    }

    // ---------- Health (Kubernetes probes) ----------

    @ParameterizedTest
    @ValueSource(strings = {"/actuator/health", "/actuator/health/liveness", "/actuator/health/readiness"})
    void healthAndProbesArePublicAndShowOnlyTheStatus(String path) throws Exception {
        mvc.perform(get(path))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("UP"))
                .andExpect(jsonPath("$.components").doesNotExist())
                .andExpect(jsonPath("$.details").doesNotExist());
    }

    @Test
    void anExpiredCookieDoesNotBreakTheHealthCheck() throws Exception {
        // A probe never sends a cookie, but a browser might; a public endpoint ignores an unusable token.
        String expired = TestTokens.tokens(Instant.now().minus(Duration.ofHours(2))).userToken(
                new UserClaims(42L, "user@example.com", Role.DOCTOR, null, null, null, null));
        mvc.perform(get("/actuator/health").cookie(new Cookie(TestTokens.COOKIE, expired))).andExpect(status().isOk());
    }

    @ParameterizedTest
    @ValueSource(strings = {"/actuator/env", "/actuator/info", "/actuator/beans", "/actuator/configprops"})
    void otherActuatorEndpointsAreNotReachableEvenWithAToken(String path) throws Exception {
        mvc.perform(bearer(get(path), serviceToken())).andExpect(status().isForbidden()).andExpect(genericError());
        mvc.perform(get(path).cookie(cookie(Role.DOCTOR))).andExpect(status().isForbidden());
    }

    // ---------- No token, invalid tokens ----------

    @ParameterizedTest
    @ValueSource(strings = {"/api/patients/me", "/api/patients/p1", "/api/practitioners",
            "/internal/patients/registered"})
    void aRequestWithoutATokenGets401WithTheCommonErrorBody(String path) throws Exception {
        mvc.perform(get(path)).andExpect(status().isUnauthorized()).andExpect(genericError());
    }

    @Test
    void invalidTokensGet401WhetherSentAsCookieOrBearer() throws Exception {
        Instant now = Instant.now();
        String otherKey = "another-secret-that-is-at-least-32-bytes-long-0123456789";
        Map<String, String> invalid = Map.of(
                "not a JWT", "not-a-jwt",
                "signed with another key", foreignToken(otherKey, "medicore", now),
                "another issuer", foreignToken(TestTokens.SECRET, "someone-else", now),
                "expired", TestTokens.tokens(now.minus(Duration.ofHours(2))).userToken(
                        new UserClaims(42L, "user@example.com", Role.PATIENT, null, null, null, null)),
                "tampered payload", tamper(userToken(Role.PATIENT)));
        for (Map.Entry<String, String> token : invalid.entrySet()) {
            mvc.perform(get("/api/patients/me").cookie(new Cookie(TestTokens.COOKIE, token.getValue())))
                    .andExpect(status().isUnauthorized()).andExpect(genericError());
            mvc.perform(bearer(get("/internal/patients/registered"), token.getValue()))
                    .andExpect(status().isUnauthorized()).andExpect(genericError());
        }
    }

    /** Swaps the payload for one claiming another role, keeping the original signature. */
    private static String tamper(String token) {
        String[] parts = token.split("\\.");
        String payload = new String(java.util.Base64.getUrlDecoder().decode(parts[1]))
                .replace("\"PATIENT\"", "\"DOCTOR\"");
        return parts[0] + "." + java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(payload.getBytes())
                + "." + parts[2];
    }

    // ---------- Valid tokens: principal and role mapping ----------

    @Test
    void aUserCookieBecomesTheUserDtoPrincipalWithItsRole() throws Exception {
        mvc.perform(get("/api/patients/me").cookie(cookie(Role.PATIENT)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.id").value(42))
                .andExpect(jsonPath("$.email").value("user@example.com"))
                .andExpect(jsonPath("$.role").value("PATIENT"))
                .andExpect(jsonPath("$.authorities").value("ROLE_PATIENT"));
    }

    @Test
    void aUserTokenAsBearerHeaderIsAcceptedToo() throws Exception {
        mvc.perform(bearer(get("/api/patients/me"), userToken(Role.PATIENT)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.role").value("PATIENT"));
    }

    @Test
    void aServiceTokenBecomesTheServicePrincipalOnInternalEndpoints() throws Exception {
        mvc.perform(bearer(get("/internal/patients/registered"), serviceToken()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.service").value("identity"))
                .andExpect(jsonPath("$.authorities").value("ROLE_SERVICE"));
    }

    @Test
    void noSessionAndNoCookieAreCreated() throws Exception {
        MvcResult result = mvc.perform(get("/api/patients/me").cookie(cookie(Role.PATIENT)))
                .andExpect(status().isOk())
                .andExpect(header().doesNotExist(HttpHeaders.SET_COOKIE))
                .andReturn();
        assertThat(result.getRequest().getSession(false)).isNull();
    }

    // ---------- Authorization ----------

    @ParameterizedTest
    @EnumSource(Role.class)
    void userTokensNeverReachInternalEndpoints(Role role) throws Exception {
        mvc.perform(get("/internal/patients/registered").cookie(cookie(role)))
                .andExpect(status().isForbidden()).andExpect(genericError());
        mvc.perform(bearer(request(HttpMethod.POST, "/internal/registry/p1"), userToken(role)))
                .andExpect(status().isForbidden());
    }

    @ParameterizedTest
    @ValueSource(strings = {"/api/patients/me", "/api/patients/p1", "/api/patients/p1/notes", "/api/practitioners",
            "/api/organizations"})
    void serviceTokensNeverReachUserEndpoints(String path) throws Exception {
        mvc.perform(bearer(get(path), serviceToken())).andExpect(status().isForbidden()).andExpect(genericError());
    }

    @ParameterizedTest
    @MethodSource("routeDecisions")
    void eachRouteAllowsOnlyItsRoles(Role role, String method, String path, boolean allowed) throws Exception {
        MvcResult result = mvc.perform(request(HttpMethod.valueOf(method), path).cookie(cookie(role))).andReturn();
        int status = result.getResponse().getStatus();
        if (allowed) {
            // Security let it through. No controller is loaded in this test, so Spring MVC answers 404 (or 405 for a
            // write, from the static-resource handler) - but never 401 or 403.
            assertThat(status).as("%s %s as %s", method, path, role).isNotIn(401, 403);
        } else {
            assertThat(status).as("%s %s as %s", method, path, role).isEqualTo(403);
        }
    }

    private static Stream<Arguments> routeDecisions() {
        return Stream.of(
                // A PATIENT reads only their own record, never a record by ID, never writes.
                Arguments.of(Role.PATIENT, "GET", "/api/patients/me/encounters", true),
                Arguments.of(Role.PATIENT, "GET", "/api/patients/me/conditions", true),
                Arguments.of(Role.PATIENT, "GET", "/api/patients/p1", false),
                Arguments.of(Role.PATIENT, "GET", "/api/patients/p1/notes", false),
                Arguments.of(Role.PATIENT, "POST", "/api/patients/p1/conditions", false),
                Arguments.of(Role.PATIENT, "POST", "/api/patients", false),
                Arguments.of(Role.PATIENT, "GET", "/api/practitioners", false),
                // DOCTOR and STAFF work with patients by ID, but have no "own" patient record.
                Arguments.of(Role.DOCTOR, "GET", "/api/patients/me", false),
                Arguments.of(Role.STAFF, "GET", "/api/patients/me/notes", false),
                Arguments.of(Role.DOCTOR, "GET", "/api/patients/p1", true),
                Arguments.of(Role.STAFF, "PATCH", "/api/patients/p1", true),
                Arguments.of(Role.DOCTOR, "POST", "/api/patients/p1/observations", true),
                Arguments.of(Role.DOCTOR, "POST", "/api/patients/import/search", true),
                Arguments.of(Role.STAFF, "GET", "/api/organizations", true));
    }

    @ParameterizedTest
    @MethodSource("deniedForEveryRole")
    void pathsAndMethodsWithoutARuleAreDeniedForEveryRole(Role role, String method, String path) throws Exception {
        mvc.perform(request(HttpMethod.valueOf(method), path).cookie(cookie(role)))
                .andExpect(status().isForbidden()).andExpect(genericError());
    }

    private static Stream<Arguments> deniedForEveryRole() {
        return Arrays.stream(Role.values()).flatMap(role -> Stream.of(
                // No patient list, no deletion, nothing owned by another service.
                new String[] {"GET", "/api/patients"}, new String[] {"DELETE", "/api/patients/p1"},
                new String[] {"PUT", "/api/patients/p1/notes"}, new String[] {"GET", "/api/messages"},
                new String[] {"GET", "/api/auth/me"}, new String[] {"GET", "/api/journal-access/me"},
                new String[] {"POST", "/actuator/health"}, new String[] {"GET", "/api/unmatched"},
                // The old patient search, replaced by the Search service (NIT-869).
                new String[] {"POST", "/api/patients/search"})
                .map(request -> Arguments.of(role, request[0], request[1])));
    }

    // ---------- NIT-334: correctly signed tokens with the wrong claims ----------

    /** A token signed with the real test key and the right issuer, but with exactly these claims. */
    private static String signedWithClaims(Map<String, Object> claims) {
        Instant now = Instant.now();
        JwtClaimsSet.Builder builder = JwtClaimsSet.builder().issuer("medicore").issuedAt(now)
                .expiresAt(now.plus(Duration.ofMinutes(10)));
        claims.forEach(builder::claim);
        return new JwtSecurityConfig().jwtEncoder(TestTokens.properties())
                .encode(JwtEncoderParameters.from(JwsHeader.with(MacAlgorithm.HS256).build(), builder.build()))
                .getTokenValue();
    }

    private static Stream<Arguments> malformedClaims() {
        return Stream.of(
                Arguments.of("unknown role", Map.of("sub", "42", "typ", "user", "role", "ADMIN", "email", "a@example.test")),
                Arguments.of("user claiming SERVICE", Map.of("sub", "42", "typ", "user", "role", "SERVICE",
                        "email", "a@example.test")),
                Arguments.of("user without e-mail", Map.of("sub", "42", "typ", "user", "role", "DOCTOR")),
                Arguments.of("non-numeric account id", Map.of("sub", "abc", "typ", "user", "role", "DOCTOR",
                        "email", "a@example.test")),
                Arguments.of("account id 0", Map.of("sub", "0", "typ", "user", "role", "DOCTOR", "email", "a@example.test")),
                Arguments.of("no role", Map.of("sub", "42", "typ", "user", "email", "a@example.test")),
                Arguments.of("unknown token type", Map.of("sub", "42", "typ", "admin", "role", "DOCTOR",
                        "email", "a@example.test")),
                Arguments.of("no token type", Map.of("sub", "42", "role", "DOCTOR", "email", "a@example.test")),
                Arguments.of("service with a user role", Map.of("sub", "identity", "typ", "service", "role", "DOCTOR")),
                Arguments.of("service with a bad name", Map.of("sub", "Identity Service", "typ", "service",
                        "role", "SERVICE")));
    }

    @ParameterizedTest(name = "{0}")
    @MethodSource("malformedClaims")
    void correctlySignedTokensWithMalformedClaimsAreRejectedWith401(String name, Map<String, Object> claims)
            throws Exception {
        String token = signedWithClaims(claims);
        mvc.perform(get("/api/patients/me").cookie(new Cookie(TestTokens.COOKIE, token)))
                .andExpect(status().isUnauthorized()).andExpect(genericError());
        mvc.perform(bearer(get("/internal/patients/registered"), token))
                .andExpect(status().isUnauthorized()).andExpect(genericError());
    }

    @Test
    void theShapeCheckDoesNotRejectAWellFormedTokenBuiltTheSameWay() throws Exception {
        // Control for the test above: the same builder with correct claims gets through.
        String token = signedWithClaims(Map.of("sub", "42", "typ", "user", "role", "PATIENT", "email", "a@example.test"));
        mvc.perform(get("/api/patients/me").cookie(new Cookie(TestTokens.COOKIE, token)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.role").value("PATIENT"));
    }

    @Test
    void theVerifiedJwtStaysTheCredentialsSoSignedInAccountsCanReadItsClaims() throws Exception {
        // NIT-334 regression: a ProviderManager that erases credentials left SignedInAccounts without the token, so
        // every clinical user request was refused with 403 (D1 reads role and FHIR links from this Jwt).
        mvc.perform(get("/api/patients/me").cookie(cookie(Role.PATIENT)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.credentials").value("jwt:42"));
        mvc.perform(bearer(get("/api/patients/me"), userToken(Role.PATIENT)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.credentials").value("jwt:42"));
    }

    @Test
    void anAnonymousRequestToAnUnknownPathGets401NotADetailedAnswer() throws Exception {
        mvc.perform(get("/api/unmatched")).andExpect(status().isUnauthorized())
                .andExpect(content().contentTypeCompatibleWith("application/json"));
    }
}
