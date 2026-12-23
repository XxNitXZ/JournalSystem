package com.medinexus.medicore.auth.controller;

import static com.medinexus.medicore.auth.TestAccounts.account;
import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.when;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Base64;
import java.util.Date;
import java.util.List;
import java.util.Optional;

import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.EnumSource;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.jdbc.autoconfigure.DataSourceAutoConfiguration;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoBean;

import com.medinexus.medicore.auth.dto.UserDto;
import com.medinexus.medicore.auth.entity.Role;
import com.medinexus.medicore.auth.repository.UserRepository;
import com.medinexus.medicore.auth.service.ProfileService;
import com.medinexus.medicore.auth.service.RegistrationService;
import com.medinexus.medicore.config.CorsConfig;
import com.medinexus.medicore.config.SecurityConfig;
import com.medinexus.medicore.keycloak.KeycloakUsers;
import com.medinexus.medicore.security.jwt.FakeKeycloak;
import com.medinexus.medicore.security.jwt.TestTokens;
import com.medinexus.medicore.security.jwt.UserClaims;

import tools.jackson.databind.ObjectMapper;

/**
 * Token checks over real HTTP. A user is signed in by a Bearer token from Keycloak and by nothing else: no cookie and no
 * token that MediCore signed itself (NIT-1021). Only the account store is mocked.
 */
@SpringBootTest(classes = TokenAuthenticationIntegrationTest.TestApplication.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class TokenAuthenticationIntegrationTest {

    @Configuration(proxyBeanMethods = false)
    @EnableAutoConfiguration(exclude = DataSourceAutoConfiguration.class)
    @Import({SecurityConfig.class, CorsConfig.class, AuthenticationController.class, RegistrationController.class,
            ProfileService.class})
    static class TestApplication {
    }

    private static final String PASSWORD = "a secure password";

    private static final FakeKeycloak KEYCLOAK = new FakeKeycloak();

    @AfterAll
    static void stopKeycloak() {
        KEYCLOAK.close();
    }

    @DynamicPropertySource
    static void keycloakKeys(DynamicPropertyRegistry registry) {
        registry.add("medinexus.keycloak.jwk-set-uri", KEYCLOAK::keysUrl);
    }

    @LocalServerPort
    private int port;

    @MockitoBean
    private RegistrationService registrationService;

    @MockitoBean
    private UserRepository users;

    @MockitoBean
    private KeycloakUsers keycloakUsers;

    private final ObjectMapper json = new ObjectMapper();

    @BeforeEach
    void storedAccount() {
        when(users.findById(42L)).thenReturn(Optional.of(account(42L, "user@example.com", Role.PATIENT, "Anna",
                "Testsson")));
    }

    private HttpRequest.Builder request(String path) {
        return HttpRequest.newBuilder(URI.create("http://localhost:" + port + path));
    }

    private HttpResponse<String> send(HttpClient client, HttpRequest request) throws Exception {
        return client.send(request, HttpResponse.BodyHandlers.ofString());
    }

    /** POST the way MediPortal does since NIT-338: JSON, no CSRF token. */
    private HttpResponse<String> mediPortalPost(HttpClient client, String path, String body) throws Exception {
        return send(client, request(path)
                .header("Content-Type", "application/json")
                .POST(body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(body))
                .build());
    }

    private HttpResponse<String> me(HttpClient client) throws Exception {
        return send(client, request("/api/auth/me").GET().build());
    }

    private HttpResponse<String> meWithToken(String token) throws Exception {
        try (HttpClient fresh = HttpClient.newHttpClient()) {
            return send(fresh, request("/api/auth/me").header("Authorization", "Bearer " + token).GET().build());
        }
    }

    @Test
    void aKeycloakTokenOfAnExistingAccountSignsIn() throws Exception {
        try (HttpClient client = HttpClient.newHttpClient()) {
            HttpResponse<String> me = send(client, request("/api/auth/me")
                    .header("Authorization", "Bearer " + KEYCLOAK.token("PATIENT", 42)).GET().build());
            assertThat(me.statusCode()).isEqualTo(200);
            assertThat(json.readTree(me.body()).get("id").asLong()).isEqualTo(42);
            assertThat(me.headers().allValues("set-cookie")).isEmpty();

            HttpResponse<String> noAccount = send(client, request("/api/auth/me").header("Authorization",
                    "Bearer " + KEYCLOAK.token("PATIENT", 42, claims -> claims.claim("account_id", null))).GET().build());
            assertThat(noAccount.statusCode()).isEqualTo(401);

            HttpResponse<String> deleted = send(client, request("/api/auth/me")
                    .header("Authorization", "Bearer " + KEYCLOAK.token("PATIENT", 43)).GET().build());
            assertThat(deleted.statusCode()).as("no such account").isEqualTo(401);
        }
    }

    @Test
    void theOldLoginNoLongerWorks() throws Exception {
        UserClaims patient = new UserClaims(42L, "user@example.com", Role.PATIENT, null, null, null, null);
        assertThat(meWithToken(TestTokens.oldLoginToken(patient)).statusCode()).isEqualTo(401);
        try (HttpClient client = HttpClient.newHttpClient()) {
            for (String token : List.of(TestTokens.oldLoginToken(patient), KEYCLOAK.token("PATIENT", 42))) {
                assertThat(send(client, request("/api/auth/me").header("Cookie", "medicore_token=" + token).GET()
                        .build()).statusCode()).as("a cookie is not read").isEqualTo(401);
            }
            assertThat(mediPortalPost(client, "/api/auth/login",
                    "{\"email\":\"user@example.com\",\"password\":\"a secure password\"}").statusCode()).isEqualTo(401);
        }
    }

    @Test
    void forgedExpiredAndTamperedTokensAreRejected() throws Exception {
        // Signed with another key that uses the real key's id: a forgery.
        String forged = FakeKeycloak.sign(FakeKeycloak.newKey(KEYCLOAK.key().getKeyID()),
                FakeKeycloak.claims("PATIENT", 42, claims -> { }));
        assertThat(meWithToken(forged).statusCode()).isEqualTo(401);

        // Expired an hour ago (beyond the 60-second clock skew).
        String expired = KEYCLOAK.token("PATIENT", 42, claims -> claims
                .issueTime(Date.from(Instant.now().minusSeconds(3900)))
                .expirationTime(Date.from(Instant.now().minusSeconds(3600))));
        assertThat(meWithToken(expired).statusCode()).isEqualTo(401);

        // A valid token whose payload was edited to claim the DOCTOR role: the signature no longer matches.
        String valid = KEYCLOAK.token("PATIENT", 42);
        String[] parts = valid.split("\\.");
        String payload = new String(Base64.getUrlDecoder().decode(parts[1]), StandardCharsets.UTF_8)
                .replace("\"PATIENT\"", "\"DOCTOR\"");
        String tampered = parts[0] + "." + Base64.getUrlEncoder().withoutPadding()
                .encodeToString(payload.getBytes(StandardCharsets.UTF_8)) + "." + parts[2];
        assertThat(meWithToken(tampered).statusCode()).isEqualTo(401);

        // Not a JWT at all.
        assertThat(meWithToken("garbage").statusCode()).isEqualTo(401);

        // The untouched token works, so the checks above failed for the right reason.
        assertThat(meWithToken(valid).statusCode()).isEqualTo(200);
    }

    @Test
    void aServiceTokenIsNotAUserSignIn() throws Exception {
        String service = TestTokens.tokens().serviceToken("clinical");
        assertThat(meWithToken(service).statusCode()).isEqualTo(403);
    }

    @Test
    void registeringDoesNotSignIn() throws Exception {
        when(registrationService.register("user@example.com", PASSWORD, Role.PATIENT, "Anna", "Testsson",
                "182003151236", null)).thenReturn(new UserDto(42L, "user@example.com", Role.PATIENT, "Anna", "Testsson"));
        try (HttpClient client = HttpClient.newHttpClient()) {
            assertThat(mediPortalPost(client, "/api/auth/register", registration(Role.PATIENT)).statusCode())
                    .isEqualTo(201);
            assertThat(me(client).statusCode()).isEqualTo(401);
        }
    }

    @Test
    void aDuplicateRegistrationWithCorrectCredentialsDoesNotSignIn() throws Exception {
        when(registrationService.register("user@example.com", PASSWORD, Role.PATIENT, "Anna", "Testsson",
                "182003151236", null)).thenThrow(new DuplicateKeyException("Email is already registered"));
        try (HttpClient client = HttpClient.newHttpClient()) {
            assertThat(mediPortalPost(client, "/api/auth/register", registration(Role.PATIENT)).statusCode())
                    .isEqualTo(409);
            assertThat(me(client).statusCode()).isEqualTo(401);
        }
    }

    @ParameterizedTest
    @CsvSource({"/v3/api-docs, 200", "/v3/api-docs.yaml, 200", "/v3/api-docs/swagger-config, 200",
            "/swagger-ui.html, 302", "/swagger-ui/index.html, 200", "/swagger-ui/swagger-ui.css, 200"})
    void documentationRemainsPublic(String path, int expectedStatus) throws Exception {
        try (HttpClient client = HttpClient.newHttpClient()) {
            assertThat(send(client, request(path).GET().build()).statusCode()).isEqualTo(expectedStatus);
        }
    }

    private static String registration(Role role) {
        return """
                {"email":"user@example.com","password":"a secure password","role":"%s","givenName":"Anna","familyName":"Testsson","personnummer":"182003151236"}
                """.formatted(role);
    }
}
