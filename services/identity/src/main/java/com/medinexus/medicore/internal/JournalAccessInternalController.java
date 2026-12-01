package com.medinexus.medicore.internal;

import java.util.Map;
import java.util.Set;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.medinexus.medicore.common.exception.ApiError;
import com.medinexus.medicore.journalaccess.JournalAccessMatcher;
import com.medinexus.medicore.patient.validation.Personnummer;

/**
 * Identity's internal journal access API for Clinical (docs/architecture.md D3). Only service tokens get in
 * ({@code /internal/**} in SecurityConfig).
 *
 * <p>{@code POST /internal/journal-access/patient-registered {"fhirPatientId","personnummer"}}: Clinical has just
 * registered or imported a Patient with this personnummer. If the unlinked PATIENT account with that personnummer has
 * a request AWAITING_RECORD, it is matched again and becomes PENDING only if exactly one free registered Patient has
 * the personnummer ({@link JournalAccessMatcher#onPatientImported}, which asks Clinical through C1). Never creates a
 * request and never links an account: a doctor still approves. Answers {@code 200 {"matched": true|false}}.
 *
 * <p>Registrations and imports take the same path. Lab 1 attached a newly <em>registered</em> Patient directly; going
 * through the same ambiguity check as an import is at least as strict, so a request is never attached to one of two
 * records with the same personnummer.
 */
@RestController
@RequestMapping("/internal/journal-access")
public class JournalAccessInternalController {

    /** The answer: whether a waiting request became PENDING. */
    public record MatchResult(boolean matched) {
    }

    private static final String FHIR_ID = "[A-Za-z0-9.-]{1,64}";
    private static final Set<String> FIELDS = Set.of("fhirPatientId", "personnummer");

    private final JournalAccessMatcher matcher;

    public JournalAccessInternalController(JournalAccessMatcher matcher) {
        this.matcher = matcher;
    }

    @PostMapping("/patient-registered")
    public MatchResult patientRegistered(@RequestBody Map<String, Object> body) {
        if (body == null || !FIELDS.equals(body.keySet())
                || !(body.get("fhirPatientId") instanceof String fhirPatientId) || !fhirPatientId.matches(FHIR_ID)
                || !(body.get("personnummer") instanceof String personnummer) || !Personnummer.isValid(personnummer)) {
            throw new IllegalArgumentException("Invalid request");
        }
        return new MatchResult(matcher.onPatientImported(personnummer));
    }

    @ExceptionHandler(IllegalArgumentException.class)
    public ResponseEntity<ApiError> invalid() {
        return ApiError.response(HttpStatus.BAD_REQUEST);
    }
}
