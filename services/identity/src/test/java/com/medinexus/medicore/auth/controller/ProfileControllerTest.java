package com.medinexus.medicore.auth.controller;

import static com.medinexus.medicore.common.exception.ApiErrorMatchers.apiError;
import static com.medinexus.medicore.security.jwt.TestTokens.tokenCookie;
import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.patch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import java.time.Instant;
import java.util.Optional;

import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.json.JsonCompareMode;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;

import com.medinexus.medicore.auth.dto.UserDto;
import com.medinexus.medicore.auth.entity.Role;
import com.medinexus.medicore.auth.entity.User;
import com.medinexus.medicore.auth.repository.UserRepository;
import com.medinexus.medicore.auth.service.AccountTokenService;
import com.medinexus.medicore.auth.service.AuthenticationService;
import com.medinexus.medicore.auth.service.ProfileService;
import com.medinexus.medicore.config.SecurityConfig;
import com.medinexus.medicore.keycloak.KeycloakUsers;
import com.medinexus.medicore.security.jwt.FakeKeycloak;

import jakarta.servlet.http.Cookie;

/**
 * GET/PATCH /api/auth/profile with the real security configuration, a real login cookie, signed Keycloak tokens and the real {@link ProfileService}; only the repository is mocked. Fictional data only.
 */
@WebMvcTest({ProfileController.class, AuthenticationController.class})
@Import({SecurityConfig.class, ProfileService.class, AccountTokenService.class})
class ProfileControllerTest {

    private static final String PASSWORD = "a secure password";
    private static final String LOGIN = "{\"email\":\"anna@example.test\",\"password\":\"" + PASSWORD + "\"}";

    private static final FakeKeycloak KEYCLOAK = new FakeKeycloak();

    @DynamicPropertySource
    static void keycloak(DynamicPropertyRegistry registry) {
        registry.add("medinexus.keycloak.jwk-set-uri", KEYCLOAK::keysUrl);
    }

    @AfterAll
    static void stopKeycloak() {
        KEYCLOAK.close();
    }

    @Autowired
    private MockMvc mvc;

    @MockitoBean
    private AuthenticationService authenticationService;

    @MockitoBean
    private UserRepository repository;

    @MockitoBean
    private KeycloakUsers keycloakUsers;

    private User account;

    @BeforeEach
    void storedAccount() {
        account = new User();
        ReflectionTestUtils.setField(account, "id", 7L);
        account.setEmail("anna@example.test");
        account.setPasswordHash(new BCryptPasswordEncoder(4).encode(PASSWORD));
        account.setRole(Role.PATIENT);
        account.setGivenName("Anna");
        account.setFamilyName("Testsson");
        account.setPersonnummer("200412201971");
        when(repository.findById(7L)).thenReturn(Optional.of(account));
        // Like the database: a changed e-mail is what the next read of the account returns.
        when(repository.updateEmail(eq(7L), anyString())).thenAnswer(call -> {
            account.setEmail(call.getArgument(1));
            return 1;
        });
        when(repository.updatePhoneNumber(eq(7L), any())).thenReturn(1);
    }

    /** Signs in through the real login endpoint and returns the token cookie. */
    private Cookie signIn(Role role) throws Exception {
        account.setRole(role);
        when(authenticationService.authenticate("anna@example.test", PASSWORD))
                .thenReturn(new UserDto(7L, "anna@example.test", role, "Anna", "Testsson"));
        return tokenCookie(mvc.perform(post("/api/auth/login")
                .contentType(MediaType.APPLICATION_JSON).content(LOGIN)).andExpect(status().isOk()).andReturn());
    }

    @ParameterizedTest
    @EnumSource(Role.class)
    void everyRoleReadsItsOwnAccountWithTheReadOnlyIdentity(Role role) throws Exception {
        Cookie session = signIn(role);
        mvc.perform(get("/api/auth/profile").cookie(session))
                .andExpect(status().isOk())
                .andExpect(content().json("""
                        {"givenName":"Anna","familyName":"Testsson","personnummer":"200412201971",
                         "email":"anna@example.test","phoneNumber":null,"role":"%s"}
                        """.formatted(role), JsonCompareMode.STRICT));
    }

    @ParameterizedTest
    @ValueSource(strings = {"givenName", "familyName", "personnummer", "role", "id", "fhirPatientId"})
    void identityFieldsCannotBeChanged(String field) throws Exception {
        Cookie session = signIn(Role.DOCTOR);
        mvc.perform(patch("/api/auth/profile").cookie(session).with(csrf())
                        .contentType(MediaType.APPLICATION_JSON).content("{\"" + field + "\":\"Changed\"}"))
                .andExpect(status().isBadRequest())
                .andExpect(apiError("FIELD_NOT_EDITABLE"));
        verify(repository, never()).updateEmail(anyLong(), anyString());
        verify(repository, never()).updatePhoneNumber(anyLong(), any());
    }

    private static String keycloakToken(Instant signedInAt) {
        return "Bearer " + KEYCLOAK.token("PATIENT", 7, claims -> claims.claim("auth_time", signedInAt.getEpochSecond()));
    }

    private static org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder change(String body) {
        return patch("/api/auth/profile").contentType(MediaType.APPLICATION_JSON).content(body);
    }

    @Test
    void theEmailChangesRightAfterAKeycloakLogin() throws Exception {
        String token = keycloakToken(Instant.now().minusSeconds(60));
        var answer = mvc.perform(change("{\"email\":\"anna.new@example.test\"}").header("Authorization", token))
                .andExpect(status().isOk())
                .andExpect(content().json("{\"email\":\"anna.new@example.test\",\"givenName\":\"Anna\"}")).andReturn();
        assertThat(tokenCookie(answer)).as("no second login").isNull();
        verify(repository).updateEmail(7L, "anna.new@example.test");
        verify(keycloakUsers).changeEmail(7L, "anna.new@example.test");

        // The token still has the old address; the account decides what MediPortal shows.
        mvc.perform(get("/api/auth/me").header("Authorization", token)).andExpect(content().json("""
                {"id":7,"email":"anna.new@example.test","role":"PATIENT","givenName":"Anna","familyName":"Testsson"}
                """, JsonCompareMode.STRICT));
    }

    @Test
    void anOldLoginOrTheOldCookieCannotChangeTheEmail() throws Exception {
        String email = "{\"email\":\"new@example.test\"}";
        mvc.perform(change(email).header("Authorization", keycloakToken(Instant.now().minusSeconds(600))))
                .andExpect(status().isForbidden()).andExpect(apiError("RECENT_LOGIN_REQUIRED"));
        mvc.perform(change(email).header("Authorization", "Bearer " + KEYCLOAK.token("PATIENT", 7)))
                .andExpect(status().isForbidden()).andExpect(apiError("RECENT_LOGIN_REQUIRED"));
        mvc.perform(change(email).cookie(signIn(Role.PATIENT)))
                .andExpect(status().isForbidden()).andExpect(apiError("RECENT_LOGIN_REQUIRED"));
        verify(repository, never()).updateEmail(anyLong(), anyString());
        verifyNoInteractions(keycloakUsers);
    }

    @Test
    void takenEmailsAndInvalidValuesAreRejectedWithCodes() throws Exception {
        String token = keycloakToken(Instant.now());
        when(repository.existsByEmail("taken@example.test")).thenReturn(true);
        mvc.perform(change("{\"email\":\"taken@example.test\"}").header("Authorization", token))
                .andExpect(status().isConflict()).andExpect(apiError("EMAIL_TAKEN"));
        mvc.perform(change("{\"phoneNumber\":\"12\"}").header("Authorization", token))
                .andExpect(status().isBadRequest()).andExpect(apiError("PHONE_INVALID"));
        mvc.perform(change("{").header("Authorization", token)).andExpect(status().isBadRequest());
        verify(repository, never()).updateEmail(anyLong(), anyString());
    }

    @Test
    void thePhoneNumberIsSavedNormalized() throws Exception {
        Cookie session = signIn(Role.DOCTOR);
        mvc.perform(patch("/api/auth/profile").cookie(session).with(csrf()).contentType(MediaType.APPLICATION_JSON)
                        .content("{\"phoneNumber\":\"+46 70-123 45 67\"}"))
                .andExpect(status().isOk()).andExpect(content().json("{\"phoneNumber\":\"+46701234567\"}"));
        verify(repository).updatePhoneNumber(7L, "+46701234567");
    }

    @Test
    void thePasswordIsNotChangedHereAnyMore() throws Exception {
        mvc.perform(post("/api/auth/password").cookie(signIn(Role.PATIENT)).contentType(MediaType.APPLICATION_JSON)
                .content("{}")).andExpect(status().isForbidden());
    }

    @Test
    void anonymousRequestsAndOtherMethodsAreRejected() throws Exception {
        mvc.perform(get("/api/auth/profile")).andExpect(status().isUnauthorized());
        mvc.perform(patch("/api/auth/profile").with(csrf()).contentType(MediaType.APPLICATION_JSON)
                .content("{\"phoneNumber\":\"0701234567\"}")).andExpect(status().isUnauthorized());

        Cookie session = signIn(Role.STAFF);
        mvc.perform(put("/api/auth/profile").cookie(session).with(csrf()).contentType(MediaType.APPLICATION_JSON)
                .content("{}")).andExpect(status().isForbidden());
        verify(repository, never()).updatePhoneNumber(anyLong(), any());
    }
}
