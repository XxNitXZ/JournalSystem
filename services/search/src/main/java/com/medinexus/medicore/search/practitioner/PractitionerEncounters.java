package com.medinexus.medicore.search.practitioner;

import java.util.List;

import org.eclipse.microprofile.openapi.annotations.media.Schema;

import com.medinexus.medicore.search.patient.PatientSummary;

/** A doctor's encounters on one day (NIT-357), sorted by start time. */
@Schema(description = "A practitioner's encounters with registered patients on one day (Stockholm time)")
public record PractitionerEncounters(
        @Schema(description = "The FHIR Practitioner id (\"me\" resolved to the caller's)") String practitionerId,
        @Schema(description = "The day, YYYY-MM-DD, in Stockholm time") String date,
        List<Item> items) {

    @Schema(description = "One encounter")
    public record Item(
            @Schema(description = "FHIR Encounter id") String id,
            @Schema(description = "Start, ISO 8601 in Stockholm time", examples = "2026-11-12T17:41+01:00") String start,
            @Schema(description = "End, ISO 8601 in Stockholm time, or null") String end,
            @Schema(description = "Type, e.g. \"Consultation\", or null") String type,
            @Schema(description = "FHIR status, e.g. \"finished\"") String status,
            PatientSummary patient) {
    }
}
