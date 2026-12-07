package com.medinexus.medicore.search.practitioner;

import java.util.Comparator;
import java.util.List;

import com.medinexus.medicore.search.fhir.FhirBundle;
import com.medinexus.medicore.search.patient.PatientSummary;

import io.smallrye.mutiny.Uni;
import jakarta.enterprise.context.ApplicationScoped;

/**
 * A doctor's patients (NIT-356): the registered patients they share an Encounter with, found through the Encounter's
 * participant (EncounterSearch, all dates), each listed once, sorted by name.
 */
@ApplicationScoped
public class PractitionerPatientsService {

    /** Family name, then given names, then birth date, then id: the same order as the patient search. */
    static final Comparator<FhirBundle.Resource> BY_NAME = Comparator
            .comparing((FhirBundle.Resource p) -> nameOf(p).family() == null ? "" : nameOf(p).family(),
                    String.CASE_INSENSITIVE_ORDER)
            .thenComparing(p -> nameOf(p).given() == null ? "" : String.join(" ", nameOf(p).given()),
                    String.CASE_INSENSITIVE_ORDER)
            .thenComparing(p -> p.birthDate() == null ? "" : p.birthDate())
            .thenComparing(FhirBundle.Resource::id);

    private final EncounterSearch encounters;

    public PractitionerPatientsService(EncounterSearch encounters) {
        this.encounters = encounters;
    }

    /** @param practitionerId a validated FHIR Practitioner id (SearchResource resolved "me") */
    public Uni<PractitionerPatients> patients(String practitionerId) {
        return encounters.find(practitionerId, null)
                .map(found -> new PractitionerPatients(practitionerId, found.patients().values().stream()
                        .sorted(BY_NAME).map(PatientSummary::of).toList()));
    }

    private static FhirBundle.HumanName nameOf(FhirBundle.Resource patient) {
        List<FhirBundle.HumanName> names = patient.names();
        return names.stream().filter(n -> "official".equals(n.use())).findFirst()
                .orElse(names.isEmpty() ? new FhirBundle.HumanName(null, null, null, null) : names.get(0));
    }
}
