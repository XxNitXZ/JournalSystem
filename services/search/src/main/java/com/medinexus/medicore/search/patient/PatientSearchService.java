package com.medinexus.medicore.search.patient;

import java.util.List;
import java.util.Set;
import java.util.TreeSet;
import java.util.stream.Collectors;

import org.eclipse.microprofile.rest.client.inject.RestClient;
import org.jboss.logging.Logger;

import com.medinexus.medicore.search.clinical.ClinicalClient;
import com.medinexus.medicore.search.fhir.FhirBundle;
import com.medinexus.medicore.search.fhir.FhirClient;
import com.medinexus.medicore.search.fhir.UpstreamFailure;
import com.medinexus.medicore.search.security.ServiceTokens;

import io.smallrye.mutiny.Uni;
import jakarta.enterprise.context.ApplicationScoped;

/**
 * Patient search by name, personnummer (NIT-353), condition, gender and birth date (NIT-354), only among the patients
 * registered in MediCore: every FHIR query is restricted to the ids Clinical returns (C5).
 */
@ApplicationScoped
public class PatientSearchService {

    private static final Logger LOG = Logger.getLogger(PatientSearchService.class);
    static final String SORT = "family,given,birthdate,_id";
    static final String ELEMENTS = "name,identifier,birthDate,gender";
    /** Conditions per FHIR page (KTH accepts 1000) and the most pages read for one search. */
    static final int CONDITION_PAGE = 1000;
    static final int MAX_CONDITION_PAGES = 10;
    /**
     * Diagnoses that aren't true: recorded by mistake, or ruled out. A patient whose only "diabetes" is one of these
     * doesn't have diabetes, so these Conditions don't count in a condition search.
     */
    static final List<String> NOT_VALID_DIAGNOSES = List.of("entered-in-error", "refuted");
    /** FHIR resource ids: letters, digits, '-' and '.', at most 64. Anything else from Clinical is ignored. */
    private static final String FHIR_ID = "[A-Za-z0-9.-]{1,64}";

    private final ClinicalClient clinical;
    private final FhirClient fhir;
    private final ServiceTokens serviceTokens;

    public PatientSearchService(@RestClient ClinicalClient clinical, @RestClient FhirClient fhir,
                                ServiceTokens serviceTokens) {
        this.clinical = clinical;
        this.fhir = fhir;
        this.serviceTokens = serviceTokens;
    }

    /**
     * Up to three calls, chained without blocking:
     * <ol>
     *   <li>Clinical C5: the registered ids;</li>
     *   <li>only with a condition: the Conditions whose text starts with it, among those patients, reduced to the
     *       distinct patients they belong to (NIT-354: each patient once);</li>
     *   <li>the Patient search over the remaining ids, with name, personnummer, gender and birth-date range, paged.</li>
     * </ol>
     * An empty id list at any step gives an empty page without calling FHIR again.
     */
    public Uni<PatientSummary.Page> search(PatientCriteria criteria, int limit, int offset) {
        String identifier = criteria.personnummer() == null ? null : Personnummer.identifierSearch(criteria.personnummer());
        return clinical.registeredIds(serviceTokens.bearer())
                .onFailure().transform(UpstreamFailure::from)
                .onFailure(UpstreamFailure.class).invoke(f -> LOG.warnf("Clinical registered-ids failed: %s", f.getMessage()))
                .map(PatientSearchService::validIds)
                .chain(ids -> ids.isEmpty() || criteria.condition() == null
                        ? Uni.createFrom().item(ids)
                        : withCondition(ids, criteria.condition()))
                .chain(ids -> ids.isEmpty()
                        ? Uni.createFrom().item(PatientSummary.Page.empty(limit, offset))
                        : fhir.searchPatients(String.join(",", ids), FhirBundle.nameParts(criteria.name()), identifier,
                                        criteria.gender(), criteria.birthdateParams(), limit, offset, SORT, ELEMENTS)
                                .map(bundle -> toPage(bundle, limit, offset))
                                .onFailure().transform(UpstreamFailure::from)
                                // Only the failure type is logged: never what was searched for.
                                .onFailure(UpstreamFailure.class)
                                .invoke(f -> LOG.warnf("FHIR patient search failed: %s", f.getMessage())));
    }

    /**
     * The registered patients that have a Condition whose text starts with {@code condition}, each once, sorted.
     * Conditions marked entered-in-error or refuted don't count.
     */
    Uni<List<String>> withCondition(List<String> registered, String condition) {
        String subjects = registered.stream().map(id -> "Patient/" + id).collect(Collectors.joining(","));
        return conditionSubjects(condition, subjects, Set.copyOf(registered), 0, new TreeSet<>())
                .onFailure().transform(UpstreamFailure::from)
                .onFailure(UpstreamFailure.class).invoke(f -> LOG.warnf("FHIR condition search failed: %s", f.getMessage()));
    }

    /**
     * One page of matching Conditions; their patients are added to {@code found}. While FHIR says there is a next
     * page, the next one is fetched (offset paging), up to MAX_CONDITION_PAGES: a patient missing from the result
     * because of a cut-off would be worse than an error. Only ids in {@code registered} are kept.
     */
    private Uni<List<String>> conditionSubjects(String condition, String subjects, Set<String> registered, int page,
                                                Set<String> found) {
        return fhir.searchConditions(condition, subjects, NOT_VALID_DIAGNOSES, CONDITION_PAGE, page * CONDITION_PAGE, "_id", "subject")
                .chain(bundle -> {
                    if (bundle == null || !bundle.isSearchSet()) {
                        throw new UpstreamFailure(UpstreamFailure.Type.INVALID, "not a searchset Bundle");
                    }
                    bundle.entries().stream()
                            .map(FhirBundle.Entry::resource)
                            .filter(r -> r != null && "Condition".equals(r.resourceType()) && r.subject() != null)
                            .map(r -> r.subject().patientId())
                            .filter(id -> id != null && registered.contains(id))
                            .forEach(found::add);
                    if (!bundle.hasNextPage()) {
                        return Uni.createFrom().item(List.copyOf(found));
                    }
                    if (page + 1 >= MAX_CONDITION_PAGES) {
                        throw new UpstreamFailure(UpstreamFailure.Type.INVALID, "more Conditions than the page cap");
                    }
                    return conditionSubjects(condition, subjects, registered, page + 1, found);
                });
    }

    /**
     * The registered ids that are valid FHIR ids. An answer without {@code ids} is invalid (502), so a broken C5
     * contract never looks like "no registered patients". Dropped ids are logged by count only.
     */
    static List<String> validIds(ClinicalClient.RegisteredIds registered) {
        if (registered == null || registered.ids() == null) {
            throw new UpstreamFailure(UpstreamFailure.Type.INVALID, "C5 answer without ids");
        }
        List<String> valid = registered.ids().stream().filter(id -> id != null && id.matches(FHIR_ID)).toList();
        if (valid.size() < registered.ids().size()) {
            LOG.warnf("C5 returned %d id(s) that aren't FHIR ids; ignored", registered.ids().size() - valid.size());
        }
        return valid;
    }

    private static PatientSummary.Page toPage(FhirBundle bundle, int limit, int offset) {
        if (bundle == null || !bundle.isSearchSet()) {
            throw new UpstreamFailure(UpstreamFailure.Type.INVALID, "not a searchset Bundle");
        }
        List<PatientSummary> items = bundle.entries().stream()
                .filter(e -> e.search() == null || e.search().mode() == null || "match".equals(e.search().mode()))
                .map(FhirBundle.Entry::resource)
                .filter(r -> r != null && "Patient".equals(r.resourceType()) && r.id() != null)
                .map(r -> new PatientSummary(r.id(), FhirBundle.displayName(r.names()), r.birthDate(), r.gender(),
                        personnummer(r)))
                .toList();
        return new PatientSummary.Page(items, limit, offset, bundle.hasNextPage());
    }

    /** The personnummer under MediCore's system, if the Patient has exactly one valid value; otherwise null. */
    static String personnummer(FhirBundle.Resource patient) {
        List<String> values = patient.identifiers().stream()
                .filter(i -> Personnummer.SYSTEM.equals(i.system()))
                .map(i -> Personnummer.canonical(i.value()))
                .distinct()
                .toList();
        return values.size() == 1 ? values.get(0) : null;
    }
}
