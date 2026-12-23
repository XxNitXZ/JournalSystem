package com.medinexus.medicore.keycloak;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.LongPredicate;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.web.client.ResourceAccessException;
import org.springframework.web.client.RestClientResponseException;

import com.medinexus.medicore.auth.entity.Role;
import com.sun.net.httpserver.HttpServer;

/** Keycloak's admin API against a fake Keycloak that answers with what Keycloak 26.8.4 was seen to answer. */
@ExtendWith(OutputCaptureExtension.class)
class KeycloakUsersTest {

    private static final String ADMIN = "/auth/admin/realms/medicore";
    private static final String CREATE = "POST " + ADMIN + "/users";
    private static final String BY_ACCOUNT = "GET " + ADMIN + "/users?exact=true&briefRepresentation=false&q=account_id%3A42";
    private static final String BY_EMAIL =
            "GET " + ADMIN + "/users?exact=true&briefRepresentation=false&email=anna%2Bnew%40example.test";
    private static final String ROLES = "GET " + ADMIN + "/users/kc-42/role-mappings/realm/available";
    private static final String ADD_ROLE = "POST " + ADMIN + "/users/kc-42/role-mappings/realm";
    private static final String EMAIL = "anna+new@example.test";
    private static final String PASSWORD = "a secure password";
    private static final LongPredicate NO_ACCOUNT = id -> false;

    private record Answer(int status, String body) {
    }

    private record Call(String request, String authorization, String body) {
    }

    /** Answers per request; the last one is repeated. */
    private final Map<String, List<Answer>> answers = new ConcurrentHashMap<>();
    private final List<Call> calls = new CopyOnWriteArrayList<>();
    private HttpServer server;
    private KeycloakUsers users;

    @BeforeEach
    void start() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            String request = exchange.getRequestMethod() + " " + exchange.getRequestURI();
            calls.add(new Call(request, exchange.getRequestHeaders().getFirst("Authorization"),
                    new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8)));
            long earlier = calls.stream().filter(call -> call.request().equals(request)).count() - 1;
            List<Answer> known = answers.getOrDefault(request, List.of(new Answer(418, "")));
            Answer answer = known.get((int) Math.min(earlier, known.size() - 1));
            byte[] body = answer.body().getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(answer.status(), body.length == 0 ? -1 : body.length);
            if (body.length > 0) exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.start();
        users = new KeycloakUsers("http://127.0.0.1:" + server.getAddress().getPort() + "/auth", "the-secret");
        answer("POST /auth/realms/medicore/protocol/openid-connect/token",
                new Answer(200, "{\"access_token\":\"service-token\",\"expires_in\":300}"));
        answer(CREATE, new Answer(201, ""));
        answer(BY_ACCOUNT, new Answer(200, "[" + user("kc-42", "42") + "]"));
        answer(ROLES, new Answer(200, """
                [{"id":"r1","name":"PATIENT","composite":false},{"id":"r2","name":"DOCTOR","composite":false}]"""));
        answer(ADD_ROLE, new Answer(204, ""));
        answer("DELETE " + ADMIN + "/users/kc-42", new Answer(204, ""));
        answer("DELETE " + ADMIN + "/users/kc-old", new Answer(204, ""));
        answer("PUT " + ADMIN + "/users/kc-42", new Answer(204, ""));
    }

    @AfterEach
    void stop() {
        server.stop(0);
    }

    private void answer(String request, Answer... inOrder) {
        answers.put(request, List.of(inOrder));
    }

    private static String user(String id, String accountId) {
        return "{\"id\":\"" + id + "\",\"username\":\"x\",\"attributes\":{"
                + (accountId == null ? "" : "\"account_id\":[\"" + accountId + "\"]") + "}}";
    }

    private void create(LongPredicate accountExists) {
        users.create(42, EMAIL, PASSWORD, Role.PATIENT, "Anna", "Testsson", accountExists);
    }

    private List<String> requests() {
        return calls.stream().map(Call::request).toList();
    }

    @Test
    void createsAUserWithTheAccountIdThePasswordAndExactlyOneRole(CapturedOutput output) {
        create(NO_ACCOUNT);

        assertThat(calls.getFirst().body())
                .isEqualTo("grant_type=client_credentials&client_id=identity&client_secret=the-secret");
        assertThat(calls.subList(1, calls.size())).allSatisfy(
                call -> assertThat(call.authorization()).isEqualTo("Bearer service-token"));
        assertThat(requests().subList(1, calls.size())).containsExactly(CREATE, BY_ACCOUNT, ROLES, ADD_ROLE);
        assertThat(calls.get(1).body()).contains("\"account_id\":[\"42\"]", "\"email\":\"" + EMAIL + "\"",
                "\"firstName\":\"Anna\"", "\"lastName\":\"Testsson\"", "\"value\":\"" + PASSWORD + "\"",
                "\"temporary\":false", "\"enabled\":true");
        assertThat(calls.getLast().body()).contains("\"r1\"", "PATIENT").doesNotContain("DOCTOR");
        assertThat(output.getAll()).contains("accountId=42")
                .doesNotContain(PASSWORD, EMAIL, "the-secret", "service-token");
    }

    @Test
    void anAddressOfAnotherAccountIsAConflictAndThatUserIsKept() {
        answer(CREATE, new Answer(409, "{\"errorMessage\":\"User exists with same email\"}"));
        answer(BY_EMAIL, new Answer(200, "[" + user("kc-old", "7") + "]"));
        assertThatThrownBy(() -> create(id -> id == 7)).isInstanceOf(KeycloakUserExistsException.class);
        assertThat(requests()).noneMatch(request -> request.startsWith("DELETE"));
    }

    @Test
    void aUserMadeByAnAdministratorIsNeverReplaced() {
        answer(CREATE, new Answer(409, "{}"));
        answer(BY_EMAIL, new Answer(200, "[" + user("kc-old", null) + "]"));
        assertThatThrownBy(() -> create(NO_ACCOUNT)).isInstanceOf(KeycloakUserExistsException.class);
        assertThat(requests()).noneMatch(request -> request.startsWith("DELETE"));
    }

    @Test
    void aUserLeftByAnUnfinishedRegistrationIsReplaced() {
        answer(CREATE, new Answer(409, "{}"), new Answer(201, ""));
        answer(BY_EMAIL, new Answer(200, "[" + user("kc-old", "41") + "]"));
        create(NO_ACCOUNT);
        assertThat(requests()).containsSubsequence(CREATE, BY_EMAIL, "DELETE " + ADMIN + "/users/kc-old", CREATE,
                ADD_ROLE);
    }

    @Test
    void namesThatKeycloakRejectsAreInvalidInput() {
        answer(CREATE, new Answer(400, "{\"field\":\"firstName\",\"errorMessage\":\"error-person-name-invalid-character\"}"));
        assertThatThrownBy(() -> create(NO_ACCOUNT)).isInstanceOf(IllegalArgumentException.class)
                .hasMessage("Keycloak rejected the account data");
    }

    @Test
    void twoUsersForOneAccountStopEverything() {
        answer(BY_ACCOUNT, new Answer(200, "[" + user("kc-42", "42") + "," + user("kc-43", "42") + "]"));
        assertThatThrownBy(() -> create(NO_ACCOUNT)).isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> users.changeEmail(42, EMAIL)).isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> users.deleteForAccount(42)).isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> users.setPatientLink(42, "syn-1")).isInstanceOf(IllegalStateException.class);
        assertThat(requests()).noneMatch(request -> request.startsWith("DELETE") || request.startsWith("PUT"));
    }

    @Test
    void changesOnlyTheEmail() {
        users.changeEmail(42, EMAIL);
        assertThat(calls.getLast().request()).isEqualTo("PUT " + ADMIN + "/users/kc-42");
        assertThat(calls.getLast().body()).isEqualTo("{\"email\":\"" + EMAIL + "\"}");

        answer("PUT " + ADMIN + "/users/kc-42", new Answer(409, "{}"));
        assertThatThrownBy(() -> users.changeEmail(42, EMAIL)).isInstanceOf(KeycloakUserExistsException.class);
    }

    /** NIT-1020. Keycloak replaces what is sent as a whole, so everything else must be sent back unchanged. */
    @Test
    void setsAndRemovesThePatientLinkAndKeepsTheRest(CapturedOutput output) throws Exception {
        String stored = """
                {"id":"kc-42","username":"anna@example.test","email":"anna@example.test","firstName":"Anna","enabled":true,\
                "attributes":{"account_id":["42"],"other":["x"]%s}}""";
        answer(BY_ACCOUNT, new Answer(200, "[" + stored.formatted("") + "]"),
                new Answer(200, "[" + stored.formatted(",\"fhirPatientId\":[\"syn-1\"]") + "]"));
        answer("GET " + ADMIN + "/users/kc-42", new Answer(200, stored.formatted("")),
                new Answer(200, stored.formatted(",\"fhirPatientId\":[\"syn-1\"]")));
        var json = new tools.jackson.databind.ObjectMapper();

        users.setPatientLink(42, "syn-1");
        assertThat(calls.getLast().request()).isEqualTo("PUT " + ADMIN + "/users/kc-42");
        assertThat(json.readTree(calls.getLast().body()))
                .isEqualTo(json.readTree(stored.formatted(",\"fhirPatientId\":[\"syn-1\"]")));

        users.setPatientLink(42, null);
        assertThat(json.readTree(calls.getLast().body())).isEqualTo(json.readTree(stored.formatted("")));
        assertThat(output.getAll()).contains("accountId=42").doesNotContain("syn-1");
    }

    @Test
    void anAccountWithoutAKeycloakUserIsLeftAlone() {
        // The search can never touch another account, whatever Keycloak answers.
        for (String found : new String[] {"[]", "[" + user("kc-old", "420") + "]", "[" + user("kc-old", null) + "]"}) {
            answer(BY_ACCOUNT, new Answer(200, found));
            users.changeEmail(42, EMAIL);
            users.deleteForAccount(42);
            users.setPatientLink(42, "syn-1");
        }
        assertThat(requests()).noneMatch(request -> request.startsWith("PUT") || request.startsWith("DELETE"));
    }

    @Test
    void deletesTheUserOfTheAccount() {
        users.deleteForAccount(42);
        assertThat(calls.getLast().request()).isEqualTo("DELETE " + ADMIN + "/users/kc-42");
    }

    @Test
    void aWrongSecretIsReportedWithoutPrintingIt(CapturedOutput output) {
        answer("POST /auth/realms/medicore/protocol/openid-connect/token",
                new Answer(401, "{\"error\":\"unauthorized_client\"}"));
        assertThatThrownBy(() -> create(NO_ACCOUNT)).isInstanceOf(RestClientResponseException.class);
        assertThat(calls).hasSize(1);
        assertThat(output.getAll()).contains("KEYCLOAK_IDENTITY_SECRET").doesNotContain("the-secret");
    }

    @Test
    void anUnreachableKeycloakIsAResourceAccessException() {
        server.stop(0);
        assertThatThrownBy(() -> create(NO_ACCOUNT)).isInstanceOf(ResourceAccessException.class);
    }
}
