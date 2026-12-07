package com.medinexus.medicore.search.patient;

import java.util.List;

import org.eclipse.microprofile.openapi.annotations.media.Schema;

/** A patient in a search result. Fields FHIR doesn't have are null. */
@Schema(description = "A registered patient found by the search")
public record PatientSummary(
        @Schema(description = "FHIR Patient id") String id,
        @Schema(description = "Display name", examples = "Anna Andersson") String name,
        @Schema(description = "Birth date as in FHIR (YYYY-MM-DD)") String birthDate,
        @Schema(description = "FHIR gender: male, female, other or unknown") String gender,
        @Schema(description = "12-digit personnummer, if the patient has exactly one valid one") String personnummer) {

    /** One page of patients. {@code hasMore}: ask again with {@code offset + limit} for the next. */
    @Schema(description = "One page of patients")
    public record Page(List<PatientSummary> items, int limit, int offset, boolean hasMore) {

        static Page empty(int limit, int offset) {
            return new Page(List.of(), limit, offset, false);
        }
    }
}
