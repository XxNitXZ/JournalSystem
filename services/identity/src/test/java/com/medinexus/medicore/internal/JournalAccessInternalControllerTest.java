package com.medinexus.medicore.internal;

import static com.medinexus.medicore.common.exception.ApiErrorMatchers.genericError;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.json.JsonCompareMode;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;

import com.medinexus.medicore.auth.entity.Role;
import com.medinexus.medicore.config.SecurityConfig;
import com.medinexus.medicore.journalaccess.JournalAccessMatcher;
import com.medinexus.medicore.security.jwt.TestTokens;
import com.medinexus.medicore.security.jwt.UserClaims;

/** D3 (NIT-333): Clinical tells Identity a Patient was registered or imported. Fictional data only. */
@WebMvcTest(JournalAccessInternalController.class)
@Import(SecurityConfig.class)
class JournalAccessInternalControllerTest {
    @DynamicPropertySource
    static void keycloakKeys(DynamicPropertyRegistry registry) {
        registry.add("medinexus.keycloak.jwk-set-uri", TestTokens::keysUrl);
    }

    private static final String PATH = "/internal/journal-access/patient-registered";
    private static final String BODY = "{\"fhirPatientId\":\"syn-new\",\"personnummer\":\"200412201971\"}";

    @Autowired
    private MockMvc mvc;

    @MockitoBean
    private JournalAccessMatcher matcher;
    private static MockHttpServletRequestBuilder asClinical(String body) {
        return post(PATH).header("Authorization", "Bearer " + TestTokens.tokens().serviceToken("clinical"))
                .contentType(MediaType.APPLICATION_JSON).content(body);
    }

    @Test
    void aWaitingRequestIsMatchedAgainThroughTheSafePath() throws Exception {
        when(matcher.onPatientImported("200412201971")).thenReturn(true);
        mvc.perform(asClinical(BODY)).andExpect(status().isOk())
                .andExpect(content().json("{\"matched\":true}", JsonCompareMode.STRICT));
        // The re-match that checks ambiguity through C1 - never the direct attach, never a new request.
        verify(matcher).onPatientImported("200412201971");
    }

    @Test
    void withoutAWaitingRequestNothingIsMatched() throws Exception {
        when(matcher.onPatientImported("200412201971")).thenReturn(false);
        mvc.perform(asClinical(BODY)).andExpect(status().isOk())
                .andExpect(content().json("{\"matched\":false}", JsonCompareMode.STRICT));
    }

    @ParameterizedTest
    @ValueSource(strings = {"{}", "{\"fhirPatientId\":\"syn-new\"}", "{\"personnummer\":\"200412201971\"}",
            "{\"fhirPatientId\":\"bad_id\",\"personnummer\":\"200412201971\"}",
            "{\"fhirPatientId\":\"syn-new\",\"personnummer\":\"20041220-1971\"}",
            "{\"fhirPatientId\":\"syn-new\",\"personnummer\":\"200413201971\"}",
            "{\"fhirPatientId\":\"syn-new\",\"personnummer\":200412201971}",
            "{\"fhirPatientId\":\"syn-new\",\"personnummer\":\"200412201971\",\"accountId\":7}", "not json"})
    void malformedRequestsAre400WithoutMatching(String body) throws Exception {
        mvc.perform(asClinical(body)).andExpect(status().isBadRequest()).andExpect(genericError());
        verifyNoInteractions(matcher);
    }

    @ParameterizedTest
    @EnumSource(Role.class)
    void onlyServiceTokensGetIn(Role role) throws Exception {
        mvc.perform(post(PATH).contentType(MediaType.APPLICATION_JSON).content(BODY))
                .andExpect(status().isUnauthorized()).andExpect(genericError());
        mvc.perform(post(PATH).contentType(MediaType.APPLICATION_JSON).content(BODY).header("Authorization", TestTokens.bearer(
                new UserClaims(42L, "user@example.test", role, null, null, null, null))))
                .andExpect(status().isForbidden()).andExpect(genericError());
        verifyNoInteractions(matcher);
    }
}
