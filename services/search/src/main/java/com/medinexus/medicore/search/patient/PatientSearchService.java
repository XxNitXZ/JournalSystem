package com.medinexus.medicore.search.patient;

import java.util.List;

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
 * Patient search by name and/or personnummer (NIT-353), only among the patients registered in MediCore.
 *
 * <p>Two calls, chained without blocking: ask Clinical for the registered ids (C5), then search FHIR restricted to
 * those ids ({@code _id}). No registered patients → an empty page, and FHIR isn't called.
 */
@ApplicationScoped
public class PatientSearchService {

    private static final Logger LOG = Logger.getLogger(PatientSearchService.class);
    static final String SORT = "family,given,birthdate,_id";
    static final String ELEMENTS = "name,identifier,birthDate,gender";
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
     * @param name         validated name, or null
     * @param personnummer canonical 12-digit personnummer, or null; at least one of the two is set (SearchResource)
     */
    public Uni<PatientSummary.Page> search(String name, String personnummer, int limit, int offset) {
        String identifier = personnummer == null ? null : Personnummer.identifierSearch(personnummer);
        return clinical.registeredIds(serviceTokens.bearer())
                .onFailure().transform(UpstreamFailure::from)
                .onFailure(UpstreamFailure.class).invoke(f -> LOG.warnf("Clinical registered-ids failed: %s", f.getMessage()))
                .map(PatientSearchService::validIds)
                .chain(ids -> ids.isEmpty()
                        ? Uni.createFrom().item(PatientSummary.Page.empty(limit, offset))
                        : fhir.searchPatients(String.join(",", ids), FhirBundle.nameParts(name), identifier, limit, offset, SORT, ELEMENTS)
                                .map(bundle -> toPage(bundle, limit, offset))
                                .onFailure().transform(UpstreamFailure::from)
                                // Only the failure type is logged: never the name or personnummer searched for.
                                .onFailure(UpstreamFailure.class)
                                .invoke(f -> LOG.warnf("FHIR patient search failed: %s", f.getMessage())));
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
