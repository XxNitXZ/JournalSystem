package com.medinexus.medicore;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;

/**
 * NIT-332: the Clinical service starts against Postgres as clinical_svc, Flyway creates its table in the "clinical"
 * schema, and the health check is UP. Needs a database prepared with init-schemas.sql and the variables DB_URL and
 * CLINICAL_DB_PASSWORD; skipped without them. It only reads (plus Flyway's first run of V1 on an empty schema), so it
 * changes no existing data.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@EnabledIfEnvironmentVariable(named = "CLINICAL_DB_PASSWORD", matches = ".+")
// Never against medinexus_db or any other database: only the local test database (NIT-334).
@EnabledIfEnvironmentVariable(named = "DB_URL", matches = "jdbc:postgresql://(localhost|127\\.0\\.0\\.1):5432/medinexus_test")
class ClinicalApplicationIntegrationTest {

    @LocalServerPort
    private int port;

    @Autowired
    private JdbcTemplate jdbc;

    private HttpResponse<String> get(String path) throws Exception {
        try (HttpClient client = HttpClient.newHttpClient()) {
            return client.send(HttpRequest.newBuilder(URI.create("http://localhost:" + port + path)).GET().build(),
                    HttpResponse.BodyHandlers.ofString());
        }
    }

    @Test
    void startsHealthyAsTheClinicalUser() throws Exception {
        HttpResponse<String> health = get("/actuator/health");
        assertThat(health.statusCode()).isEqualTo(200);
        assertThat(health.body()).contains("\"status\":\"UP\"");
        assertThat(get("/actuator/health/readiness").statusCode()).isEqualTo(200);
        assertThat(jdbc.queryForObject("SELECT current_user", String.class)).isEqualTo("clinical_svc");
    }

    @Test
    void flywayCreatedClinicalsTableInItsOwnSchema() {
        assertThat(jdbc.queryForList(
                "SELECT table_name FROM information_schema.tables WHERE table_schema = 'clinical' ORDER BY 1",
                String.class)).containsExactly("flyway_schema_history", "registered_patients");
        assertThat(jdbc.queryForObject(
                "SELECT version FROM clinical.flyway_schema_history WHERE success ORDER BY installed_rank DESC LIMIT 1",
                String.class)).isEqualTo("1");
    }

    @Test
    void otherServicesDataIsOutOfReach() {
        // clinical_svc has no rights on another service's schema (NIT-324). PostgreSQL refuses at the schema level.
        assertThatThrownBy(() -> jdbc.queryForObject("SELECT count(*) FROM identity.users", Long.class))
                .rootCause().hasMessageContaining("permission denied for schema identity");
        assertThatThrownBy(() -> jdbc.queryForObject("SELECT count(*) FROM messaging.messages", Long.class))
                .rootCause().hasMessageContaining("permission denied for schema messaging");
    }

    @Test
    void clinicalRoutesNeedASignedInUserAndInternalRoutesAServiceToken() throws Exception {
        HttpResponse<String> me = get("/api/patients/me");
        assertThat(me.statusCode()).isEqualTo(401);
        assertThat(me.body()).contains("\"status\":401");
        assertThat(get("/internal/patients/registered?personnummer=190001011234").statusCode()).isEqualTo(401);
    }
}
