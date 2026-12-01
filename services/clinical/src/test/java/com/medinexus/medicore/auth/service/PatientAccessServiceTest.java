package com.medinexus.medicore.auth.service;

import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import java.util.Optional;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.security.access.AccessDeniedException;

import com.medinexus.medicore.auth.dto.UserDto;
import com.medinexus.medicore.auth.entity.Role;

/** Patient-level access from the verified JWT claims (D1): a PATIENT only ever reaches their own Patient. */
class PatientAccessServiceTest {

    private final SignedInAccounts accounts = mock(SignedInAccounts.class);
    private final PatientAccessService access = new PatientAccessService(accounts);

    private UserDto signedIn(long id, Role role, String fhirPatientId) {
        when(accounts.findById(id)).thenReturn(Optional.of(
                new ClinicalAccount(id, "user@example.test", role, fhirPatientId, null)));
        return new UserDto(id, "user@example.test", role);
    }

    @Test
    void aPatientReachesOnlyThePatientInTheirOwnClaim() {
        UserDto patient = signedIn(8L, Role.PATIENT, "syn-patient-1");
        assertThatCode(() -> access.checkPatientAccess(patient, "syn-patient-1")).doesNotThrowAnyException();
        assertThatThrownBy(() -> access.checkPatientAccess(patient, "syn-patient-2"))
                .isInstanceOf(AccessDeniedException.class);
    }

    @Test
    void anUnlinkedPatientReachesNoPatient() {
        UserDto patient = signedIn(8L, Role.PATIENT, null);
        assertThatThrownBy(() -> access.checkPatientAccess(patient, "syn-patient-1"))
                .isInstanceOf(AccessDeniedException.class);
    }

    @ParameterizedTest
    @EnumSource(value = Role.class, names = {"DOCTOR", "STAFF"})
    void cliniciansReachAnyPatientTheCallerChecks(Role role) {
        // The registry check ("is this one of MediCore's Patients") is each service's job, after this one.
        UserDto clinician = signedIn(7L, role, null);
        assertThatCode(() -> access.checkPatientAccess(clinician, "syn-patient-1")).doesNotThrowAnyException();
    }

    @Test
    void withoutAVerifiedAccountNothingIsReachable() {
        when(accounts.findById(9L)).thenReturn(Optional.empty());
        assertThatThrownBy(() -> access.checkPatientAccess(new UserDto(9L, "x@example.test", Role.DOCTOR),
                "syn-patient-1")).isInstanceOf(AccessDeniedException.class);
    }

    @ParameterizedTest
    @ValueSource(strings = {"", "Patient/1", "a b", "../x", "x_y"})
    void invalidPrincipalsAndIdsAreDeniedWithoutLookingUpTheAccount(String badId) {
        assertThatThrownBy(() -> access.checkPatientAccess(new UserDto(7L, "x@example.test", Role.DOCTOR), badId))
                .isInstanceOf(AccessDeniedException.class);
        assertThatThrownBy(() -> access.checkPatientAccess(null, "syn-patient-1"))
                .isInstanceOf(AccessDeniedException.class);
        assertThatThrownBy(() -> access.checkPatientAccess(new UserDto(0L, "x@example.test", Role.DOCTOR),
                "syn-patient-1")).isInstanceOf(AccessDeniedException.class);
        verifyNoInteractions(accounts);
    }
}
