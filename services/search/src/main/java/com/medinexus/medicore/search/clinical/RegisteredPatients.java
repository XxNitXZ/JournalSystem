package com.medinexus.medicore.search.clinical;

import java.util.List;

import org.eclipse.microprofile.rest.client.inject.RestClient;
import org.jboss.logging.Logger;

import com.medinexus.medicore.search.fhir.UpstreamFailure;
import com.medinexus.medicore.search.security.ServiceTokens;

import io.smallrye.mutiny.Uni;
import jakarta.enterprise.context.ApplicationScoped;

/**
 * The patients registered in MediCore, which every Search result is limited to (C5, docs/architecture.md §12). Used by
 * the patient search (NIT-353/354) and a doctor's patients and encounters (NIT-356/357).
 */
@ApplicationScoped
public class RegisteredPatients {

    private static final Logger LOG = Logger.getLogger(RegisteredPatients.class);
    /** FHIR resource ids: letters, digits, '-' and '.', at most 64. Anything else from Clinical is ignored. */
    public static final String FHIR_ID = "[A-Za-z0-9.-]{1,64}";

    private final ClinicalClient clinical;
    private final ServiceTokens serviceTokens;

    public RegisteredPatients(@RestClient ClinicalClient clinical, ServiceTokens serviceTokens) {
        this.clinical = clinical;
        this.serviceTokens = serviceTokens;
    }

    /** The registered FHIR Patient ids, sorted as Clinical returns them. Failures become UpstreamFailure. */
    public Uni<List<String>> ids() {
        return clinical.registeredIds(serviceTokens.bearer())
                .onFailure().transform(UpstreamFailure::from)
                .onFailure(UpstreamFailure.class).invoke(f -> LOG.warnf("Clinical registered-ids failed: %s", f.getMessage()))
                .map(RegisteredPatients::validIds);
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

    /** {@code Patient/a,Patient/b}: the value of a FHIR {@code subject} parameter for these ids (comma = OR). */
    public static String asSubjects(List<String> ids) {
        return String.join(",", ids.stream().map(id -> "Patient/" + id).toList());
    }
}
