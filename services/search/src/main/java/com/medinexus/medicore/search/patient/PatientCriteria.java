package com.medinexus.medicore.search.patient;

import java.time.LocalDate;
import java.util.ArrayList;
import java.util.List;

/**
 * A validated patient search (SearchResource has checked every value). At least one main criterion (name, personnummer,
 * condition) is set; gender and the birth-date range only narrow it.
 *
 * @param name          name words to match, or null
 * @param personnummer  canonical 12-digit personnummer, or null
 * @param condition     start of a Condition's text, or null
 * @param gender        FHIR gender (male, female, other, unknown), or null
 * @param birthdateFrom earliest birth date (inclusive), or null
 * @param birthdateTo   latest birth date (inclusive), or null
 */
public record PatientCriteria(String name, String personnummer, String condition, String gender,
                              LocalDate birthdateFrom, LocalDate birthdateTo) {

    /** FHIR's {@code birthdate} values: {@code ge<from>} and/or {@code le<to>} (both must hold); null for no range. */
    List<String> birthdateParams() {
        List<String> params = new ArrayList<>(2);
        if (birthdateFrom != null) {
            params.add("ge" + birthdateFrom);
        }
        if (birthdateTo != null) {
            params.add("le" + birthdateTo);
        }
        return params.isEmpty() ? null : List.copyOf(params);
    }
}
