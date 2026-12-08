package com.medinexus.medicore.search.practitioner;

import org.eclipse.microprofile.openapi.annotations.media.Schema;

/** A practitioner in a search result: the FHIR id and a display name ("Given Family"; null if FHIR has none). */
@Schema(description = "A practitioner found by the search")
public record PractitionerSummary(
        @Schema(description = "FHIR Practitioner id", examples = "9237") String id,
        @Schema(description = "Display name", examples = "Ana Martinez") String name) {
}
