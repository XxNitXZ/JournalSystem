package com.medinexus.medicore.security.jwt;

import java.time.Clock;
import java.time.Instant;

import org.springframework.security.oauth2.jose.jws.MacAlgorithm;
import org.springframework.security.oauth2.jwt.JwsHeader;
import org.springframework.security.oauth2.jwt.JwtClaimsSet;
import org.springframework.security.oauth2.jwt.JwtEncoder;
import org.springframework.security.oauth2.jwt.JwtEncoderParameters;

/**
 * Signs the token a service sends when it calls another service's {@code /internal/**} endpoint, as
 * {@code Authorization: Bearer}. It carries {@code role=SERVICE} and lives {@link JwtProperties#serviceTtl()}. User
 * tokens come from Keycloak only; the {@code typ} claim tells the two apart (docs/architecture.md §9).
 */
public class JwtTokenService {

    public static final String TYPE_USER = "user";
    public static final String TYPE_SERVICE = "service";
    public static final String SERVICE_ROLE = "SERVICE";

    public static final String CLAIM_TYPE = "typ";
    public static final String CLAIM_ROLE = "role";
    public static final String CLAIM_EMAIL = "email";
    public static final String CLAIM_GIVEN_NAME = "givenName";
    public static final String CLAIM_FAMILY_NAME = "familyName";
    public static final String CLAIM_FHIR_PATIENT_ID = "fhirPatientId";
    public static final String CLAIM_FHIR_PRACTITIONER_ID = "fhirPractitionerId";

    private final JwtEncoder encoder;
    private final JwtProperties properties;
    private final Clock clock;

    public JwtTokenService(JwtEncoder encoder, JwtProperties properties, Clock clock) {
        this.encoder = encoder;
        this.properties = properties;
        this.clock = clock;
    }

    /** A short-lived token that lets {@code serviceName} call another service's {@code /internal/**} endpoints. */
    public String serviceToken(String serviceName) {
        if (serviceName == null || !serviceName.matches("[a-z][a-z0-9-]{0,31}")) {
            throw new IllegalArgumentException("Invalid service name");
        }
        Instant now = clock.instant();
        return sign(JwtClaimsSet.builder()
                .issuer(properties.issuer())
                .subject(serviceName)
                .issuedAt(now)
                .expiresAt(now.plus(properties.serviceTtl()))
                .claim(CLAIM_TYPE, TYPE_SERVICE)
                .claim(CLAIM_ROLE, SERVICE_ROLE)
                .build());
    }

    private String sign(JwtClaimsSet claims) {
        JwsHeader header = JwsHeader.with(MacAlgorithm.HS256).build();
        return encoder.encode(JwtEncoderParameters.from(header, claims)).getTokenValue();
    }
}
