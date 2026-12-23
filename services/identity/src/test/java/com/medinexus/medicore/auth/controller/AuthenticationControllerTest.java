package com.medinexus.medicore.auth.controller;

import static com.medinexus.medicore.auth.TestAccounts.account;
import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import java.util.Optional;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.json.JsonCompareMode;
import org.springframework.test.web.servlet.MockMvc;

import com.medinexus.medicore.auth.entity.Role;
import com.medinexus.medicore.auth.repository.UserRepository;
import com.medinexus.medicore.auth.service.ProfileService;
import com.medinexus.medicore.config.SecurityConfig;
import com.medinexus.medicore.keycloak.KeycloakUsers;
import com.medinexus.medicore.security.jwt.TestTokens;
import com.medinexus.medicore.security.jwt.UserClaims;

/** {@code GET /api/auth/me} with a token from Keycloak. */
@WebMvcTest(AuthenticationController.class)
@Import({SecurityConfig.class, ProfileService.class})
class AuthenticationControllerTest {

    @DynamicPropertySource
    static void keycloakKeys(DynamicPropertyRegistry registry) {
        registry.add("medinexus.keycloak.jwk-set-uri", TestTokens::keysUrl);
    }

    @Autowired
    private MockMvc mvc;

    @MockitoBean
    private UserRepository users;

    @MockitoBean
    private KeycloakUsers keycloak;

    private static String bearer(Role role) {
        return TestTokens.bearer(new UserClaims(42L, "old@example.com", role, "Old", "Name", null, null));
    }

    @ParameterizedTest
    @EnumSource(Role.class)
    void meIsTheStoredAccountNotTheTokensCopy(Role role) throws Exception {
        when(users.findById(42L)).thenReturn(Optional.of(account(42L, "new@example.com", role, "Anna", "Testsson")));
        var answer = mvc.perform(get("/api/auth/me").header("Authorization", bearer(role)))
                .andExpect(status().isOk())
                .andExpect(content().json("""
                        {"id":42,"email":"new@example.com","role":"%s","givenName":"Anna","familyName":"Testsson"}
                        """.formatted(role), JsonCompareMode.STRICT)).andReturn();
        assertThat(answer.getResponse().getCookies()).isEmpty();
    }

    @Test
    void aDeletedAccountIs401() throws Exception {
        when(users.findById(42L)).thenReturn(Optional.empty());
        mvc.perform(get("/api/auth/me").header("Authorization", bearer(Role.PATIENT)))
                .andExpect(status().isUnauthorized());
    }
}
