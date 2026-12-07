package com.medinexus.medicore.search.practitioner;

import java.util.ArrayList;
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

import io.smallrye.mutiny.Uni;
import jakarta.enterprise.context.ApplicationScoped;

/**
 * A practitioner's Encounters with registered patients, with those patients (NIT-356/357). One FHIR query with
 * {@code _include=Encounter:subject} returns Encounters ("match") and their Patients ("include"); every page is read,
 * up to MAX_PAGES (more is an error, not a silent cut). Only registered patients, and Encounters of registered
 * patients, are kept.
 */
@ApplicationScoped
public class EncounterSearch {

    private static final Logger LOG = Logger.getLogger(EncounterSearch.class);
    static final int PAGE = 1000;
    static final int MAX_PAGES = 10;
    static final String INCLUDE_SUBJECT = "Encounter:subject";

    /**
     * @param encounters the Encounters, whose subject is a registered patient
     * @param patients   those patients by id
     */
    public record Result(List<FhirBundle.Resource> encounters, Map<String, FhirBundle.Resource> patients) {

        static final Result EMPTY = new Result(List.of(), Map.of());
    }

    private final RegisteredPatients registry;
    private final FhirClient fhir;

    public EncounterSearch(RegisteredPatients registry, @RestClient FhirClient fhir) {
        this.registry = registry;
        this.fhir = fhir;
    }

    /**
     * @param practitionerId a validated FHIR Practitioner id
     * @param dateParams     FHIR {@code date} parameters ({@code ge…}, {@code lt…}), or null for all dates
     */
    public Uni<Result> find(String practitionerId, List<String> dateParams) {
        return registry.ids()
                .chain(ids -> ids.isEmpty()
                        ? Uni.createFrom().item(Result.EMPTY)
                        : page("Practitioner/" + practitionerId, RegisteredPatients.asSubjects(ids), dateParams,
                                Set.copyOf(ids), 0, new ArrayList<>(), new LinkedHashMap<>())
                                .onFailure().transform(UpstreamFailure::from)
                                .onFailure(UpstreamFailure.class)
                                .invoke(f -> LOG.warnf("FHIR encounter search failed: %s", f.getMessage())));
    }

    private Uni<Result> page(String participant, String subjects, List<String> dateParams, Set<String> registered,
                             int page, List<FhirBundle.Resource> encounters, Map<String, FhirBundle.Resource> patients) {
        return fhir.searchEncounters(participant, subjects, dateParams, INCLUDE_SUBJECT, PAGE, page * PAGE, "_id")
                .chain(bundle -> {
                    if (bundle == null || !bundle.isSearchSet()) {
                        throw new UpstreamFailure(UpstreamFailure.Type.INVALID, "not a searchset Bundle");
                    }
                    for (FhirBundle.Entry entry : bundle.entries()) {
                        FhirBundle.Resource r = entry.resource();
                        if (r == null || r.id() == null) {
                            continue;
                        }
                        if ("Patient".equals(r.resourceType()) && registered.contains(r.id())) {
                            patients.putIfAbsent(r.id(), r);
                        } else if ("Encounter".equals(r.resourceType()) && r.subject() != null
                                && r.subject().patientId() != null && registered.contains(r.subject().patientId())) {
                            encounters.add(r);
                        }
                    }
                    if (!bundle.hasNextPage()) {
                        return Uni.createFrom().item(new Result(List.copyOf(encounters), Map.copyOf(patients)));
                    }
                    if (page + 1 >= MAX_PAGES) {
                        throw new UpstreamFailure(UpstreamFailure.Type.INVALID, "more Encounters than the page cap");
                    }
                    return page(participant, subjects, dateParams, registered, page + 1, encounters, patients);
                });
    }
}
