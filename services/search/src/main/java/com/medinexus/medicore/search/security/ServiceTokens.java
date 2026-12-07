package com.medinexus.medicore.search.security;

import java.time.Duration;

import org.eclipse.microprofile.config.inject.ConfigProperty;

import io.smallrye.jwt.build.Jwt;
import jakarta.enterprise.context.ApplicationScoped;

/**
 * Signs the short-lived token Search sends to other MediCore services, in the same shape as Spring's
 * {@code JwtTokenService.serviceToken("search")} (docs/architecture.md §9): {@code iss=medicore}, {@code typ=service},
 * {@code role=SERVICE}, {@code sub=search}, 60 seconds, HS256 with JWT_SECRET. Clinical accepts only such tokens on
 * {@code /internal/**}. A new token per call: signing is cheap and nothing expires mid-request.
 */
@ApplicationScoped
public class ServiceTokens {

    static final String SUBJECT = "search";
    static final Duration TTL = Duration.ofSeconds(60);

    private final String secret;

    public ServiceTokens(@ConfigProperty(name = "medicore.jwt.secret") String secret) {
        JwtVerification.requireStrong(secret);
        this.secret = secret;
    }

    /** The value of an {@code Authorization} header. */
    public String bearer() {
        String token = Jwt.issuer(JwtVerification.ISSUER)
                .subject(SUBJECT)
                .claim("typ", "service")
                .claim("role", "SERVICE")
                .expiresIn(TTL)
                .jws().algorithm(io.smallrye.jwt.algorithm.SignatureAlgorithm.HS256)
                .signWithSecret(secret);
        return "Bearer " + token;
    }
}
