package com.medinexus.medicore.auth.service;

import com.medinexus.medicore.auth.entity.Role;

/**
 * The signed-in account as Clinical knows it: only what the verified JWT says (docs/architecture.md D1). Clinical has
 * no accounts table; it never reads Identity's {@code users}.
 *
 * @param id                 account id ({@code sub}, identity.users.id)
 * @param email              the account's e-mail ({@code email} claim)
 * @param role               PATIENT, DOCTOR or STAFF ({@code role} claim)
 * @param fhirPatientId      the FHIR Patient the account is linked to after approved journal access, or null
 * @param fhirPractitionerId the FHIR Practitioner a DOCTOR/STAFF account is linked to, or null
 */
public record ClinicalAccount(Long id, String email, Role role, String fhirPatientId, String fhirPractitionerId) {
}
