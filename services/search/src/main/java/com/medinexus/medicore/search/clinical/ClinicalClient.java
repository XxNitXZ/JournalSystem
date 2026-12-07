package com.medinexus.medicore.search.clinical;

import java.util.List;

import org.eclipse.microprofile.rest.client.inject.RegisterRestClient;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;

import io.smallrye.mutiny.Uni;
import jakarta.ws.rs.GET;
import jakarta.ws.rs.HeaderParam;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.Produces;
import jakarta.ws.rs.core.MediaType;

/**
 * Reactive client for Clinical's internal API (docs/architecture.md §12). Base URL and timeouts:
 * {@code quarkus.rest-client.clinical.*}. {@code /internal/**} accepts only service tokens and isn't routed by the
 * Ingress. Failures are translated with UpstreamFailure.from, like FHIR's.
 */
@RegisterRestClient(configKey = "clinical")
@Path("/internal/patients")
@Produces(MediaType.APPLICATION_JSON)
public interface ClinicalClient {

    /** C5: the FHIR ids of the patients known to MediCore. */
    @GET
    @Path("/registered-ids")
    Uni<RegisteredIds> registeredIds(@HeaderParam("Authorization") String authorization);

    /** C5's answer. {@code ids} is required: an answer without it is a broken contract, not "no patients". */
    @JsonIgnoreProperties(ignoreUnknown = true)
    record RegisteredIds(List<String> ids) {
    }
}
