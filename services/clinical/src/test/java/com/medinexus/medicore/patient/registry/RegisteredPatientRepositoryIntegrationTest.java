package com.medinexus.medicore.patient.registry;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.Instant;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.transaction.annotation.Transactional;

/**
 * NIT-334: the SQL of Clinical's registry ({@code clinical.registered_patients}) against real PostgreSQL, which the
 * unit tests only mock: {@code insertIfAbsent}'s {@code ON CONFLICT DO NOTHING} and the ID format constraint.
 * Every test runs in a transaction that is rolled back, with fictional IDs, so no row remains.
 *
 * <p>Needs the local test database prepared with init-schemas.sql (DB_URL, CLINICAL_DB_PASSWORD); skipped otherwise,
 * and never run against medinexus_db or any other database.
 */
@SpringBootTest
@Transactional
@EnabledIfEnvironmentVariable(named = "CLINICAL_DB_PASSWORD", matches = ".+")
// Never against medinexus_db or any other database: only the local test database (NIT-334).
@EnabledIfEnvironmentVariable(named = "DB_URL", matches = "jdbc:postgresql://(localhost|127\\.0\\.0\\.1):5432/medinexus_test")
class RegisteredPatientRepositoryIntegrationTest {

    @Autowired
    private RegisteredPatientRepository repository;

    @Autowired
    private PatientRegistry registry;

    private static String syntheticId() {
        return "nit334-" + UUID.randomUUID().toString().substring(0, 18);
    }

    @Test
    void insertIfAbsentInsertsOnceAndNeverOverwrites() {
        String id = syntheticId();
        Instant first = Instant.parse("2026-01-01T10:00:00Z");

        assertThat(repository.insertIfAbsent(id, 7L, first)).isEqualTo(1);
        assertThat(repository.insertIfAbsent(id, 8L, Instant.parse("2026-02-01T10:00:00Z"))).isZero();

        RegisteredPatient row = repository.findById(id).orElseThrow();
        assertThat(row.getRegisteredBy()).isEqualTo(7L);
        assertThat(row.getRegisteredAt()).isEqualTo(first);
        assertThat(repository.findAllFhirPatientIds()).contains(id);
    }

    @Test
    void theRegistryRecordsRegistrationsAndImportsIdempotently() {
        String registered = syntheticId();
        String imported = syntheticId();

        registry.record(registered, 7L);
        registry.record(registered, 8L);
        assertThat(registry.recordImport(imported, null)).isTrue();
        assertThat(registry.recordImport(imported, 9L)).isFalse();

        assertThat(registry.isKnown(registered)).isTrue();
        assertThat(registry.isKnown(imported)).isTrue();
        assertThat(repository.findById(registered).orElseThrow().getRegisteredBy()).isEqualTo(7L);
        assertThat(repository.findById(imported).orElseThrow().getRegisteredBy()).isNull();
        assertThat(registry.knownIds()).contains(registered, imported).isSorted();
    }

    @Test
    void theDatabaseRejectsAnIdThatIsNotALogicalFhirId() {
        assertThatThrownBy(() -> repository.insertIfAbsent("not a fhir id!", 7L, Instant.now()))
                .isInstanceOf(DataIntegrityViolationException.class);
    }
}
