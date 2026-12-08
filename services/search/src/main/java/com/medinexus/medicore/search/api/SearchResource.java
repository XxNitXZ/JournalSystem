package com.medinexus.medicore.search.api;

import java.time.DateTimeException;
import java.time.LocalDate;

import org.eclipse.microprofile.jwt.JsonWebToken;
import org.eclipse.microprofile.openapi.annotations.Operation;
import org.eclipse.microprofile.openapi.annotations.enums.SchemaType;
import org.eclipse.microprofile.openapi.annotations.media.Content;
import org.eclipse.microprofile.openapi.annotations.media.Schema;
import org.eclipse.microprofile.openapi.annotations.parameters.Parameter;
import org.eclipse.microprofile.openapi.annotations.responses.APIResponse;
import org.eclipse.microprofile.openapi.annotations.tags.Tag;

import com.medinexus.medicore.search.clinical.RegisteredPatients;
import com.medinexus.medicore.search.patient.PatientCriteria;
import com.medinexus.medicore.search.patient.PatientSearchRequest;
import com.medinexus.medicore.search.patient.PatientSearchService;
import com.medinexus.medicore.search.patient.PatientSummary;
import com.medinexus.medicore.search.patient.Personnummer;
import com.medinexus.medicore.search.practitioner.PractitionerPage;
import com.medinexus.medicore.search.practitioner.PractitionerEncounters;
import com.medinexus.medicore.search.practitioner.PractitionerEncountersService;
import com.medinexus.medicore.search.practitioner.PractitionerPatients;
import com.medinexus.medicore.search.practitioner.PractitionerPatientsService;
import com.medinexus.medicore.search.practitioner.PractitionerSearchService;
import com.medinexus.medicore.search.practitioner.StockholmDay;

import io.smallrye.mutiny.Uni;
import jakarta.annotation.security.RolesAllowed;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.ws.rs.BadRequestException;
import jakarta.ws.rs.Consumes;
import jakarta.ws.rs.DefaultValue;
import jakarta.ws.rs.GET;
import jakarta.ws.rs.POST;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.PathParam;
import jakarta.ws.rs.Produces;
import jakarta.ws.rs.QueryParam;
import jakarta.ws.rs.core.MediaType;

/**
 * The Search API under /api/search (routed by the Ingress). Methods return {@link Uni}, so Quarkus REST runs
 * them on the non-blocking event loop: the request waits for FHIR without holding a thread.
 *
 * <p>Only signed-in doctors and staff: no token gives 401, a patient's or a service token gives 403
 * (security.MediCoreClaimsCheck, api.ErrorMappers).
 */
@Path("/api/search")
@Produces(MediaType.APPLICATION_JSON)
@RolesAllowed({"DOCTOR", "STAFF"})
@Tag(name = "Search", description = "Read-only searches in FHIR")
public class SearchResource {

    /**
     * Letters (any language), combining marks, spaces, hyphens and apostrophes; 2-100 characters that start and end
     * with a letter. So blank or space-padded input is rejected, instead of reaching FHIR as an empty name (which FHIR
     * would treat as "no filter" and answer with every practitioner).
     */
    static final String NAME = "^[\\p{L}\\p{M}][\\p{L}\\p{M}'’ -]{0,98}[\\p{L}\\p{M}]$";
    static final int MAX_LIMIT = 50;

    /** A FHIR id, or "me" for the caller's own practitioner (the fhirPractitionerId claim of the login token). */
    static final String PRACTITIONER_ID = "^(me|[A-Za-z0-9.-]{1,64})$";

    private final PractitionerSearchService practitioners;
    private final PatientSearchService patients;
    private final PractitionerPatientsService practitionerPatients;
    private final PractitionerEncountersService practitionerEncounters;
    private final JsonWebToken token;

    public SearchResource(PractitionerSearchService practitioners, PatientSearchService patients,
                          PractitionerPatientsService practitionerPatients,
                          PractitionerEncountersService practitionerEncounters, JsonWebToken token) {
        this.practitioners = practitioners;
        this.patients = patients;
        this.practitionerPatients = practitionerPatients;
        this.practitionerEncounters = practitionerEncounters;
        this.token = token;
    }

    /**
     * The FHIR Practitioner id for a path value: the value itself, or for "me" the caller's {@code fhirPractitionerId}
     * claim (verified with the token). An account without one (staff, or a doctor not linked to a practitioner) can't
     * use "me": 400.
     */
    String practitionerId(String pathValue) {
        if (!"me".equals(pathValue)) {
            return pathValue;
        }
        Object claim = token.getClaim("fhirPractitionerId");
        String id = claim instanceof jakarta.json.JsonString json ? json.getString() : claim instanceof String s ? s : null;
        if (id == null || !id.matches(RegisteredPatients.FHIR_ID)) {
            throw new BadRequestException();
        }
        return id;
    }

    @GET
    @Path("/practitioners/{id}/encounters")
    @Operation(summary = "A doctor's encounters on one day",
            description = "The Encounters with registered patients where this practitioner is a participant and that start "
                    + "on the given day in Stockholm time (00:00 to 00:00, including the 23- and 25-hour days when the "
                    + "clocks change), sorted by start time, each with its patient. {id} is a FHIR Practitioner id or "
                    + "\"me\". A day without encounters gives an empty list.")
    @APIResponse(responseCode = "200", description = "The encounters (possibly none)")
    @APIResponse(responseCode = "400", description = "A missing or invalid date (YYYY-MM-DD), an invalid id, or \"me\" "
            + "for an account without a practitioner", content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "401", description = "Not signed in, or the token is invalid or expired",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "403", description = "Signed in, but not as DOCTOR or STAFF",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "502", description = "FHIR or Clinical gave an invalid answer",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "503", description = "FHIR or Clinical is unavailable",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "504", description = "FHIR or Clinical did not answer in time",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    public Uni<PractitionerEncounters> practitionerEncounters(
            @Parameter(description = "FHIR Practitioner id, or \"me\"", example = "me")
            @PathParam("id") @Pattern(regexp = PRACTITIONER_ID) String id,
            // Years 1900-9999 only: outside them the bounds aren't plain FHIR dateTimes (a "+" year above 9999,
            // local mean time offsets with seconds before 1900), which FHIR would reject.
            @Parameter(description = "The day, YYYY-MM-DD (Stockholm time), year 1900-9999", example = "2026-11-12")
            @QueryParam("date") @NotNull @Pattern(regexp = "^(19|[2-9][0-9])[0-9]{2}-[0-9]{2}-[0-9]{2}$") String date) {
        LocalDate day;
        try {
            day = LocalDate.parse(date);
        } catch (DateTimeException notARealDate) {
            throw new BadRequestException();
        }
        return practitionerEncounters.onDay(practitionerId(id), StockholmDay.of(day));
    }

    @GET
    @Path("/practitioners/{id}/patients")
    @Operation(summary = "A doctor's registered patients",
            description = "The registered patients who have an Encounter with this practitioner as participant, each once, "
                    + "sorted by family name, given name, birth date and id. {id} is a FHIR Practitioner id, or \"me\" "
                    + "for the signed-in doctor's own practitioner. An unknown id gives an empty list.")
    @APIResponse(responseCode = "200", description = "The patients (possibly none)")
    @APIResponse(responseCode = "400", description = "An invalid id, or \"me\" for an account without a practitioner",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "401", description = "Not signed in, or the token is invalid or expired",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "403", description = "Signed in, but not as DOCTOR or STAFF",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "502", description = "FHIR or Clinical gave an invalid answer",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "503", description = "FHIR or Clinical is unavailable",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "504", description = "FHIR or Clinical did not answer in time",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    public Uni<PractitionerPatients> practitionerPatients(
            @Parameter(description = "FHIR Practitioner id, or \"me\"", example = "me")
            @PathParam("id") @Pattern(regexp = PRACTITIONER_ID) String id) {
        return practitionerPatients.patients(practitionerId(id));
    }

    @GET
    @Path("/practitioners")
    @Operation(summary = "Search practitioners by name",
            description = "Matches the start of any part of the name, ignoring case. Sorted by family name, given "
                    + "name and id, so offset paging is stable.")
    @APIResponse(responseCode = "200", description = "A page of practitioners (possibly empty)")
    @APIResponse(responseCode = "400", description = "Invalid name, limit or offset",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "401", description = "Not signed in, or the token is invalid or expired",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "403", description = "Signed in, but not as DOCTOR or STAFF",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "502", description = "FHIR gave an invalid answer",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "503", description = "FHIR is unavailable",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "504", description = "FHIR did not answer in time",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    public Uni<PractitionerPage> searchPractitioners(
            // The OpenAPI schema gets a simpler pattern than the server's: Swagger UI checks input with a JavaScript
            // RegExp without the `u` flag, which doesn't understand \p{L}, so the real pattern rejected every name
            // there. The server still enforces NAME.
            @Parameter(description = "Name or start of a name: 2-100 letters (any language), spaces, hyphens and "
                    + "apostrophes, starting and ending with a letter", example = "Ana",
                    schema = @Schema(type = SchemaType.STRING, minLength = 2, maxLength = 100, pattern = "^\\S(.*\\S)?$"))
            @QueryParam("name") @NotNull @Pattern(regexp = NAME) String name,
            @Parameter(description = "Page size, 1-" + MAX_LIMIT)
            @QueryParam("limit") @DefaultValue("20") @Min(1) @Max(MAX_LIMIT) int limit,
            @Parameter(description = "Number of results to skip")
            @QueryParam("offset") @DefaultValue("0") @Min(0) @Max(10_000) int offset) {
        return practitioners.search(name, limit, offset);
    }

    @POST
    @Path("/patients")
    @Consumes(MediaType.APPLICATION_JSON)
    @Operation(summary = "Search registered patients by name, personnummer, condition, gender and birth date",
            description = "Only patients registered in MediCore. POST with a JSON body so that a personnummer never "
                    + "appears in a URL or access log. Each word of the name matches the start of a name part "
                    + "(\"ander\" finds \"Andersson\", \"Maja Skog\" needs both); the personnummer must match exactly. "
                    + "A condition matches the start of a Condition's text (\"diab\" finds \"Diabetes mellitus type 2\"); "
                    + "each patient appears once. At least one of name, personnummer and condition is required; gender "
                    + "and the birth-date range only narrow the search. Sorted by family name, given name, birth date "
                    + "and id. At most 50 per page; hasMore says whether there are more.")
    @APIResponse(responseCode = "200", description = "A page of patients (possibly empty)")
    @APIResponse(responseCode = "400", description = "No name, personnummer or condition, an invalid value, a birth-date "
            + "range that ends before it starts, or no body",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "401", description = "Not signed in, or the token is invalid or expired",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "403", description = "Signed in, but not as DOCTOR or STAFF",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "502", description = "FHIR or Clinical gave an invalid answer, or a condition matches "
            + "more than 10,000 Conditions among the registered patients (then narrow the condition text)",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "503", description = "FHIR or Clinical is unavailable",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    @APIResponse(responseCode = "504", description = "FHIR or Clinical did not answer in time",
            content = @Content(schema = @Schema(implementation = ApiError.class)))
    public Uni<PatientSummary.Page> searchPatients(@Valid PatientSearchRequest request) {
        // Never "every patient" (NIT-353): a main criterion is required; gender and birth dates only narrow (NIT-354).
        if (request == null || (request.name() == null && request.identifier() == null && request.condition() == null)) {
            throw new BadRequestException();
        }
        String personnummer = request.identifier() == null ? null : Personnummer.canonical(request.identifier());
        if (request.identifier() != null && personnummer == null) {
            throw new BadRequestException();   // 12 digits, but not a real date
        }
        LocalDate from;
        LocalDate to;
        try {
            from = request.birthdateFromDate();
            to = request.birthdateToDate();
        } catch (DateTimeException notARealDate) {
            throw new BadRequestException();
        }
        if (from != null && to != null && from.isAfter(to)) {
            throw new BadRequestException();
        }
        PatientCriteria criteria = new PatientCriteria(request.name(), personnummer, request.condition(),
                request.gender(), from, to);
        return patients.search(criteria, request.limitOrDefault(), request.offsetOrDefault());
    }
}
