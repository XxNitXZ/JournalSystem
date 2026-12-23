package com.medinexus.medicore.search.support;

import static com.github.tomakehurst.wiremock.client.WireMock.get;
import static com.github.tomakehurst.wiremock.client.WireMock.okJson;
import static com.github.tomakehurst.wiremock.core.WireMockConfiguration.options;

import java.util.Map;

import com.github.tomakehurst.wiremock.WireMockServer;

import io.quarkus.test.common.QuarkusTestResourceLifecycleManager;

/**
 * Starts a WireMock server that plays both the FHIR server (paths under /fhir) and Clinical's internal API (paths
 * under /clinical), and points Search at it before Quarkus starts. Tests get the server injected into a
 * {@code WireMockServer} field and stub the answers they need. Keycloak's public keys come from a server of their own,
 * so a test's {@code resetAll()} doesn't remove them.
 */
public class FakeFhirServer implements QuarkusTestResourceLifecycleManager {

    /** Short read timeout so the timeout test doesn't wait 30 s. */
    public static final int READ_TIMEOUT_MS = 1000;

    private WireMockServer server;
    private WireMockServer keycloak;

    @Override
    public Map<String, String> start() {
        server = new WireMockServer(options().dynamicPort());
        server.start();
        keycloak = new WireMockServer(options().dynamicPort());
        keycloak.start();
        keycloak.stubFor(get("/certs").willReturn(okJson(TestTokens.publishedKeys())));
        return Map.of(
                "quarkus.rest-client.fhir.url", server.baseUrl() + "/fhir",
                "quarkus.rest-client.fhir.read-timeout", String.valueOf(READ_TIMEOUT_MS),
                "medicore.keycloak.jwks-url", keycloak.baseUrl() + "/certs",
                "quarkus.rest-client.clinical.url", server.baseUrl() + "/clinical",
                "quarkus.rest-client.clinical.read-timeout", String.valueOf(READ_TIMEOUT_MS));
    }

    @Override
    public void inject(TestInjector injector) {
        injector.injectIntoFields(server, new TestInjector.MatchesType(WireMockServer.class));
    }

    @Override
    public void stop() {
        if (server != null) {
            server.stop();
        }
        if (keycloak != null) {
            keycloak.stop();
        }
    }
}
