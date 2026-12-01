package com.medinexus.medicore.identityapi;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.web.client.HttpServerErrorException;
import org.springframework.web.client.ResourceAccessException;

import com.medinexus.medicore.common.http.ServiceClients;
import com.medinexus.medicore.security.jwt.JwtSecurityConfig;
import com.medinexus.medicore.security.jwt.TestTokens;
import com.sun.net.httpserver.HttpServer;

/** Clinical's client for Identity's internal API (D3, D5) against a local fake Identity. Fictional data only. */
class IdentityClientTest {

    /** Every request the fake received. */
    private record Call(String method, String path, String body, String authorization) {
    }

    private final List<Call> calls = new CopyOnWriteArrayList<>();
    private final CountDownLatch release = new CountDownLatch(1);
    private volatile int status = 200;
    private volatile boolean hang;
    private HttpServer server;
    private IdentityClient client;

    @BeforeEach
    void start() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/internal", exchange -> {
            String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            String path = exchange.getRequestURI().getPath();
            calls.add(new Call(exchange.getRequestMethod(), path, body,
                    exchange.getRequestHeaders().getFirst("Authorization")));
            if (hang) {
                try {
                    release.await();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }
            int answerStatus = status;
            String answer = answerStatus != 200 ? "{\"status\":" + answerStatus + "}" : answer(path);
            if (answer == null) {
                answerStatus = 404;
                answer = "{\"status\":404}";
            }
            byte[] bytes = answer.getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(answerStatus, bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        server.setExecutor(Executors.newCachedThreadPool());
        server.start();
        ServiceClients clients = new ServiceClients(TestTokens.tokens(), "clinical", Duration.ofSeconds(1),
                Duration.ofMillis(400));
        client = new IdentityClient(clients, "http://127.0.0.1:" + server.getAddress().getPort());
    }

    @AfterEach
    void stop() {
        release.countDown();
        server.stop(0);
    }

    /** "syn-linked" has a linked PATIENT account; every other Patient has none (404). */
    private static String answer(String path) {
        return switch (path) {
            case "/internal/users/by-fhir-patient/syn-linked/contact" ->
                    "{\"email\":\"tolvan@example.test\",\"phoneNumber\":\"+46701234567\"}";
            case "/internal/users/clinician-practitioner-ids" -> "{\"ids\":[\"p-a\",\"p-b\"]}";
            case "/internal/journal-access/patient-registered" -> "{\"matched\":true}";
            default -> null;
        };
    }

    @Test
    void everyCallCarriesAFreshServiceTokenSignedAsClinical() {
        client.clinicianPractitionerIds();
        String authorization = calls.getFirst().authorization();
        assertThat(authorization).startsWith("Bearer ");
        Jwt token = new JwtSecurityConfig().jwtDecoder(TestTokens.properties()).decode(authorization.substring(7));
        assertThat(token.getSubject()).isEqualTo("clinical");
        assertThat(token.getClaimAsString("typ")).isEqualTo("service");
        assertThat(token.getClaimAsString("role")).isEqualTo("SERVICE");
    }

    @Test
    void linkedContactIsTheLinkedPatientsEmailAndPhoneOrEmpty() {
        assertThat(client.linkedContact("syn-linked"))
                .contains(new IdentityClient.Contact("tolvan@example.test", "+46701234567"));
        // 404: no PATIENT account is linked to this Patient.
        assertThat(client.linkedContact("syn-nobody")).isEmpty();
        assertThat(calls).extracting(Call::path).containsExactly(
                "/internal/users/by-fhir-patient/syn-linked/contact", "/internal/users/by-fhir-patient/syn-nobody/contact");
    }

    @Test
    void clinicianPractitionerIdsComeFromIdentity() {
        assertThat(client.clinicianPractitionerIds()).containsExactly("p-a", "p-b");
        assertThat(calls.getFirst().method()).isEqualTo("GET");
    }

    @Test
    void patientRecordAddedPostsTheIdAndPersonnummerAndReturnsIdentitysAnswer() {
        assertThat(client.patientRecordAdded("syn-new", "200412201971")).isTrue();
        Call call = calls.getFirst();
        assertThat(call.method()).isEqualTo("POST");
        assertThat(call.path()).isEqualTo("/internal/journal-access/patient-registered");
        assertThat(call.body()).contains("\"fhirPatientId\":\"syn-new\"").contains("\"personnummer\":\"200412201971\"");
    }

    @Test
    void anErrorAnswerIsThrownNotHiddenEvenForNotFoundOnLists() {
        status = 503;
        assertThatThrownBy(() -> client.clinicianPractitionerIds()).isInstanceOf(HttpServerErrorException.class);
        assertThatThrownBy(() -> client.patientRecordAdded("syn-new", "200412201971"))
                .isInstanceOf(HttpServerErrorException.class);
        // Only the contact lookup treats 404 as "nobody linked"; 5xx is still an error there.
        assertThatThrownBy(() -> client.linkedContact("syn-linked")).isInstanceOf(HttpServerErrorException.class);
    }

    @Test
    void aSlowIdentityTimesOutInsteadOfBlocking() {
        hang = true;
        long start = System.nanoTime();
        assertThatThrownBy(() -> client.clinicianPractitionerIds()).isInstanceOf(ResourceAccessException.class);
        assertThat(Duration.ofNanos(System.nanoTime() - start)).isLessThan(Duration.ofSeconds(5));
    }

    @Test
    void anUnreachableIdentityIsAResourceAccessException() {
        server.stop(0);
        assertThatThrownBy(() -> client.linkedContact("syn-linked")).isInstanceOf(ResourceAccessException.class);
    }
}
