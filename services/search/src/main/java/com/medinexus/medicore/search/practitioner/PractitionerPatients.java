package com.medinexus.medicore.search.practitioner;

import java.util.List;

import org.eclipse.microprofile.openapi.annotations.media.Schema;

import com.medinexus.medicore.search.patient.PatientSummary;

/** A doctor's registered patients (NIT-356), each once, sorted by name. */
@Schema(description = "A practitioner's registered patients, from their Encounters")
public record PractitionerPatients(
        @Schema(description = "The FHIR Practitioner id (\"me\" resolved to the caller's)") String practitionerId,
        List<PatientSummary> items) {
}
