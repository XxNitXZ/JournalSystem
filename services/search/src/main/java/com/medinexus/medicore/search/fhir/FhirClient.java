package com.medinexus.medicore.search.fhir;

import org.eclipse.microprofile.rest.client.inject.RegisterRestClient;

import io.smallrye.mutiny.Uni;
import jakarta.ws.rs.GET;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.Produces;
import jakarta.ws.rs.QueryParam;

/**
 * Reactive client for the external FHIR server. Quarkus generates the HTTP code from this interface; the base URL and
 * timeouts come from {@code quarkus.rest-client.fhir.*} in application.properties.
 *
 * <p>Every method returns a {@link Uni}: the call is sent and the thread is freed at once; the Uni completes when FHIR
 * answers. A non-2xx answer fails the Uni with a {@code WebApplicationException}, a connection problem or timeout with
 * a {@code ProcessingException}. Callers translate both with {@link FhirFailure#from}, so FHIR's own status never
 * reaches our clients.
 */
@RegisterRestClient(configKey = "fhir")
@Produces("application/fhir+json")
public interface FhirClient {

    /**
     * {@code GET /Practitioner?name=…}: FHIR's name search matches the start of any part of the name, ignoring case.
     * Sorted so that offset paging is stable; {@code _elements=name} asks FHIR to send only the names.
     */
    @GET
    @Path("/Practitioner")
    Uni<FhirBundle> searchPractitioners(@QueryParam("name") String name,
                                        @QueryParam("_count") int count,
                                        @QueryParam("_offset") int offset,
                                        @QueryParam("_sort") String sort,
                                        @QueryParam("_elements") String elements);
}
