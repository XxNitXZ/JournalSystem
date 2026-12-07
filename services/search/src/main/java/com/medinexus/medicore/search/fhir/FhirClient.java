package com.medinexus.medicore.search.fhir;

import org.eclipse.microprofile.rest.client.inject.RegisterRestClient;

import io.smallrye.mutiny.Uni;
import jakarta.ws.rs.Consumes;
import jakarta.ws.rs.FormParam;
import jakarta.ws.rs.GET;
import jakarta.ws.rs.POST;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.Produces;
import jakarta.ws.rs.QueryParam;
import jakarta.ws.rs.core.MediaType;

import java.util.List;

/**
 * Reactive client for the external FHIR server. A name is sent as one {@code name} parameter per word: FHIR matches
 * each value against the start of any single name part, and repeated parameters must all match, so "Maja Skog"
 * finds given "Maja" + family "Skog" (one value "Maja Skog" would find nobody).
 * Quarkus generates the HTTP code from this interface; the base URL and
 * timeouts come from {@code quarkus.rest-client.fhir.*} in application.properties.
 *
 * <p>Every method returns a {@link Uni}: the call is sent and the thread is freed at once; the Uni completes when FHIR
 * answers. A non-2xx answer fails the Uni with a {@code WebApplicationException}, a connection problem or timeout with
 * a {@code ProcessingException}. Callers translate both with {@link UpstreamFailure#from}, so FHIR's own status never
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
    Uni<FhirBundle> searchPractitioners(@QueryParam("name") List<String> nameParts,
                                        @QueryParam("_count") int count,
                                        @QueryParam("_offset") int offset,
                                        @QueryParam("_sort") String sort,
                                        @QueryParam("_elements") String elements);

    /**
     * {@code POST /Patient/_search} (FHIR's form-encoded search, NIT-353). POST because {@code _id} lists every
     * registered patient, which would make a GET URL too long once many are registered. Each value is its own encoded
     * form parameter, never joined into a URL; a null parameter is left out. {@code name} matches the start of any
     * name part ("ander" finds "Andersson"); {@code identifier} is a token search ({@code system|value}, comma = OR).
     */
    @POST
    @Path("/Patient/_search")
    @Consumes(MediaType.APPLICATION_FORM_URLENCODED)
    Uni<FhirBundle> searchPatients(@FormParam("_id") String ids,
                                   @FormParam("name") List<String> nameParts,
                                   @FormParam("identifier") String identifier,
                                   @FormParam("_count") int count,
                                   @FormParam("_offset") int offset,
                                   @FormParam("_sort") String sort,
                                   @FormParam("_elements") String elements);
}
