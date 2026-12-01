package com.medinexus.medicore.identityapi;

import java.util.List;
import java.util.Map;
import java.util.Optional;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.RestClient;

import com.medinexus.medicore.common.http.ServiceClients;

/**
 * Clinical's only way to learn about accounts (docs/architecture.md D3, D5): Identity's internal API, called with a
 * service token and the timeouts of {@link ServiceClients} (3 s connect, 10 s read, no retries).
 *
 * <p>A "not found" answer is part of the result ({@code Optional.empty()}). Every other failure is thrown:
 * {@code ResourceAccessException} when Identity is unreachable or too slow, {@code RestClientResponseException} when
 * it answers with an error. Each caller decides whether it can carry on without Identity.
 */
@Component
public class IdentityClient {

    /** D5: the contact details of the PATIENT account linked to a FHIR Patient. */
    public record Contact(String email, String phoneNumber) {
    }

    record PractitionerIds(List<String> ids) {
    }

    record MatchResult(boolean matched) {
    }

    private final RestClient identity;

    public IdentityClient(ServiceClients clients, @Value("${medinexus.identity.url}") String identityUrl) {
        this.identity = clients.forService(identityUrl);
    }

    /** D5: the linked PATIENT account's e-mail and phone; empty if no PATIENT account is linked to this Patient. */
    public Optional<Contact> linkedContact(String fhirPatientId) {
        try {
            return Optional.ofNullable(identity.get().uri("/internal/users/by-fhir-patient/{id}/contact", fhirPatientId)
                    .retrieve().body(Contact.class));
        } catch (HttpClientErrorException.NotFound noLinkedAccount) {
            return Optional.empty();
        }
    }

    /** D5: the FHIR Practitioner ids linked to DOCTOR and STAFF accounts (the Practitioners that belong to MediCore). */
    public List<String> clinicianPractitionerIds() {
        PractitionerIds result = identity.get().uri("/internal/users/clinician-practitioner-ids").retrieve()
                .body(PractitionerIds.class);
        return result == null || result.ids() == null ? List.of() : List.copyOf(result.ids());
    }

    /**
     * D3: a Patient with this personnummer was registered or imported. Identity matches an unlinked PATIENT account's
     * request that is AWAITING_RECORD again (it never creates a request and never links an account).
     *
     * @return true if a waiting request became PENDING
     */
    public boolean patientRecordAdded(String fhirPatientId, String personnummer) {
        MatchResult result = identity.post().uri("/internal/journal-access/patient-registered")
                .body(Map.of("fhirPatientId", fhirPatientId, "personnummer", personnummer))
                .retrieve().body(MatchResult.class);
        return result != null && result.matched();
    }
}
