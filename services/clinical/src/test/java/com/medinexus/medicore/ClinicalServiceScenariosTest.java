package com.medinexus.medicore;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.when;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import org.hl7.fhir.r4.model.DateType;
import org.hl7.fhir.r4.model.Enumerations.AdministrativeGender;
import org.hl7.fhir.r4.model.Patient;
import org.hl7.fhir.r4.model.Practitioner;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.http.ResponseEntity;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.convention.TestBean;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.web.client.RestClient;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import com.jayway.jsonpath.JsonPath;
import com.medinexus.medicore.auth.entity.Role;
import com.medinexus.medicore.common.http.ServiceClients;
import com.medinexus.medicore.fhir.support.LocalFhirServer;
import com.medinexus.medicore.patient.registry.RegisteredPatient;
import com.medinexus.medicore.patient.registry.RegisteredPatientRepository;
import com.medinexus.medicore.patient.validation.Personnummer;
import com.medinexus.medicore.security.jwt.JwtSecurityConfig;
import com.medinexus.medicore.security.jwt.TestTokens;
import com.medinexus.medicore.security.jwt.UserClaims;

/**
 * NIT-334: workflows that cross service boundaries, run against the whole Clinical application on a real port.
 *
 * <p><b>What is real:</b> Clinical's complete Spring context (security filter chain, controllers, services, FHIR
 * clients, {@code IdentityClient} and {@code ServiceClients}), real HS256 JWTs signed with the test key, real HTTP to
 * Clinical, from Clinical to a local stateful FHIR server ({@link LocalFhirServer}) and from Clinical to Identity.
 *
 * <p><b>What is not:</b> Identity is a local fake HTTP server that answers D3/D5 as Identity's internal API does
 * (contract: {@code IdentityInternalController}, {@code JournalAccessInternalController}); it is not the Identity
 * service and has no database. The PostgreSQL registry ({@code registered_patients}) is replaced by an in-memory map
 * behind a mocked {@link RegisteredPatientRepository}, so no database is touched. {@code ServiceClients} is the
 * production class with shorter timeouts (1 s instead of 3 s/10 s) so that a hanging Identity fails fast. These are
 * therefore integration tests with mocked neighbours, not end-to-end tests with independently running services.
 * Nothing is sent to the KTH FHIR server. All data is fictional.
 */
@SpringBootTest(classes = ClinicalApplication.class, webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = "spring.autoconfigure.exclude=org.springframework.boot.jdbc.autoconfigure.DataSourceAutoConfiguration")
class ClinicalServiceScenariosTest {

    private static final String DOCTOR_PRACTITIONER = "syn-prac-1";
    private static final String OTHER_PRACTITIONER = "syn-prac-2";
    private static final String UNLINKED_PRACTITIONER = "syn-prac-3";
    private static final String OWN_PATIENT = "syn-own-1";
    private static final String OTHER_PATIENT = "syn-other-1";
    private static final String OWN_PERSONNUMMER = "198001019802";
    private static final String VISIT = """
            {"startTime":"2025-03-10T14:30:00+01:00","practitionerId":"%s","type":"CONSULTATION"}""";

    private static LocalFhirServer fhir;
    private static FakeIdentity identity;

    @DynamicPropertySource
    static void neighbours(DynamicPropertyRegistry registry) throws IOException {
        fhir = LocalFhirServer.start();
        identity = new FakeIdentity();
        registry.add("medinexus.fhir.base-url", fhir::baseUrl);
        registry.add("medinexus.fhir.connect-timeout", () -> "2s");
        registry.add("medinexus.fhir.socket-timeout", () -> "3s");
        registry.add("medinexus.fhir.connection-request-timeout", () -> "2s");
        registry.add("medinexus.identity.url", identity::baseUrl);
    }

    /** The production ServiceClients with 1 s timeouts instead of 3 s/10 s. */
    @TestBean
    private ServiceClients serviceClients;

    static ServiceClients serviceClients() {
        return new ServiceClients(TestTokens.tokens(), "clinical", Duration.ofSeconds(1), Duration.ofSeconds(1));
    }

    /** No database: the registry lives in {@link #registry}. */
    @MockitoBean
    private RegisteredPatientRepository registeredPatients;

    @LocalServerPort
    private int port;

    /** registered_patients, in memory: FHIR Patient ID to the registering account (-1 for an operator, C3). */
    private final Map<String, Long> registry = new ConcurrentHashMap<>();

    @AfterAll
    static void stopNeighbours() {
        if (identity != null) identity.close();
        if (fhir != null) fhir.close();
    }

    @BeforeEach
    void reset() {
        identity.reset();
        identity.practitionerIds = List.of(OTHER_PRACTITIONER, DOCTOR_PRACTITIONER);
        identity.contacts.put(OWN_PATIENT, "{\"email\":\"patient@example.test\",\"phoneNumber\":\"0700000001\"}");

        for (String id : List.of(OWN_PATIENT, OTHER_PATIENT)) fhir.remove("Patient", id);
        fhir.seed(patient(OWN_PATIENT, OWN_PERSONNUMMER));
        fhir.seed(patient(OTHER_PATIENT, "198202029804"));
        fhir.seed(practitioner(DOCTOR_PRACTITIONER, "Doktor", "Testsson"));
        fhir.seed(practitioner(OTHER_PRACTITIONER, "Annan", "Syntetsson"));
        fhir.seed(practitioner(UNLINKED_PRACTITIONER, "Okopplad", "Utomstående"));

        registry.clear();
        registry.put(OWN_PATIENT, 7L);
        registry.put(OTHER_PATIENT, 7L);
        when(registeredPatients.existsById(anyString())).thenAnswer(call -> registry.containsKey(call.<String>getArgument(0)));
        when(registeredPatients.saveAndFlush(any(RegisteredPatient.class))).thenAnswer(call -> {
            RegisteredPatient row = call.getArgument(0);
            registry.putIfAbsent(row.getFhirPatientId(), row.getRegisteredBy() == null ? -1L : row.getRegisteredBy());
            return row;
        });
        when(registeredPatients.insertIfAbsent(anyString(), any(), any())).thenAnswer(call -> {
            Long by = call.getArgument(1);
            return registry.putIfAbsent(call.getArgument(0), by == null ? -1L : by) == null ? 1 : 0;
        });
        when(registeredPatients.findAllFhirPatientIds()).thenAnswer(call -> List.copyOf(registry.keySet()));
    }

    // ---------- fixtures ----------

    private static Patient patient(String id, String personnummer) {
        Patient patient = new Patient();
        patient.setId(id);
        patient.addIdentifier().setSystem(Personnummer.SYSTEM).setValue(personnummer);
        patient.addName().setFamily("Syntetsson").addGiven("Patient");
        patient.setGender(AdministrativeGender.UNKNOWN);
        patient.setBirthDateElement(new DateType(personnummer.substring(0, 4) + "-" + personnummer.substring(4, 6)
                + "-" + personnummer.substring(6, 8)));
        return patient;
    }

    private static Practitioner practitioner(String id, String given, String family) {
        Practitioner practitioner = new Practitioner();
        practitioner.setId(id);
        practitioner.setActive(true);
        practitioner.addName().setFamily(family).addGiven(given);
        return practitioner;
    }

    private static String doctor() {
        return TestTokens.tokens().userToken(new UserClaims(7L, "doctor@example.test", Role.DOCTOR, "Doktor",
                "Testsson", null, DOCTOR_PRACTITIONER));
    }

    private static String staff() {
        return TestTokens.tokens().userToken(new UserClaims(8L, "staff@example.test", Role.STAFF, "Personal",
                "Testsson", null, null));
    }

    private static String patientToken(String fhirPatientId) {
        return TestTokens.tokens().userToken(new UserClaims(21L, "patient@example.test", Role.PATIENT, "Patient",
                "Syntetsson", fhirPatientId, null));
    }

    private static String serviceToken(String service) {
        return TestTokens.tokens().serviceToken(service);
    }

    private HttpResponse<String> call(String method, String path, String cookieToken, String bearerToken, String body)
            throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder(URI.create("http://localhost:" + port + path))
                .timeout(Duration.ofSeconds(20))
                .method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofString(body));
        if (body != null) request.header("Content-Type", "application/json");
        if (cookieToken != null) request.header("Cookie", TestTokens.COOKIE + "=" + cookieToken);
        if (bearerToken != null) request.header("Authorization", "Bearer " + bearerToken);
        try (HttpClient client = HttpClient.newHttpClient()) {
            return client.send(request.build(), HttpResponse.BodyHandlers.ofString());
        }
    }

    /** A signed-in browser: the token in the HttpOnly cookie, as MediPortal sends it. */
    private HttpResponse<String> asUser(String method, String path, String token, String body) throws Exception {
        return call(method, path, token, null, body);
    }

    private static <T> T json(HttpResponse<String> response, String path) {
        return JsonPath.read(response.body(), path);
    }

    // ---------- A: registration in Clinical reaches Identity (D3) ----------

    @Test
    void scenarioA_aRegisteredPatientIsCreatedInFhirRecordedAndAnnouncedToIdentity() throws Exception {
        long patientsBefore = fhir.count("Patient");
        HttpResponse<String> created = asUser("POST", "/api/patients", doctor(), """
                {"personnummer":"199001012385","family":"Testsson","given":["Tolvan"],"gender":"FEMALE"}""");

        assertThat(created.statusCode()).isEqualTo(201);
        String id = json(created, "$.id");
        assertThat(created.headers().firstValue("Location")).hasValue("/api/patients/" + id);
        assertThat(fhir.count("Patient")).isEqualTo(patientsBefore + 1);
        assertThat(fhir.stored("Patient", id)).isNotNull();
        assertThat(registry).containsEntry(id, 7L);

        // D3: exactly one call, with Clinical's service token and only the FHIR ID and personnummer.
        assertThat(identity.calls).singleElement().satisfies(d3 -> {
            assertThat(d3.method()).isEqualTo("POST");
            assertThat(d3.path()).isEqualTo("/internal/journal-access/patient-registered");
            assertThat(JsonPath.<Map<String, Object>>read(d3.body(), "$"))
                    .containsExactlyInAnyOrderEntriesOf(Map.of("fhirPatientId", id, "personnummer", "199001012385"));
            assertThat(d3.service()).isEqualTo("clinical");
        });

        // The same person again: 409 from the conditional create, nothing new in FHIR, no second D3 call.
        HttpResponse<String> again = asUser("POST", "/api/patients", staff(), """
                {"personnummer":"199001012385","family":"Testsson","given":["Tolvan"],"gender":"FEMALE"}""");
        assertThat(again.statusCode()).isEqualTo(409);
        assertThat(fhir.count("Patient")).isEqualTo(patientsBefore + 1);
        assertThat(identity.calls).hasSize(1);
    }

    @Test
    void scenarioA_patientsAndServicesCannotRegisterPatients() throws Exception {
        long patientsBefore = fhir.count("Patient");
        String body = """
                {"personnummer":"199001012385","family":"Testsson","given":["Tolvan"],"gender":"FEMALE"}""";
        assertThat(asUser("POST", "/api/patients", patientToken(OWN_PATIENT), body).statusCode()).isEqualTo(403);
        assertThat(call("POST", "/api/patients", null, serviceToken("identity"), body).statusCode()).isEqualTo(403);
        assertThat(call("POST", "/api/patients", null, null, body).statusCode()).isEqualTo(401);
        assertThat(fhir.count("Patient")).isEqualTo(patientsBefore);
        assertThat(identity.calls).isEmpty();
    }

    // ---------- B: an Identity-issued JWT decides what Clinical shows ----------

    @Test
    void scenarioB_aPatientSeesOwnRecordWithContactFromIdentity() throws Exception {
        HttpResponse<String> own = asUser("GET", "/api/patients/me", patientToken(OWN_PATIENT), null);

        assertThat(own.statusCode()).isEqualTo(200);
        assertThat(json(own, "$.id").toString()).isEqualTo(OWN_PATIENT);
        assertThat(json(own, "$.email").toString()).isEqualTo("patient@example.test");
        assertThat(identity.calls).singleElement().satisfies(d5 -> {
            assertThat(d5.path()).isEqualTo("/internal/users/by-fhir-patient/" + OWN_PATIENT + "/contact");
            assertThat(d5.service()).isEqualTo("clinical");
        });

        HttpResponse<String> visits = asUser("GET", "/api/patients/me/encounters", patientToken(OWN_PATIENT), null);
        assertThat(visits.statusCode()).isEqualTo(200);
    }

    @Test
    void scenarioB_aPatientOnlyEverReachesTheRecordInTheToken() throws Exception {
        String token = patientToken(OWN_PATIENT);
        int fhirBefore = fhir.requests().size();
        // URL tampering: another patient's ID, or even the own ID, in a clinician route.
        for (String path : List.of("/api/patients/" + OTHER_PATIENT, "/api/patients/" + OWN_PATIENT,
                "/api/patients/" + OTHER_PATIENT + "/encounters", "/api/patients/" + OTHER_PATIENT + "/observations",
                "/api/patients/" + OTHER_PATIENT + "/conditions", "/api/patients/" + OTHER_PATIENT + "/notes")) {
            HttpResponse<String> response = asUser("GET", path, token, null);
            assertThat(response.statusCode()).as(path).isEqualTo(403);
            assertThat(response.body()).as(path).doesNotContain(OTHER_PATIENT).doesNotContain("Syntetsson");
        }
        assertThat(fhir.requests().subList(fhirBefore, fhir.requests().size())).noneMatch(request -> request.contains(OTHER_PATIENT));
    }

    @Test
    void scenarioB_withoutAnApprovedLinkThereIsNoRecord() throws Exception {
        HttpResponse<String> unlinked = asUser("GET", "/api/patients/me", patientToken(null), null);
        assertThat(unlinked.statusCode()).isEqualTo(404);
        assertThat(json(unlinked, "$.code").toString()).isEqualTo("RECORD_NOT_LINKED");
        assertThat(identity.calls).isEmpty();
    }

    @Test
    void scenarioB_expiredTamperedAndForeignTokensAreRejected() throws Exception {
        String expired = TestTokens.tokens(Instant.now().minus(Duration.ofHours(2)))
                .userToken(new UserClaims(21L, "patient@example.test", Role.PATIENT, "P", "S", OWN_PATIENT, null));
        String valid = patientToken(OWN_PATIENT);
        int fhirBefore = fhir.requests().size();
        String[] parts = valid.split("\\.");
        // Same signature, payload of another patient: the signature no longer matches.
        String tampered = parts[0] + "." + patientToken(OTHER_PATIENT).split("\\.")[1] + "." + parts[2];
        for (String token : List.of(expired, tampered, "not-a-jwt")) {
            HttpResponse<String> response = asUser("GET", "/api/patients/me", token, null);
            assertThat(response.statusCode()).isEqualTo(401);
        }
        assertThat(identity.calls).isEmpty();
        assertThat(fhir.requests()).hasSize(fhirBefore);
    }

    // ---------- C: clinicians, practitioners from Identity (D5) and FHIR writes ----------

    @Test
    void scenarioC_aDoctorChoosesALinkedPractitionerAndRecordsAVisit() throws Exception {
        HttpResponse<String> options = asUser("GET", "/api/practitioners", doctor(), null);
        assertThat(options.statusCode()).isEqualTo(200);
        assertThat(JsonPath.<List<String>>read(options.body(), "$[*].id"))
                .containsExactly(DOCTOR_PRACTITIONER, OTHER_PRACTITIONER);
        assertThat(JsonPath.<Boolean>read(options.body(), "$[0].own")).isTrue();
        assertThat(identity.calls).allSatisfy(d5 -> {
            assertThat(d5.path()).isEqualTo("/internal/users/clinician-practitioner-ids");
            assertThat(d5.service()).isEqualTo("clinical");
        });

        long encountersBefore = fhir.count("Encounter");
        HttpResponse<String> created = asUser("POST", "/api/patients/" + OWN_PATIENT + "/encounters", doctor(),
                VISIT.formatted(DOCTOR_PRACTITIONER));
        assertThat(created.statusCode()).isEqualTo(201);
        assertThat(fhir.count("Encounter")).isEqualTo(encountersBefore + 1);
        assertThat(json(created, "$.practitioners[0]").toString()).isEqualTo("Doktor Testsson");

        HttpResponse<String> visits = asUser("GET", "/api/patients/" + OWN_PATIENT + "/encounters", staff(), null);
        assertThat(visits.statusCode()).isEqualTo(200);
        assertThat(visits.body()).contains(json(created, "$.id").toString());
    }

    @Test
    void scenarioC_aPractitionerThatIdentityDoesNotListCannotBeChosen() throws Exception {
        long encountersBefore = fhir.count("Encounter");
        HttpResponse<String> response = asUser("POST", "/api/patients/" + OWN_PATIENT + "/encounters", doctor(),
                VISIT.formatted(UNLINKED_PRACTITIONER));
        assertThat(response.statusCode()).isEqualTo(400);
        assertThat(json(response, "$.code").toString()).isEqualTo("PRACTITIONER_NOT_AVAILABLE");
        assertThat(fhir.count("Encounter")).isEqualTo(encountersBefore);
    }

    @Test
    void scenarioC_aPatientCannotWriteToAnyRecordNotEvenTheirOwn() throws Exception {
        long encountersBefore = fhir.count("Encounter");
        long observationsBefore = fhir.count("Observation");
        String token = patientToken(OWN_PATIENT);
        assertThat(asUser("POST", "/api/patients/" + OWN_PATIENT + "/encounters", token,
                VISIT.formatted(DOCTOR_PRACTITIONER)).statusCode()).isEqualTo(403);
        assertThat(asUser("POST", "/api/patients/" + OWN_PATIENT + "/observations", token, """
                {"status":"FINAL","code":{"text":"Body weight"},"effectiveDateTime":"2025-03-10T09:00:00+01:00",
                 "valueQuantity":{"value":72.5,"unit":"kg","system":"http://unitsofmeasure.org","code":"kg"}}""")
                .statusCode()).isEqualTo(403);
        assertThat(asUser("PATCH", "/api/patients/" + OWN_PATIENT, token, "{\"gender\":\"MALE\"}").statusCode())
                .isEqualTo(403);
        assertThat(asUser("GET", "/api/practitioners", token, null).statusCode()).isEqualTo(403);
        assertThat(fhir.count("Encounter")).isEqualTo(encountersBefore);
        assertThat(fhir.count("Observation")).isEqualTo(observationsBefore);
        assertThat(identity.calls).isEmpty();
    }

    @Test
    void scenarioC_serviceTokensAreNotUsers() throws Exception {
        for (String path : List.of("/api/patients/me", "/api/practitioners", "/api/patients/" + OWN_PATIENT)) {
            assertThat(call("GET", path, null, serviceToken("identity"), null).statusCode()).as(path).isEqualTo(403);
        }
    }

    // ---------- D: Identity unavailable ----------

    @Test
    void scenarioD_identityErrorsFailClosedForPractitionersAndVisits() throws Exception {
        identity.status = 503;
        long encountersBefore = fhir.count("Encounter");

        HttpResponse<String> options = asUser("GET", "/api/practitioners", doctor(), null);
        assertThat(options.statusCode()).isEqualTo(502);
        assertThat(options.body()).doesNotContain(DOCTOR_PRACTITIONER);

        HttpResponse<String> visit = asUser("POST", "/api/patients/" + OWN_PATIENT + "/encounters", doctor(),
                VISIT.formatted(DOCTOR_PRACTITIONER));
        assertThat(visit.statusCode()).isEqualTo(502);
        assertThat(fhir.count("Encounter")).isEqualTo(encountersBefore);
    }

    @Test
    void scenarioD_aHangingIdentityTimesOutAsServiceUnavailable() throws Exception {
        identity.hang = true;
        long encountersBefore = fhir.count("Encounter");
        long started = System.nanoTime();

        HttpResponse<String> visit = asUser("POST", "/api/patients/" + OWN_PATIENT + "/encounters", doctor(),
                VISIT.formatted(DOCTOR_PRACTITIONER));

        assertThat(visit.statusCode()).isEqualTo(503);
        assertThat(Duration.ofNanos(System.nanoTime() - started)).isLessThan(Duration.ofSeconds(8));
        assertThat(fhir.count("Encounter")).isEqualTo(encountersBefore);
    }

    @Test
    void scenarioD_readsAndRegistrationsCarryOnWithoutIdentity() throws Exception {
        identity.status = 503;

        // Own record: the e-mail from the signed-in token instead of Identity's contact details.
        HttpResponse<String> own = asUser("GET", "/api/patients/me", patientToken(OWN_PATIENT), null);
        assertThat(own.statusCode()).isEqualTo(200);
        assertThat(json(own, "$.email").toString()).isEqualTo("patient@example.test");
        assertThat((Object) json(own, "$.phoneNumber")).isNull();

        // Registration succeeds; D3 is attempted once and the match is left for later.
        HttpResponse<String> created = asUser("POST", "/api/patients", doctor(), """
                {"personnummer":"199202022388","family":"Testsson","given":["Elva"],"gender":"MALE"}""");
        assertThat(created.statusCode()).isEqualTo(201);
        assertThat(registry).containsKey(json(created, "$.id").toString());
        assertThat(identity.calls).filteredOn(c -> c.path().equals("/internal/journal-access/patient-registered"))
                .hasSize(1);
    }

    // ---------- C1–C4: Identity calls Clinical's internal API ----------

    /** Identity's side of C1–C4: the production RestClient set-up of the "identity" service. */
    private RestClient asIdentity() {
        return new ServiceClients(TestTokens.tokens(), "identity").forService("http://localhost:" + port);
    }

    private static ResponseEntity<String> exchange(RestClient.RequestHeadersSpec<?> request) {
        return request.retrieve().onStatus(status -> true, (req, res) -> { }).toEntity(String.class);
    }

    @Test
    void internalC1FindsOnlyRegisteredPatientsByPersonnummer() {
        ResponseEntity<String> found = exchange(asIdentity().get()
                .uri("/internal/patients/registered?personnummer={p}", OWN_PERSONNUMMER));
        assertThat(found.getStatusCode().value()).isEqualTo(200);
        assertThat(JsonPath.<List<String>>read(found.getBody(), "$.records[*].id"))
                .containsExactly(OWN_PATIENT);

        registry.remove(OWN_PATIENT);
        ResponseEntity<String> notRegistered = exchange(asIdentity().get()
                .uri("/internal/patients/registered?personnummer={p}", OWN_PERSONNUMMER));
        assertThat(JsonPath.<List<String>>read(notRegistered.getBody(), "$.records")).isEmpty();

        assertThat(exchange(asIdentity().get().uri("/internal/patients/registered?personnummer=abc"))
                .getStatusCode().value()).isEqualTo(400);
        assertThat(exchange(asIdentity().get().uri("/internal/patients/registered")).getStatusCode().value())
                .isEqualTo(400);
    }

    @Test
    void internalC2ReadsAKnownPatientAndNothingElse() {
        ResponseEntity<String> known = exchange(asIdentity().get().uri("/internal/patients/{id}", OWN_PATIENT));
        assertThat(known.getStatusCode().value()).isEqualTo(200);
        assertThat(JsonPath.<String>read(known.getBody(), "$.personnummer")).isEqualTo(OWN_PERSONNUMMER);

        registry.remove(OTHER_PATIENT);
        assertThat(exchange(asIdentity().get().uri("/internal/patients/{id}", OTHER_PATIENT)).getStatusCode()
                .value()).isEqualTo(404);
        assertThat(exchange(asIdentity().get().uri("/internal/patients/{id}", "bad_id!")).getStatusCode()
                .value()).isEqualTo(400);
    }

    @Test
    void internalC3RegistersAnExistingPatientOnceAndRejectsMissingOnes() {
        registry.remove(OTHER_PATIENT);
        assertThat(exchange(asIdentity().post().uri("/internal/registry/{id}", OTHER_PATIENT)).getStatusCode()
                .value()).isEqualTo(204);
        assertThat(registry).containsEntry(OTHER_PATIENT, -1L);
        assertThat(exchange(asIdentity().post().uri("/internal/registry/{id}", OTHER_PATIENT)).getStatusCode()
                .value()).isEqualTo(204);

        assertThat(exchange(asIdentity().post().uri("/internal/registry/{id}", "syn-missing")).getStatusCode()
                .value()).isEqualTo(404);
        assertThat(registry).doesNotContainKey("syn-missing");
    }

    @Test
    void internalC4TellsWhetherAPractitionerExists() {
        assertThat(exchange(asIdentity().get().uri("/internal/practitioners/{id}", DOCTOR_PRACTITIONER))
                .getStatusCode().value()).isEqualTo(204);
        assertThat(exchange(asIdentity().get().uri("/internal/practitioners/{id}", "syn-missing"))
                .getStatusCode().value()).isEqualTo(404);
        assertThat(exchange(asIdentity().get().uri("/internal/practitioners/{id}", "bad_id!")).getStatusCode()
                .value()).isEqualTo(400);
    }

    @Test
    void internalRoutesNeedAServiceTokenAndRejectUsers() throws Exception {
        for (String path : List.of("/internal/patients/registered?personnummer=" + OWN_PERSONNUMMER,
                "/internal/patients/" + OWN_PATIENT, "/internal/practitioners/" + DOCTOR_PRACTITIONER)) {
            assertThat(call("GET", path, null, null, null).statusCode()).as(path).isEqualTo(401);
            assertThat(call("GET", path, doctor(), null, null).statusCode()).as(path).isEqualTo(403);
            assertThat(call("GET", path, null, doctor(), null).statusCode()).as(path).isEqualTo(403);
            assertThat(call("GET", path, null, patientToken(OWN_PATIENT), null).statusCode()).as(path)
                    .isEqualTo(403);
        }
        registry.remove(OTHER_PATIENT);
        assertThat(call("POST", "/internal/registry/" + OTHER_PATIENT, null, doctor(), null).statusCode())
                .isEqualTo(403);
        assertThat(registry).doesNotContainKey(OTHER_PATIENT);
    }

    // ---------- the fake Identity ----------

    /** Every request the fake Identity received, with the service named in its (verified) bearer token. */
    record IdentityCall(String method, String path, String body, String service) {
    }

    /**
     * Answers D3 and D5 like Identity's internal API. Not Identity: no database, no account rules. It verifies the
     * bearer token with the test key and answers 401 to anything but a service token, as Identity does.
     */
    static final class FakeIdentity implements AutoCloseable {

        final List<IdentityCall> calls = new CopyOnWriteArrayList<>();
        final Map<String, String> contacts = new ConcurrentHashMap<>();
        volatile List<String> practitionerIds = List.of();
        volatile int status = 200;
        volatile boolean hang;
        private volatile CountDownLatch release = new CountDownLatch(1);
        private final HttpServer server;
        private final ExecutorService executor = Executors.newCachedThreadPool();

        FakeIdentity() throws IOException {
            server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.createContext("/", this::handle);
            server.setExecutor(executor);
            server.start();
        }

        String baseUrl() {
            return "http://127.0.0.1:" + server.getAddress().getPort();
        }

        void reset() {
            release.countDown();
            release = new CountDownLatch(1);
            calls.clear();
            contacts.clear();
            status = 200;
            hang = false;
        }

        private void handle(HttpExchange exchange) throws IOException {
            String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            String path = exchange.getRequestURI().getPath();
            String service = serviceOf(exchange.getRequestHeaders().getFirst("Authorization"));
            calls.add(new IdentityCall(exchange.getRequestMethod(), path, body, service));
            if (hang) {
                try {
                    release.await(5, TimeUnit.SECONDS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }
            int answerStatus = service == null ? 401 : status;
            String answer = answerStatus == 200 ? answer(exchange.getRequestMethod(), path) : null;
            if (answerStatus == 200 && answer == null) answerStatus = 404;
            byte[] bytes = (answer == null ? "{\"status\":" + answerStatus + "}" : answer).getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            try {
                exchange.sendResponseHeaders(answerStatus, bytes.length);
                exchange.getResponseBody().write(bytes);
            } catch (IOException clientGone) {
                // The caller timed out first.
            } finally {
                exchange.close();
            }
        }

        private String answer(String method, String path) {
            if (method.equals("GET") && path.equals("/internal/users/clinician-practitioner-ids")) {
                return "{\"ids\":[" + String.join(",", practitionerIds.stream().map(id -> "\"" + id + "\"").toList())
                        + "]}";
            }
            String prefix = "/internal/users/by-fhir-patient/";
            if (method.equals("GET") && path.startsWith(prefix) && path.endsWith("/contact")) {
                return contacts.get(path.substring(prefix.length(), path.length() - "/contact".length()));
            }
            if (method.equals("POST") && path.equals("/internal/journal-access/patient-registered")) {
                return "{\"matched\":false}";
            }
            return null;
        }

        /** The service in a valid service token, or null. */
        private static String serviceOf(String authorization) {
            if (authorization == null || !authorization.startsWith("Bearer ")) return null;
            try {
                Jwt token = new JwtSecurityConfig().jwtDecoder(TestTokens.properties())
                        .decode(authorization.substring("Bearer ".length()));
                return "service".equals(token.getClaimAsString("typ")) ? token.getSubject() : null;
            } catch (RuntimeException invalid) {
                return null;
            }
        }

        @Override
        public void close() {
            release.countDown();
            server.stop(0);
            executor.shutdownNow();
        }
    }
}
