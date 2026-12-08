package com.medinexus.medicore.search.patient;

import java.time.DateTimeException;
import java.time.LocalDate;
import java.util.List;

/**
 * The personnummer rules of common's {@code patient.validation.Personnummer}, which Search (Quarkus) can't depend on:
 * twelve digits, optionally written {@code YYYYMMDD-XXXX}, whose first eight are a real date. The check digit is
 * deliberately not validated, so fictional numbers work (as in Clinical). Never puts the number in a message.
 */
public final class Personnummer {

    /** FHIR identifier system for Swedish personnummer, as Clinical writes and searches it. */
    public static final String SYSTEM = "http://electronichealth.se/identifier/personnummer";

    private Personnummer() {
    }

    /** The 12-digit form of {@code YYYYMMDDXXXX} or {@code YYYYMMDD-XXXX} with a real date, otherwise null. */
    public static String canonical(String value) {
        if (value == null) {
            return null;
        }
        String stripped = value.strip();
        if (stripped.matches("[0-9]{8}-[0-9]{4}")) {
            stripped = stripped.substring(0, 8) + stripped.substring(9);
        }
        return stripped.matches("[0-9]{12}") && dateOf(stripped) != null ? stripped : null;
    }

    /**
     * The FHIR token search for a canonical personnummer: both spellings a Patient may be stored with (12 digits as
     * MediCore writes it, {@code YYYYMMDD-XXXX} as on the KTH server), OR-ed with a comma, like Clinical's search.
     */
    public static String identifierSearch(String canonical) {
        if (canonical(canonical) == null || canonical.length() != 12) {
            throw new IllegalArgumentException("A valid Swedish personnummer is required");
        }
        return String.join(",", List.of(SYSTEM + "|" + canonical,
                SYSTEM + "|" + canonical.substring(0, 8) + "-" + canonical.substring(8)));
    }

    private static LocalDate dateOf(String digits) {
        try {
            return LocalDate.of(Integer.parseInt(digits.substring(0, 4)), Integer.parseInt(digits.substring(4, 6)),
                    Integer.parseInt(digits.substring(6, 8)));
        } catch (DateTimeException e) {
            return null;
        }
    }
}
