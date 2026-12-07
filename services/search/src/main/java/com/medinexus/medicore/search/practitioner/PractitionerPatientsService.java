package com.medinexus.medicore.search.practitioner;

import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

import org.eclipse.microprofile.rest.client.inject.RestClient;
import org.jboss.logging.Logger;

import com.medinexus.medicore.search.clinical.RegisteredPatients;
import com.medinexus.medicore.search.fhir.FhirBundle;
import com.medinexus.medicore.search.fhir.FhirClient;
import com.medinexus.medicore.search.fhir.UpstreamFailure;
import com.medinexus.medicore.search.patient.PatientSummary;

import io.smallrye.mutiny.Uni;
import jakarta.enterprise.context.ApplicationScoped;

/**
 * A doctor's patients (NIT-356): the registered patients they share an Encounter with, found through the Encounter's
 * participant. One Encounter query with {@code _include=Encounter:subject} returns the Encounters and their Patients
 * together; every page is read, then each patient is listed once, sorted by name.
 */
@ApplicationScoped
public class PractitionerPatientsService {

    private static final Logger LOG = Logger.getLogger(PractitionerPatientsService.class);
    static final int ENCOUNTER_PAGE = 1000;
    static final int MAX_ENCOUNTER_PAGES = 10;
    static final String INCLUDE_SUBJECT = "Encounter:subject";

    /** Family name, then given names, then birth date, then id: the same order as the patient search. */
    static final Comparator<FhirBundle.Resource> BY_NAME = Comparator
            .comparing((FhirBundle.Resource p) -> nameOf(p).family() == null ? "" : nameOf(p).family(),
                    String.CASE_INSENSITIVE_ORDER)
            .thenComparing(p -> nameOf(p).given() == null ? "" : String.join(" ", nameOf(p).given()),
                    String.CASE_INSENSITIVE_ORDER)
            .thenComparing(p -> p.birthDate() == null ? "" : p.birthDate())
            .thenComparing(FhirBundle.Resource::id);

    private final RegisteredPatients registry;
    private final FhirClient fhir;

    public PractitionerPatientsService(RegisteredPatients registry, @RestClient FhirClient fhir) {
        this.registry = registry;
        this.fhir = fhir;
    }

    /** @param practitionerId a validated FHIR Practitioner id (SearchResource resolved "me") */
    public Uni<PractitionerPatients> patients(String practitionerId) {
        return registry.ids()
                .chain(ids -> ids.isEmpty()
                        ? Uni.createFrom().item(List.<FhirBundle.Resource>of())
                        : includedPatients("Practitioner/" + practitionerId, RegisteredPatients.asSubjects(ids),
                                Set.copyOf(ids), 0, new LinkedHashMap<>())
                                .onFailure().transform(UpstreamFailure::from)
                                .onFailure(UpstreamFailure.class)
                                .invoke(f -> LOG.warnf("FHIR encounter search failed: %s", f.getMessage())))
                .map(patients -> new PractitionerPatients(practitionerId,
                        patients.stream().sorted(BY_NAME).map(PatientSummary::of).toList()));
    }

    /**
     * One page of Encounters; the registered Patients included with them are added to {@code found} (by id, so each
     * once). While FHIR has a next page it is read too, up to MAX_ENCOUNTER_PAGES; more is an error, not a silent cut.
     */
    private Uni<List<FhirBundle.Resource>> includedPatients(String participant, String subjects, Set<String> registered,
                                                           int page, Map<String, FhirBundle.Resource> found) {
        return fhir.searchEncounters(participant, subjects, null, INCLUDE_SUBJECT, ENCOUNTER_PAGE,
                        page * ENCOUNTER_PAGE, "_id")
                .chain(bundle -> {
                    if (bundle == null || !bundle.isSearchSet()) {
                        throw new UpstreamFailure(UpstreamFailure.Type.INVALID, "not a searchset Bundle");
                    }
                    bundle.entries().stream()
                            .map(FhirBundle.Entry::resource)
                            .filter(r -> r != null && "Patient".equals(r.resourceType()) && r.id() != null
                                    && registered.contains(r.id()))
                            .forEach(p -> found.putIfAbsent(p.id(), p));
                    if (!bundle.hasNextPage()) {
                        return Uni.createFrom().item(List.copyOf(found.values()));
                    }
                    if (page + 1 >= MAX_ENCOUNTER_PAGES) {
                        throw new UpstreamFailure(UpstreamFailure.Type.INVALID, "more Encounters than the page cap");
                    }
                    return includedPatients(participant, subjects, registered, page + 1, found);
                });
    }

    private static FhirBundle.HumanName nameOf(FhirBundle.Resource patient) {
        List<FhirBundle.HumanName> names = patient.names();
        return names.stream().filter(n -> "official".equals(n.use())).findFirst()
                .orElse(names.isEmpty() ? new FhirBundle.HumanName(null, null, null, null) : names.get(0));
    }
}
