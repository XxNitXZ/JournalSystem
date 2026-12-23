package com.medinexus.medicore.oldlogin;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;

import javax.crypto.SecretKey;
import javax.crypto.spec.SecretKeySpec;

import org.springframework.http.ResponseCookie;
import org.springframework.security.oauth2.core.DelegatingOAuth2TokenValidator;
import org.springframework.security.oauth2.core.OAuth2TokenValidator;
import org.springframework.security.oauth2.jose.jws.MacAlgorithm;
import org.springframework.security.oauth2.jwt.JwsHeader;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.jwt.JwtClaimsSet;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.JwtEncoder;
import org.springframework.security.oauth2.jwt.JwtEncoderParameters;
import org.springframework.security.oauth2.jwt.JwtValidators;
import org.springframework.security.oauth2.jwt.NimbusJwtDecoder;
import org.springframework.security.oauth2.jwt.NimbusJwtEncoder;

import com.medinexus.medicore.security.jwt.JwtTokenService;
import com.medinexus.medicore.security.jwt.MediCoreClaimsValidator;
import com.nimbusds.jose.jwk.source.ImmutableSecret;

/**
 * The Lab 1/2 login of the monolith: user tokens signed with {@code JWT_SECRET}, in the cookie {@code medicore_token}.
 * Moved here from {@code medicore-common} when the services dropped it for Keycloak (NIT-1021). Only the monolith, which
 * is no longer deployed, uses it.
 */
public class OldLoginTokens {

    public static final String COOKIE = "medicore_token";
    static final Duration TTL = Duration.ofMinutes(30);
    private static final String ISSUER = "medicore";

    private final JwtEncoder encoder;
    private final SecretKey key;
    private final boolean secureCookie;
    private final Clock clock;

    public OldLoginTokens(String secret, boolean secureCookie, Clock clock) {
        this.key = new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256");
        this.encoder = new NimbusJwtEncoder(new ImmutableSecret<>(key));
        this.secureCookie = secureCookie;
        this.clock = clock;
    }

    /** Accepts the login's user tokens and service tokens, both HS256. */
    public JwtDecoder decoder() {
        OAuth2TokenValidator<Jwt> user = new MediCoreClaimsValidator(JwtTokenService.TYPE_USER);
        OAuth2TokenValidator<Jwt> service = new MediCoreClaimsValidator(JwtTokenService.TYPE_SERVICE);
        NimbusJwtDecoder decoder = NimbusJwtDecoder.withSecretKey(key).macAlgorithm(MacAlgorithm.HS256).build();
        decoder.setJwtValidator(new DelegatingOAuth2TokenValidator<>(JwtValidators.createDefaultWithIssuer(ISSUER),
                token -> JwtTokenService.TYPE_SERVICE.equals(token.getClaimAsString(JwtTokenService.CLAIM_TYPE))
                        ? service.validate(token) : user.validate(token)));
        return decoder;
    }

    public String userToken(UserClaims account) {
        Instant now = clock.instant();
        JwtClaimsSet.Builder claims = JwtClaimsSet.builder()
                .issuer(ISSUER)
                .subject(account.accountId().toString())
                .issuedAt(now)
                .expiresAt(now.plus(TTL))
                .claim(JwtTokenService.CLAIM_TYPE, JwtTokenService.TYPE_USER)
                .claim(JwtTokenService.CLAIM_ROLE, account.role().name())
                .claim(JwtTokenService.CLAIM_EMAIL, account.email());
        putIfPresent(claims, JwtTokenService.CLAIM_GIVEN_NAME, account.givenName());
        putIfPresent(claims, JwtTokenService.CLAIM_FAMILY_NAME, account.familyName());
        putIfPresent(claims, JwtTokenService.CLAIM_FHIR_PATIENT_ID, account.fhirPatientId());
        putIfPresent(claims, JwtTokenService.CLAIM_FHIR_PRACTITIONER_ID, account.fhirPractitionerId());
        return encoder.encode(JwtEncoderParameters.from(JwsHeader.with(MacAlgorithm.HS256).build(), claims.build()))
                .getTokenValue();
    }

    public ResponseCookie tokenCookie(String token) {
        return cookie(token, TTL.toSeconds());
    }

    /** Overwrites the token cookie with an empty, already expired one (logout). */
    public ResponseCookie clearedCookie() {
        return cookie("", 0);
    }

    private ResponseCookie cookie(String value, long maxAgeSeconds) {
        return ResponseCookie.from(COOKIE, value).httpOnly(true).secure(secureCookie).sameSite("Strict").path("/")
                .maxAge(maxAgeSeconds).build();
    }

    private static void putIfPresent(JwtClaimsSet.Builder claims, String name, String value) {
        if (value != null) claims.claim(name, value);
    }
}
