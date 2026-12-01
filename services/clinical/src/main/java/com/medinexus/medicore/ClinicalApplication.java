package com.medinexus.medicore;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

/**
 * The Clinical service (US-02.02): patients, medical records and all FHIR access. It lives in the root package
 * {@code com.medinexus.medicore}, like the monolith, Identity and Messaging, so the classes moved here in NIT-333 keep
 * their packages, and Spring also finds the shared beans in {@code medicore-common} (for example
 * {@code GlobalExceptionHandler}).
 *
 * <p>NIT-332 laid the foundation (JWT security with the documented route rules, the "clinical" schema with its Flyway
 * baseline, the health check); NIT-333 moved the clinical endpoints and the internal API C1–C4 here (see
 * {@code com.medinexus.medicore.internal}).
 */
@SpringBootApplication
public class ClinicalApplication {

    public static void main(String[] args) {
        SpringApplication.run(ClinicalApplication.class, args);
    }
}
