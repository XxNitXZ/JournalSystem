package com.medinexus.medicore.security.jwt;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.Duration;
import java.time.Instant;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.security.oauth2.jose.jws.MacAlgorithm;
import org.springframework.security.oauth2.jwt.JwsHeader;
import org.springframework.security.oauth2.jwt.JwtClaimsSet;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.JwtEncoderParameters;
import org.springframework.security.oauth2.jwt.JwtException;

/** Signing, verification and claim checks of the JWT package, without Spring. */
class JwtTokenServiceTest {

    private final JwtProperties properties = TestTokens.properties();
    private final JwtSecurityConfig config = new JwtSecurityConfig();
    private final JwtDecoder decoder = TestTokens.decoder();

    @ParameterizedTest
    @ValueSource(strings = {"", "   ", "too-short-31-bytes-0123456789ab"})
    void aMissingOrShortSecretStopsStartup(String secret) {
        assertThatThrownBy(() -> new JwtProperties(secret, Duration.ofSeconds(60), "medicore"))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("JWT_SECRET");
    }

    @Test
    void theSecretIsNeverPrinted() {
        assertThat(properties.toString()).doesNotContain(TestTokens.SECRET).contains("<hidden>");
    }

    @Test
    void aServiceTokenIsShortLivedAndHasTheServiceRole() {
        var jwt = decoder.decode(TestTokens.tokens().serviceToken("messaging"));
        assertThat(jwt.getClaimAsString("role")).isEqualTo("SERVICE");
        assertThat(jwt.getClaimAsString("typ")).isEqualTo("service");
        assertThat(jwt.getExpiresAt()).isEqualTo(jwt.getIssuedAt().plusSeconds(60));
    }

    @ParameterizedTest
    @ValueSource(strings = {"", "Clinical", "../etc", "a service"})
    void invalidServiceNamesAreRefused(String name) {
        assertThatThrownBy(() -> TestTokens.tokens().serviceToken(name)).isInstanceOf(IllegalArgumentException.class);
    }

    /** Correctly signed with our key, but with claims MediCore never writes: still rejected. */
    @ParameterizedTest
    @ValueSource(strings = {"no-type", "unknown-type", "user", "user-role", "no-role", "numeric-name", "other-issuer"})
    void correctlySignedTokensWithUnexpectedClaimsAreRejected(String variant) {
        Instant now = Instant.now();
        JwtClaimsSet.Builder claims = JwtClaimsSet.builder().issuer("medicore").subject("clinical").issuedAt(now)
                .expiresAt(now.plusSeconds(60)).claim("typ", "service").claim("role", "SERVICE");
        switch (variant) {
            case "no-type" -> claims.claims(map -> map.remove("typ"));
            case "unknown-type" -> claims.claim("typ", "admin");
            case "user" -> claims.claim("typ", "user").claim("role", "PATIENT").subject("42")
                    .claim("email", "user@example.com");
            case "user-role" -> claims.claim("role", "DOCTOR");
            case "no-role" -> claims.claims(map -> map.remove("role"));
            case "numeric-name" -> claims.subject("42");
            case "other-issuer" -> claims.issuer("someone-else");
            default -> throw new IllegalArgumentException(variant);
        }
        String token = config.jwtEncoder(properties).encode(JwtEncoderParameters.from(
                JwsHeader.with(MacAlgorithm.HS256).build(), claims.build())).getTokenValue();
        assertThatThrownBy(() -> decoder.decode(token)).isInstanceOf(JwtException.class);
    }
}
