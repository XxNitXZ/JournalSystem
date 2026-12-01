package com.medinexus.medicore.auth.service;

import org.springframework.security.access.AccessDeniedException;
import org.springframework.stereotype.Service;

import com.medinexus.medicore.auth.dto.UserDto;
import com.medinexus.medicore.auth.entity.Role;

/**
 * Ownership check only; callers must separately enforce operation-specific role restrictions. Same rule as Lab 1,
 * but the account comes from the verified JWT ({@link SignedInAccounts}, docs/architecture.md D1) instead of
 * {@code users}: DOCTOR and STAFF may open any Patient (the registry check is the caller's), a PATIENT only the Patient
 * in their own {@code fhirPatientId} claim. A patient id in the URL never grants access by itself.
 */
@Service
public class PatientAccessService {

    private final SignedInAccounts accounts;

    public PatientAccessService(SignedInAccounts accounts) {
        this.accounts = accounts;
    }

    /** The principal must come from the authenticated security context, never request input. */
    public void checkPatientAccess(UserDto principal, String patientId) {
        if (principal == null || principal.id() == null || principal.id() <= 0
                || patientId == null || !patientId.matches("[A-Za-z0-9.-]{1,64}")) {
            throw denied();
        }
        ClinicalAccount account = accounts.findById(principal.id()).orElseThrow(PatientAccessService::denied);
        Role role = account.role();
        if (role == Role.DOCTOR || role == Role.STAFF) return;
        if (role == Role.PATIENT && patientId.equals(account.fhirPatientId())) return;
        throw denied();
    }

    private static AccessDeniedException denied() {
        return new AccessDeniedException("Access denied");
    }
}
