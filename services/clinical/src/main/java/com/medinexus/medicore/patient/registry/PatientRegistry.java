package com.medinexus.medicore.patient.registry;

import java.time.Clock;
import java.time.Instant;
import java.util.List;
import java.util.TreeSet;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * The Patients that belong to MediCore on the shared FHIR server: Clinical's {@code registered_patients}. Patient
 * search and profile reads are restricted to these IDs; nothing else on the shared server is ever searched or shown.
 * Only logical IDs are stored.
 *
 * <p>In Lab 1 a Patient linked to an account ({@code users.fhir_patient_id}) also counted. Clinical can't read
 * Identity's {@code users} (docs/architecture.md D5), so every linked Patient is in this table instead: journal access
 * only approves registered Patients, the operator command registers through C3 ({@code POST /internal/registry/{id}})
 * before it links, and {@code migrate-lab1-data.sql} copies the Lab 1 links in.
 */
@Service
public class PatientRegistry {

    private final RegisteredPatientRepository registered;
    private final Clock clock;

    @Autowired
    public PatientRegistry(RegisteredPatientRepository registered) {
        this(registered, Clock.systemUTC());
    }

    PatientRegistry(RegisteredPatientRepository registered, Clock clock) {
        this.registered = registered;
        this.clock = clock;
    }

    /** Records a Patient that MediCore has just created in FHIR. Recording the same ID again changes nothing. */
    @Transactional
    public void record(String fhirPatientId, Long registeredBy) {
        if (!registered.existsById(fhirPatientId)) {
            registered.saveAndFlush(new RegisteredPatient(fhirPatientId, registeredBy, Instant.now(clock)));
        }
    }

    /**
     * Records an existing Patient imported from the FHIR server (only its logical ID, the importing account and the
     * time). Returns true if this call registered it, false if it was already registered, also when another request
     * registered it concurrently.
     */
    @Transactional
    public boolean recordImport(String fhirPatientId, Long importedBy) {
        return registered.insertIfAbsent(fhirPatientId, importedBy, Instant.now(clock)) == 1;
    }

    /** True if the Patient has a row in {@code registered_patients} (registered or imported by MediCore). */
    @Transactional(readOnly = true)
    public boolean isRegistered(String fhirPatientId) {
        return registered.existsById(fhirPatientId);
    }

    /** True if the Patient belongs to MediCore (D5: the same as {@link #isRegistered} in Clinical). */
    @Transactional(readOnly = true)
    public boolean isKnown(String fhirPatientId) {
        return registered.existsById(fhirPatientId);
    }

    /** IDs of the registered Patients, sorted. */
    @Transactional(readOnly = true)
    public List<String> registeredIds() {
        return List.copyOf(new TreeSet<>(registered.findAllFhirPatientIds()));
    }

    /** All known Patient IDs, sorted and without duplicates (D5: the registered ones). */
    @Transactional(readOnly = true)
    public List<String> knownIds() {
        return registeredIds();
    }
}
