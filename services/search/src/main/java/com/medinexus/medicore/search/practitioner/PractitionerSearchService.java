package com.medinexus.medicore.search.practitioner;

import java.util.List;
import java.util.Objects;
import java.util.stream.Collectors;
import java.util.stream.Stream;

import org.eclipse.microprofile.rest.client.inject.RestClient;
import org.jboss.logging.Logger;

import com.medinexus.medicore.search.fhir.FhirBundle;
import com.medinexus.medicore.search.fhir.FhirBundle.HumanName;
import com.medinexus.medicore.search.fhir.FhirClient;
import com.medinexus.medicore.search.fhir.FhirFailure;

import io.smallrye.mutiny.Uni;
import jakarta.enterprise.context.ApplicationScoped;

/**
 * Practitioner search (US-05.01; used by US-05.03). Builds a chain on the FHIR call instead of waiting for it:
 * call FHIR → check and convert the Bundle → translate failures. No thread blocks while FHIR answers.
 */
@ApplicationScoped
public class PractitionerSearchService {

    private static final Logger LOG = Logger.getLogger(PractitionerSearchService.class);
    static final String SORT = "family,given,_id";

    private final FhirClient fhir;

    public PractitionerSearchService(@RestClient FhirClient fhir) {
        this.fhir = fhir;
    }

    public Uni<PractitionerPage> search(String name, int limit, int offset) {
        return fhir.searchPractitioners(name, limit, offset, SORT, "name")
                .map(bundle -> toPage(bundle, limit, offset))
                .onFailure().transform(FhirFailure::from)
                // Only the failure type is logged: never the search text (it may be a person's name).
                .onFailure(FhirFailure.class).invoke(f -> LOG.warnf("FHIR practitioner search failed: %s", f.getMessage()));
    }

    private static PractitionerPage toPage(FhirBundle bundle, int limit, int offset) {
        if (bundle == null || !bundle.isSearchSet()) {
            throw new FhirFailure(FhirFailure.Type.INVALID, "not a searchset Bundle");
        }
        List<PractitionerSummary> items = bundle.entries().stream()
                .filter(e -> e.search() == null || e.search().mode() == null || "match".equals(e.search().mode()))
                .map(FhirBundle.Entry::resource)
                .filter(r -> r != null && "Practitioner".equals(r.resourceType()) && r.id() != null)
                .map(r -> new PractitionerSummary(r.id(), displayName(r.names())))
                .toList();
        return new PractitionerPage(items, limit, offset, bundle.hasNextPage());
    }

    /** The official name if there is one, else the first; "Given Family", or the name's text; null if none. */
    static String displayName(List<HumanName> names) {
        HumanName chosen = names.stream().filter(n -> "official".equals(n.use())).findFirst()
                .orElse(names.isEmpty() ? null : names.get(0));
        if (chosen == null) {
            return null;
        }
        String built = Stream.concat(chosen.given() == null ? Stream.empty() : chosen.given().stream(),
                        Stream.of(chosen.family()))
                .filter(Objects::nonNull).map(String::strip).filter(s -> !s.isEmpty())
                .collect(Collectors.joining(" "));
        return built.isEmpty() ? chosen.text() : built;
    }
}
