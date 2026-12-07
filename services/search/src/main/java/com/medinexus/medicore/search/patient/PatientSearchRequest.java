package com.medinexus.medicore.search.patient;

import org.eclipse.microprofile.openapi.annotations.enums.SchemaType;
import org.eclipse.microprofile.openapi.annotations.media.Schema;

import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.Pattern;

/**
 * The body of {@code POST /api/search/patients}. A body instead of query parameters so that a personnummer never
 * appears in a URL: Envoy's access log and the browser history record full URLs (the same reason Clinical's patient
 * search is a POST). Give a name, an identifier, or both; limit and offset are optional.
 *
 * <p>The OpenAPI schema gets simpler patterns than the server's: Swagger UI uses JavaScript RegExps without the
 * {@code u} flag, which don't understand {@code \p{L}}. The server enforces the real ones.
 */
@Schema(description = "Patient search criteria: at least one of name and identifier")
public record PatientSearchRequest(

        @Schema(description = "Name or start of names, e.g. \"ander\" or \"Maja Skog\" (every word must match): "
                + "2-100 letters, spaces, hyphens and apostrophes, starting and ending with a letter",
                examples = "Maja Skog", type = SchemaType.STRING, minLength = 2, maxLength = 100,
                pattern = "^\\S(.*\\S)?$")
        @Pattern(regexp = NAME) String name,

        @Schema(description = "Personnummer, YYYYMMDDXXXX or YYYYMMDD-XXXX", examples = "19900101-1234")
        @Pattern(regexp = IDENTIFIER) String identifier,

        @Schema(description = "Page size, 1-50 (default 20)", defaultValue = "20")
        @Min(1) @Max(MAX_LIMIT) Integer limit,

        @Schema(description = "Number of results to skip (default 0)", defaultValue = "0")
        @Min(0) @Max(10_000) Integer offset) {

    /** Letters (any language), combining marks, spaces, hyphens, apostrophes; starts and ends with a letter. */
    public static final String NAME = "^[\\p{L}\\p{M}][\\p{L}\\p{M}'’ -]{0,98}[\\p{L}\\p{M}]$";
    /** A personnummer as typed: 12 digits, optionally YYYYMMDD-XXXX. The date is checked by Personnummer. */
    public static final String IDENTIFIER = "^[0-9]{8}-?[0-9]{4}$";
    public static final int MAX_LIMIT = 50;

    public int limitOrDefault() {
        return limit == null ? 20 : limit;
    }

    public int offsetOrDefault() {
        return offset == null ? 0 : offset;
    }
}
