package com.medinexus.medicore.medicalrecord.controller;

import static com.medinexus.medicore.common.exception.ApiErrorMatchers.apiError;
import static com.medinexus.medicore.common.exception.ApiErrorMatchers.genericError;
import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import java.util.List;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;

import com.medinexus.medicore.auth.dto.UserDto;
import com.medinexus.medicore.auth.entity.Role;
import com.medinexus.medicore.config.SecurityConfig;
import com.medinexus.medicore.fhir.client.FhirServerException;
import com.medinexus.medicore.medicalrecord.dto.CreateObservationRequest;
import com.medinexus.medicore.medicalrecord.dto.NewObservationRequest;
import com.medinexus.medicore.medicalrecord.dto.ObservationSearchResult;
import com.medinexus.medicore.medicalrecord.service.ObservationService;
import com.medinexus.medicore.patient.service.OwnPatientRecordException;
import com.medinexus.medicore.patient.service.PatientNotFoundException;
import com.medinexus.medicore.security.jwt.TestTokens;
import com.medinexus.medicore.security.jwt.UserClaims;

/**
 * NIT-334: the Observation endpoints over the real security filter chain with real (test-signed) JWTs; the service
 * is mocked (its rules are in ObservationServiceTest). Fictional data only.
 */
@WebMvcTest(ObservationController.class)
@Import(SecurityConfig.class)
class ObservationControllerTest {

    @DynamicPropertySource
    static void keycloakKeys(DynamicPropertyRegistry registry) {
        registry.add("medinexus.keycloak.jwk-set-uri", TestTokens::keysUrl);
    }

    private static final String BODY = """
            {"status":"FINAL","code":{"text":"Body weight"},"effectiveDateTime":"2026-11-10T09:00:00+01:00",
             "valueQuantity":{"value":72.5,"unit":"kg","system":"http://unitsofmeasure.org","code":"kg"}}
            """;

    @Autowired
    private MockMvc mvc;

    @MockitoBean
    private ObservationService service;

    private static UserDto user(Role role) {
        return new UserDto(42L, "user@example.test", role, "Anna", "Testsson");
    }

    private static MockHttpServletRequestBuilder as(Role role, MockHttpServletRequestBuilder request) {
        return request.header("Authorization", TestTokens.bearer(new UserClaims(42L, "user@example.test", role, "Anna", "Testsson",
                role == Role.PATIENT ? "syn-patient-1" : null, null)));
    }

    @ParameterizedTest
    @EnumSource(value = Role.class, names = {"DOCTOR", "STAFF"})
    void cliniciansRecordAnObservationForThePatientInThePath(Role role) throws Exception {
        mvc.perform(as(role, post("/api/patients/syn-patient-1/observations"))
                        .contentType(MediaType.APPLICATION_JSON).content(BODY))
                .andExpect(status().isCreated())
                .andExpect(header().string("Location", "/api/patients/syn-patient-1/observations"));
        ArgumentCaptor<NewObservationRequest> sent = ArgumentCaptor.forClass(NewObservationRequest.class);
        verify(service).create(eq(user(role)), eq("syn-patient-1"), sent.capture());
        assertThat(sent.getValue().status()).isEqualTo(CreateObservationRequest.Status.FINAL);
        assertThat(sent.getValue().code().text()).isEqualTo("Body weight");
        assertThat(sent.getValue().valueQuantity().unit()).isEqualTo("kg");
    }

    @ParameterizedTest
    @ValueSource(strings = {"{\"patientId\":\"syn-other\",\"status\":\"FINAL\"}", "{\"subject\":\"Patient/x\"}",
            "not json", "{\"status\":\"NOT_A_STATUS\"}"})
    void unknownFieldsAndUnreadableBodiesAre400WithoutReachingTheService(String body) throws Exception {
        // The patient comes only from the path: a body that names another patient is rejected, not used.
        mvc.perform(as(Role.DOCTOR, post("/api/patients/syn-patient-1/observations"))
                        .contentType(MediaType.APPLICATION_JSON).content(body))
                .andExpect(status().isBadRequest()).andExpect(genericError());
        verifyNoInteractions(service);
    }

    @Test
    void aPatientReadsOwnObservationsButNeverWritesOrReadsByPatientId() throws Exception {
        when(service.listOwn(user(Role.PATIENT))).thenReturn(new ObservationSearchResult(List.of(), true, 0));
        mvc.perform(as(Role.PATIENT, get("/api/patients/me/observations")))
                .andExpect(status().isOk()).andExpect(jsonPath("$.complete").value(true));

        mvc.perform(as(Role.PATIENT, post("/api/patients/syn-patient-1/observations"))
                .contentType(MediaType.APPLICATION_JSON).content(BODY)).andExpect(status().isForbidden());
        mvc.perform(as(Role.PATIENT, get("/api/patients/syn-patient-1/observations"))).andExpect(status().isForbidden());
        verify(service, org.mockito.Mockito.never()).create(any(), any(), any());
        verify(service, org.mockito.Mockito.never()).listForPatient(any(), any());
    }

    @Test
    void cliniciansHaveNoOwnObservationsAndServicesNoUserAccess() throws Exception {
        mvc.perform(as(Role.DOCTOR, get("/api/patients/me/observations"))).andExpect(status().isForbidden());
        mvc.perform(get("/api/patients/syn-patient-1/observations")
                        .header("Authorization", "Bearer " + TestTokens.tokens().serviceToken("identity")))
                .andExpect(status().isForbidden());
        mvc.perform(get("/api/patients/syn-patient-1/observations")).andExpect(status().isUnauthorized());
        verifyNoInteractions(service);
    }

    @Test
    void serviceOutcomesMapToTheDocumentedStatuses() throws Exception {
        when(service.listOwn(any())).thenThrow(new OwnPatientRecordException("RECORD_NOT_LINKED"));
        mvc.perform(as(Role.PATIENT, get("/api/patients/me/observations")))
                .andExpect(status().isNotFound()).andExpect(apiError("RECORD_NOT_LINKED"));

        when(service.listForPatient(any(), eq("syn-missing"))).thenThrow(new PatientNotFoundException());
        mvc.perform(as(Role.DOCTOR, get("/api/patients/syn-missing/observations"))).andExpect(status().isNotFound());

        when(service.listForPatient(any(), eq("syn-denied"))).thenThrow(new AccessDeniedException("x"));
        mvc.perform(as(Role.DOCTOR, get("/api/patients/syn-denied/observations"))).andExpect(status().isForbidden());

        record Case(FhirServerException.Type type, int status) {
        }
        for (Case c : List.of(new Case(FhirServerException.Type.TIMEOUT, 503),
                new Case(FhirServerException.Type.UNAVAILABLE, 503), new Case(FhirServerException.Type.CLIENT_ERROR, 422),
                new Case(FhirServerException.Type.INVALID_RESPONSE, 502), new Case(FhirServerException.Type.SERVER_ERROR, 502))) {
            String id = "syn-" + c.type().name().toLowerCase().replace('_', '-');
            when(service.listForPatient(any(), eq(id)))
                    .thenThrow(new FhirServerException("observation-search", c.type(), null, List.of(), null));
            mvc.perform(as(Role.STAFF, get("/api/patients/" + id + "/observations")))
                    .andExpect(status().is(c.status())).andExpect(genericError());
        }
    }
}
