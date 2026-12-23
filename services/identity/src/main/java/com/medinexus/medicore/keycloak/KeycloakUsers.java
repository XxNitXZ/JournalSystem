package com.medinexus.medicore.keycloak;

import java.net.http.HttpClient;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.function.LongPredicate;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.ParameterizedTypeReference;
import org.springframework.http.MediaType;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.util.LinkedMultiValueMap;
import org.springframework.util.MultiValueMap;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientResponseException;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.medinexus.medicore.auth.entity.Role;
import com.medinexus.medicore.common.http.ServiceClients;

/**
 * Creates and updates the Keycloak users that belong to MediCore accounts (NIT-1002, NIT-1020), through Keycloak's admin API.
 * Keycloak owns the login and the password; Identity owns the account. The user attribute {@code account_id} connects
 * the two.
 *
 * <p>Identity signs in as the client {@code identity}: a service account, a login for a program instead of a person. It
 * may only manage users, not the realm's settings (k8s/keycloak/medicore-realm.json). These calls are rare, so every
 * operation asks for a new token instead of keeping one.
 *
 * <p>Failures other than the documented ones are thrown as the {@code RestClientException} they are, and
 * {@code GlobalExceptionHandler} answers 503 (no answer) or 502 (an error answer). Logs contain account ids only.
 */
@Component
public class KeycloakUsers {

    private static final Logger log = LoggerFactory.getLogger(KeycloakUsers.class);
    private static final String REALM = "medicore";
    private static final String CLIENT_ID = "identity";
    private static final String ACCOUNT_ID = "account_id";
    private static final String FHIR_PATIENT_ID = "fhirPatientId";

    /** The parts of Keycloak's user that Identity reads. */
    @JsonIgnoreProperties(ignoreUnknown = true)
    record KeycloakUser(String id, Map<String, List<String>> attributes) {

        /** The MediCore account the user belongs to, or null if it has none. */
        Long accountId() {
            List<String> values = attributes == null ? null : attributes.get(ACCOUNT_ID);
            return values != null && values.size() == 1 && values.getFirst().matches("[1-9][0-9]{0,17}")
                    ? Long.valueOf(values.getFirst()) : null;
        }
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    record KeycloakRole(String id, String name) {
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    record TokenAnswer(@JsonProperty("access_token") String accessToken) {
    }

    private final RestClient http;
    private final String adminUrl;
    private final String clientSecret;

    public KeycloakUsers(@Value("${medinexus.keycloak-admin.url}") String keycloakUrl,
            @Value("${medinexus.keycloak-admin.client-secret}") String clientSecret) {
        JdkClientHttpRequestFactory requests = new JdkClientHttpRequestFactory(
                HttpClient.newBuilder().connectTimeout(ServiceClients.CONNECT_TIMEOUT).build());
        requests.setReadTimeout(ServiceClients.READ_TIMEOUT);
        this.http = RestClient.builder().baseUrl(keycloakUrl).requestFactory(requests).build();
        this.adminUrl = keycloakUrl + "/admin/realms/" + REALM;
        this.clientSecret = clientSecret;
    }

    /**
     * Creates the user for a new account, with the password and exactly one role. If a step fails after the user was
     * created, the caller removes it with {@link #deleteForAccount}.
     *
     * <p>A crash halfway through an earlier registration can leave a user whose account was never saved. It would block
     * the e-mail address forever, so such a user is replaced.
     *
     * @param accountExists whether MediCore has an account with this id
     * @throws KeycloakUserExistsException if the address belongs to another user
     * @throws IllegalArgumentException    if Keycloak doesn't accept the name or address
     */
    public void create(long accountId, String email, String password, Role role, String givenName, String familyName,
            LongPredicate accountExists) {
        RestClient admin = admin();
        Map<String, Object> user = Map.of(
                "email", email,
                "firstName", givenName,
                "lastName", familyName,
                "enabled", true,
                "attributes", Map.of(ACCOUNT_ID, List.of(String.valueOf(accountId))),
                "credentials", List.of(Map.of("type", "password", "value", password, "temporary", false)));
        try {
            post(admin, "/users", user);
        } catch (KeycloakUserExistsException exists) {
            if (!deleteLeftover(admin, email, accountExists)) throw exists;
            post(admin, "/users", user);
        }
        String userId = single(findByAccount(admin, accountId)).id();
        List<KeycloakRole> available = admin.get().uri("/users/{id}/role-mappings/realm/available", userId).retrieve()
                .body(new ParameterizedTypeReference<>() { });
        List<KeycloakRole> wanted = Objects.requireNonNullElse(available, List.<KeycloakRole>of()).stream()
                .filter(candidate -> role.name().equals(candidate.name())).toList();
        if (wanted.size() != 1) throw new IllegalStateException("Keycloak has no role " + role);
        post(admin, "/users/" + userId + "/role-mappings/realm", wanted);
        log.info("Keycloak user created: accountId={}", accountId);
    }

    /**
     * Changes the e-mail address, which is also what the user signs in with. An account without a Keycloak user
     * (from before Keycloak and not moved, see k8s/move-accounts-to-keycloak.mjs) is left alone.
     *
     * @throws KeycloakUserExistsException if the address belongs to another user
     * @throws IllegalArgumentException    if Keycloak doesn't accept the address
     */
    public void changeEmail(long accountId, String email) {
        RestClient admin = admin();
        List<KeycloakUser> users = findByAccount(admin, accountId);
        if (users.isEmpty()) {
            log.info("No Keycloak user to update: accountId={}", accountId);
            return;
        }
        String userId = single(users).id();
        translated(() -> admin.put().uri("/users/{id}", userId).contentType(MediaType.APPLICATION_JSON)
                .body(Map.of("email", email)).retrieve().toBodilessEntity());
        log.info("Keycloak e-mail changed: accountId={}", accountId);
    }

    /**
     * Sets the FHIR Patient that the account may read, or removes it (null). Keycloak puts it in the user's next token
     * as {@code fhirPatientId}, and Clinical and Images give access by that claim (NIT-1020). An account without a
     * Keycloak user can't sign in; it gets the link when its user is made (k8s/move-accounts-to-keycloak.mjs).
     */
    public void setPatientLink(long accountId, String fhirPatientId) {
        RestClient admin = admin();
        List<KeycloakUser> users = findByAccount(admin, accountId);
        if (users.isEmpty()) {
            log.info("No Keycloak user to link: accountId={}", accountId);
            return;
        }
        String userId = single(users).id();
        Map<String, List<String>> attributes = new HashMap<>(single(users).attributes());
        if (fhirPatientId == null) attributes.remove(FHIR_PATIENT_ID);
        else attributes.put(FHIR_PATIENT_ID, List.of(fhirPatientId));
        // Keycloak replaces what is sent as a whole, attributes included, so change the user as Keycloak returns it.
        Map<String, Object> user = Objects.requireNonNull(admin.get().uri("/users/{id}", userId).retrieve()
                .body(new ParameterizedTypeReference<Map<String, Object>>() { }));
        user.put("attributes", attributes);
        admin.put().uri("/users/{id}", userId).contentType(MediaType.APPLICATION_JSON).body(user).retrieve()
                .toBodilessEntity();
        log.info("Keycloak user {}: accountId={}", fhirPatientId == null ? "unlinked" : "linked to its record",
                accountId);
    }

    /** Removes the user of an account that was not saved after all; does nothing if there is none. */
    public void deleteForAccount(long accountId) {
        RestClient admin = admin();
        List<KeycloakUser> users = findByAccount(admin, accountId);
        if (users.isEmpty()) return;
        delete(admin, single(users));
        log.info("Keycloak user removed: accountId={}", accountId);
    }

    private boolean deleteLeftover(RestClient admin, String email, LongPredicate accountExists) {
        List<KeycloakUser> users = find(admin, "email", email);
        if (users.size() != 1) return false;
        Long owner = users.getFirst().accountId();
        // Without an account id the user was made by an administrator. That is not ours to remove.
        if (owner == null || accountExists.test(owner)) return false;
        delete(admin, users.getFirst());
        log.warn("Removed a Keycloak user left by an unfinished registration: accountId={}", owner);
        return true;
    }

    private static List<KeycloakUser> findByAccount(RestClient admin, long accountId) {
        return find(admin, "q", ACCOUNT_ID + ":" + accountId).stream()
                .filter(user -> Objects.equals(user.accountId(), accountId)).toList();
    }

    private static List<KeycloakUser> find(RestClient admin, String parameter, String value) {
        // As a URI variable, so that a + in an address is encoded and not read as a space.
        List<KeycloakUser> users = admin.get()
                .uri("/users?exact=true&briefRepresentation=false&" + parameter + "={value}", value).retrieve()
                .body(new ParameterizedTypeReference<>() { });
        return users == null ? List.of() : users;
    }

    /** Two users for one account would let two people into it: stop instead of choosing one. */
    private static KeycloakUser single(List<KeycloakUser> users) {
        if (users.size() != 1) throw new IllegalStateException("Expected one Keycloak user, found " + users.size());
        return users.getFirst();
    }

    private static void delete(RestClient admin, KeycloakUser user) {
        admin.delete().uri("/users/{id}", user.id()).retrieve().toBodilessEntity();
    }

    private static void post(RestClient admin, String path, Object body) {
        translated(() -> admin.post().uri(path).contentType(MediaType.APPLICATION_JSON).body(body).retrieve()
                .toBodilessEntity());
    }

    private static void translated(Runnable call) {
        try {
            call.run();
        } catch (HttpClientErrorException.Conflict conflict) {
            throw new KeycloakUserExistsException();
        } catch (HttpClientErrorException.BadRequest rejected) {
            throw new IllegalArgumentException("Keycloak rejected the account data");
        }
    }

    /** A client for the realm's admin API with a new service account token. */
    private RestClient admin() {
        MultiValueMap<String, String> form = new LinkedMultiValueMap<>();
        form.add("grant_type", "client_credentials");
        form.add("client_id", CLIENT_ID);
        form.add("client_secret", clientSecret);
        TokenAnswer answer;
        try {
            answer = http.post().uri("/realms/{realm}/protocol/openid-connect/token", REALM)
                    .contentType(MediaType.APPLICATION_FORM_URLENCODED).body(form).retrieve().body(TokenAnswer.class);
        } catch (RestClientResponseException refused) {
            log.error("Keycloak refused the client \"{}\" ({}): is KEYCLOAK_IDENTITY_SECRET the secret in the realm?",
                    CLIENT_ID, refused.getStatusCode().value());
            throw refused;
        }
        if (answer == null || answer.accessToken() == null) throw new IllegalStateException("Keycloak sent no token");
        return http.mutate().defaultHeaders(headers -> headers.setBearerAuth(answer.accessToken()))
                .baseUrl(adminUrl).build();
    }
}
