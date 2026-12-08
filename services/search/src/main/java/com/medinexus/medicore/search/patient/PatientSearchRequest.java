package com.medinexus.medicore.search.patient;

import org.eclipse.microprofile.openapi.annotations.enums.SchemaType;
import org.eclipse.microprofile.openapi.annotations.media.Schema;

import java.time.LocalDate;

import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.Pattern;

/**
 * The body of {@code POST /api/search/patients}. A body instead of query parameters so that a personnummer never
 * appears in a URL: Envoy's access log and the browser history record full URLs (the same reason Clinical's patient
 * search is a POST). At least one main criterion (name, identifier, condition) is required; gender and the birth-date
 * range only narrow it (NIT-354). Every given value must match. limit and offset are optional.
 *
 * <p>The OpenAPI schema gets simpler patterns than the server's: Swagger UI uses JavaScript RegExps without the
 * {@code u} flag, which don't understand {@code \p{L}}. The server enforces the real ones.
 */
@Schema(description = "Patient search criteria: at least one of name, identifier and condition; gender and the "
        + "birth-date range only narrow the search")
public record PatientSearchRequest(

        @Schema(description = "Name or start of names, e.g. \"ander\" or \"Maja Skog\" (every word must match): "
                + "2-100 letters, spaces, hyphens and apostrophes, starting and ending with a letter",
                examples = "Maja Skog", type = SchemaType.STRING, minLength = 2, maxLength = 100,
                pattern = "^\\S(.*\\S)?$")
        @Pattern(regexp = NAME) String name,

        @Schema(description = "Personnummer, YYYYMMDDXXXX or YYYYMMDD-XXXX", examples = "19900101-1234")
        @Pattern(regexp = IDENTIFIER) String identifier,

        @Schema(description = "Start of a condition's text, e.g. \"diabetes\" or \"hypertoni\" (FHIR matches the start "
                + "of the whole text): 2-100 letters, digits, spaces, hyphens and apostrophes",
                examples = "diabetes", type = SchemaType.STRING, minLength = 2, maxLength = 100,
                pattern = "^\\S(.*\\S)?$")
        @Pattern(regexp = CONDITION) String condition,

        @Schema(description = "FHIR gender", enumeration = {"male", "female", "other", "unknown"})
        @Pattern(regexp = GENDER) String gender,

        @Schema(description = "Earliest birth date, inclusive (YYYY-MM-DD)", examples = "1970-01-01", format = "date")
        @Pattern(regexp = DATE) String birthdateFrom,

        @Schema(description = "Latest birth date, inclusive (YYYY-MM-DD)", examples = "1989-12-31", format = "date")
        @Pattern(regexp = DATE) String birthdateTo,

        @Schema(description = "Page size, 1-50 (default 20)", defaultValue = "20")
        @Min(1) @Max(MAX_LIMIT) Integer limit,

        @Schema(description = "Number of results to skip (default 0)", defaultValue = "0")
        @Min(0) @Max(10_000) Integer offset) {

    /** Letters (any language), combining marks, spaces, hyphens, apostrophes; starts and ends with a letter. */
    public static final String NAME = "^[\\p{L}\\p{M}][\\p{L}\\p{M}'’ -]{0,98}[\\p{L}\\p{M}]$";
    /** A personnummer as typed: 12 digits, optionally YYYYMMDD-XXXX. The date is checked by Personnummer. */
    public static final String IDENTIFIER = "^[0-9]{8}-?[0-9]{4}$";
    /** Letters, digits, combining marks, spaces, hyphens, apostrophes; starts and ends with a letter or digit. */
    public static final String CONDITION = "^[\\p{L}\\p{N}][\\p{L}\\p{M}\\p{N}'’ -]{0,98}[\\p{L}\\p{M}\\p{N}]$";
    public static final String GENDER = "^(male|female|other|unknown)$";
    /** Strictly YYYY-MM-DD (Jackson's LocalDate would also take "1970-01-01T00:00" and drop the time). */
    public static final String DATE = "^[0-9]{4}-[0-9]{2}-[0-9]{2}$";
    public static final int MAX_LIMIT = 50;

    /** The birth date as a real calendar date; null if absent. @throws DateTimeException for e.g. 1970-13-01 */
    static LocalDate date(String value) {
        return value == null ? null : LocalDate.parse(value);
    }

    public LocalDate birthdateFromDate() {
        return date(birthdateFrom);
    }

    public LocalDate birthdateToDate() {
        return date(birthdateTo);
    }

    public int limitOrDefault() {
        return limit == null ? 20 : limit;
    }

    public int offsetOrDefault() {
        return offset == null ? 0 : offset;
    }
}
