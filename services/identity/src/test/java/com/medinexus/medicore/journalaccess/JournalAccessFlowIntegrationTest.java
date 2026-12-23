package com.medinexus.medicore.journalaccess;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.when;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.ThreadLocalRandom;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.mockito.invocation.InvocationOnMock;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.client.ResourceAccessException;
import org.springframework.test.context.bean.override.mockito.MockitoBean;

import com.medinexus.medicore.auth.entity.Role;
import com.medinexus.medicore.clinicalapi.ClinicalClient;
import com.medinexus.medicore.keycloak.KeycloakUsers;
import com.medinexus.medicore.patient.validation.Personnummer;
import com.medinexus.medicore.security.jwt.TestTokens;
import com.medinexus.medicore.security.jwt.UserClaims;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * NIT-331: the whole journal-access flow over real HTTP against the real "identity" schema, with only the Clinical
 * API (C1, C2) mocked. Drives the endpoints the way MediPortal does: register, request with a token,
 * review, approve, and the patient's next status read. Proves what the mocked unit tests can't: the SQL behind
 * "one open request per account", the conditional approve, the account link, and what Keycloak is told.
 *
 * <p>Needs the Identity database (DB_URL, IDENTITY_DB_PASSWORD); skipped without it. Uses fresh e-mails, personnummer
 * and FHIR ids each run and deletes its rows afterwards, so it can also run against a developer database.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@EnabledIfEnvironmentVariable(named = "IDENTITY_DB_PASSWORD", matches = ".+")
// Never against medinexus_db or any other database: only the local test database (NIT-334).
@EnabledIfEnvironmentVariable(named = "DB_URL", matches = "jdbc:postgresql://(localhost|127\\.0\\.0\\.1):5432/medinexus_test")
class JournalAccessFlowIntegrationTest {

    @DynamicPropertySource
    static void keycloakKeys(DynamicPropertyRegistry registry) {
        registry.add("medinexus.keycloak.jwk-set-uri", TestTokens::keysUrl);
    }

    private static final String PASSWORD = "Flow-Passw0rd";

    @LocalServerPort
    private int port;

    @Autowired
    private JdbcTemplate jdbc;

    @MockitoBean
    private ClinicalClient clinical;

    @MockitoBean
    private KeycloakUsers keycloak;

    private final ObjectMapper json = new ObjectMapper();
    /** The record links Keycloak holds, by account id. */
    private final Map<Long, String> links = new HashMap<>();
    private final List<String> createdEmails = new ArrayList<>();

    @AfterEach
    void cleanup() {
        for (String email : createdEmails) {
            jdbc.update("DELETE FROM journal_access_requests WHERE user_id IN (SELECT id FROM users WHERE email = ?)",
                    email);
            jdbc.update("DELETE FROM users WHERE email = ?", email);
        }
    }

    /** A signed-in user of MediPortal; null for someone who isn't. */
    private record Person(long id, String email, Role role) {
    }

    /** What Keycloak would put in this person's next token: the link comes from the last setPatientLink call. */
    private String token(Person person) {
        return TestTokens.bearer(new UserClaims(person.id(), person.email(), person.role(), "Flow", "Person",
                links.get(person.id()), null));
    }

    private HttpResponse<String> send(Person person, String method, String path, String body) throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder(URI.create("http://localhost:" + port + path));
        if (person != null) request.header("Authorization", token(person));
        if (body != null) request.header("Content-Type", "application/json");
        request.method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                : HttpRequest.BodyPublishers.ofString(body));
        try (HttpClient http = HttpClient.newHttpClient()) {
            return http.send(request.build(), HttpResponse.BodyHandlers.ofString());
        }
    }

    private Object remember(InvocationOnMock call) {
        return links.put(call.getArgument(0), call.getArgument(1));
    }

    private JsonNode read(HttpResponse<String> response) {
        return json.readTree(response.body());
    }

    /** A valid, fictional personnummer that no account has yet. */
    private static String freshPersonnummer() {
        ThreadLocalRandom random = ThreadLocalRandom.current();
        while (true) {
            String base = String.format("1990%02d%02d%03d", random.nextInt(1, 13), random.nextInt(1, 29),
                    random.nextInt(0, 1000));
            for (int check = 0; check <= 9; check++) {
                String candidate = base + check;
                if (candidate.equals(Personnummer.normalize(candidate, LocalDate.now()))) return candidate;
            }
        }
    }

    private HttpResponse<String> register(String email, String familyName, String personnummer)
            throws Exception {
        return send(null, "POST", "/api/auth/register", """
                {"email":"%s","password":"%s","givenName":"Flow","familyName":"%s","personnummer":"%s"}
                """.formatted(email, PASSWORD, familyName, personnummer));
    }

    /** NIT-1002, with the real transaction: no account without a Keycloak user, and the half-made user is removed. */
    @Test
    void aRegistrationThatKeycloakDoesNotCompleteLeavesNoAccount() throws Exception {
        String email = "patient-" + UUID.randomUUID() + "@example.test";
        String personnummer = freshPersonnummer();
        createdEmails.add(email);
        doThrow(new ResourceAccessException("timeout")).doNothing().when(keycloak)
                .create(anyLong(), eq(email), any(), any(), any(), any(), any());

        assertThat(register(email, "Testsson", personnummer).statusCode()).isEqualTo(503);
        assertThat(jdbc.queryForObject("SELECT count(*) FROM users WHERE email = ?", Integer.class, email)).isZero();
        verify(keycloak).deleteForAccount(anyLong());

        // The same person can simply try again.
        assertThat(register(email, "Testsson", personnummer).statusCode()).isEqualTo(201);
        assertThat(jdbc.queryForObject("SELECT count(*) FROM users WHERE email = ?", Integer.class, email)).isEqualTo(1);
        verify(keycloak, times(1)).deleteForAccount(anyLong());
    }

    private Person registerAndSignIn(Role role, String personnummer) throws Exception {
        String email = role.name().toLowerCase() + "-" + UUID.randomUUID() + "@example.test";
        createdEmails.add(email);
        assertThat(register(email, role.name(), personnummer).statusCode()).as("register " + role).isEqualTo(201);
        // Only patients can register themselves, so a clinician's role is set directly.
        if (role != Role.PATIENT) jdbc.update("UPDATE users SET role = ? WHERE email = ?", role.name(), email);
        return new Person(jdbc.queryForObject("SELECT id FROM users WHERE email = ?", Long.class, email), email, role);
    }

    @Test
    void aPatientRequestsADoctorApprovesAndThePatientGetsAccessWithoutSigningInAgain() throws Exception {
        String personnummer = freshPersonnummer();
        String fhirId = "flow-" + UUID.randomUUID().toString().substring(0, 8);
        Person patient = registerAndSignIn(Role.PATIENT, personnummer);
        Person doctor = registerAndSignIn(Role.DOCTOR, freshPersonnummer());

        // 1. No request yet.
        assertThat(read(send(patient, "GET", "/api/journal-access/me", null)).get("status").asString())
                .isEqualTo("NONE");

        // 2. Clinical has no record with this personnummer yet: the request waits for one.
        when(clinical.registeredRecords(personnummer)).thenReturn(List.of());
        HttpResponse<String> requested = send(patient, "POST", "/api/journal-access/me/request", null);
        assertThat(requested.statusCode()).isEqualTo(200);
        assertThat(read(requested).get("status").asString()).isEqualTo("AWAITING_RECORD");

        // Asking again while it is open returns the same request; the database holds exactly one.
        assertThat(read(send(patient, "POST", "/api/journal-access/me/request", null)).get("status").asString())
                .isEqualTo("AWAITING_RECORD");
        Long patientId = jdbc.queryForObject("SELECT id FROM users WHERE personnummer = ?", Long.class, personnummer);
        assertThat(jdbc.queryForObject("SELECT count(*) FROM journal_access_requests WHERE user_id = ?", Long.class,
                patientId)).isEqualTo(1L);

        // 3. A record is registered in Clinical; the patient's next status read attaches it.
        when(clinical.registeredRecords(personnummer))
                .thenReturn(List.of(new ClinicalClient.RegisteredRecord(fhirId, "VALID", personnummer)));
        assertThat(read(send(patient, "GET", "/api/journal-access/me", null)).get("status").asString())
                .isEqualTo("PENDING");

        // 4. The doctor finds it in the review list. A patient cannot review or approve.
        JsonNode list = read(send(doctor, "GET", "/api/journal-access-requests", null));
        JsonNode mine = null;
        for (JsonNode row : list) {
            if (personnummer.equals(row.get("personnummer").asString())) mine = row;
        }
        assertThat(mine).as("the request in the doctor's list").isNotNull();
        assertThat(mine.get("status").asString()).isEqualTo("PENDING");
        long requestId = mine.get("id").asLong();
        assertThat(send(patient, "GET", "/api/journal-access-requests", null).statusCode()).isEqualTo(403);
        assertThat(send(patient, "POST", "/api/journal-access-requests/" + requestId + "/approve", null).statusCode())
                .isEqualTo(403);

        // 5. The doctor reviews the record (C2) and approves.
        when(clinical.patientRecord(fhirId)).thenReturn(Optional.of(new ClinicalClient.PatientRecord(fhirId,
                List.of("Flow"), "PATIENT", "VALID", personnummer, "female", "1990-01-01")));
        JsonNode detail = read(send(doctor, "GET", "/api/journal-access-requests/" + requestId, null));
        assertThat(detail.get("recordStatus").asString()).isEqualTo("AVAILABLE");
        assertThat(detail.get("personnummerMatches").asBoolean()).isTrue();
        // While Keycloak doesn't answer, nothing is approved, and a possible half-made change is undone.
        doThrow(new ResourceAccessException("timeout")).doAnswer(this::remember).when(keycloak)
                .setPatientLink(patientId, fhirId);
        String approve = "/api/journal-access-requests/" + requestId + "/approve";
        assertThat(send(doctor, "POST", approve, null).statusCode()).isEqualTo(503);
        assertThat(jdbc.queryForObject("SELECT count(*) FROM users WHERE id = ? AND fhir_patient_id IS NULL",
                Integer.class, patientId)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT status FROM journal_access_requests WHERE id = ?", String.class,
                requestId)).isEqualTo("PENDING");
        verify(keycloak).setPatientLink(patientId, null);
        assertThat(links).isEmpty();

        HttpResponse<String> approved = send(doctor, "POST", approve, null);
        assertThat(approved.statusCode()).isEqualTo(200);
        assertThat(read(approved).get("status").asString()).isEqualTo("APPROVED");

        // Approving again is refused; the account is linked exactly once.
        HttpResponse<String> again = send(doctor, "POST", "/api/journal-access-requests/" + requestId + "/approve",
                null);
        assertThat(again.statusCode()).isEqualTo(409);
        assertThat(read(again).get("code").asString()).isEqualTo("REQUEST_NOT_PENDING");
        assertThat(jdbc.queryForObject("SELECT fhir_patient_id FROM users WHERE id = ?", String.class, patientId))
                .isEqualTo(fhirId);

        // 6. Keycloak got the link, so the patient's next token opens their own record without a new login (NIT-1020).
        verify(keycloak, times(2)).setPatientLink(patientId, fhirId); // the failed attempt and this one
        assertThat(links).containsEntry(patientId, fhirId);
        assertThat(read(send(patient, "GET", "/api/journal-access/me", null)).get("status").asString())
                .isEqualTo("APPROVED");
    }

    @Test
    void aRecordLinkedToAnotherAccountIsNeverOfferedAgain() throws Exception {
        String personnummer = freshPersonnummer();
        String fhirId = "flow-" + UUID.randomUUID().toString().substring(0, 8);
        Person patient = registerAndSignIn(Role.PATIENT, personnummer);
        // Another account already owns this FHIR Patient.
        registerAndSignIn(Role.PATIENT, freshPersonnummer());
        String otherEmail = createdEmails.get(createdEmails.size() - 1);
        jdbc.update("UPDATE users SET fhir_patient_id = ? WHERE email = ?", fhirId, otherEmail);

        when(clinical.registeredRecords(anyString()))
                .thenReturn(List.of(new ClinicalClient.RegisteredRecord(fhirId, "VALID", personnummer)));
        HttpResponse<String> refused = send(patient, "POST", "/api/journal-access/me/request", null);
        assertThat(refused.statusCode()).isEqualTo(409);
        assertThat(read(refused).get("code").asString()).isEqualTo("LINK_CONFLICT");
        assertThat(jdbc.queryForObject("SELECT count(*) FROM journal_access_requests jar JOIN users u "
                + "ON u.id = jar.user_id WHERE u.personnummer = ?", Long.class, personnummer)).isZero();
    }
}
