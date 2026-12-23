package com.medinexus.medicore.search.security;

import java.nio.charset.StandardCharsets;
import java.util.Set;

import javax.crypto.spec.SecretKeySpec;

import org.eclipse.microprofile.config.inject.ConfigProperty;

import io.smallrye.jwt.algorithm.SignatureAlgorithm;
import io.smallrye.jwt.auth.principal.JWTAuthContextInfo;
import jakarta.annotation.Priority;
import jakarta.enterprise.context.ApplicationScoped;
import jakarta.enterprise.inject.Alternative;
import jakarta.enterprise.inject.Produces;

/**
 * How smallrye-jwt verifies MediCore's own service tokens (users' tokens: {@link KeycloakTokens}), with the same rules as the Spring
 * services' JwtSecurityConfig (docs/architecture.md §9).
 *
 * <ul>
 *   <li>every token, also Keycloak's, comes from the {@code Authorization: Bearer} header; cookies are never read
 *       (NIT-1021);</li>
 *   <li>HS256 signed with {@code JWT_SECRET}, used as its UTF-8 bytes like Spring;</li>
 *   <li>{@code iss=medicore}, expiry with 60 s clock skew;</li>
 *   <li>the role is in the claim {@code role}, not smallrye's default {@code groups}.</li>
 * </ul>
 *
 * <p>Set in code instead of {@code mp.jwt.*}/{@code smallrye.jwt.*} properties: in dev and test mode the smallrye-jwt
 * Dev Service adds a generated RSA public key, which overrides {@code smallrye.jwt.verify.secretkey} (it doesn't count a
 * secret key as configured), so every real token got 401. This producer replaces smallrye-jwt's own
 * ({@code @Alternative @Priority}), so nothing can swap the key. The claim shape is checked by MediCoreClaimsCheck.
 */
@ApplicationScoped
public class JwtVerification {

    static final String ISSUER = "medicore";
    static final int CLOCK_SKEW_SECONDS = 60;
    static final int MIN_SECRET_BYTES = 32;

    @Produces
    @Alternative
    @Priority(1)
    @ApplicationScoped
    JWTAuthContextInfo contextInfo(@ConfigProperty(name = "medicore.jwt.secret") String secret) {
        JWTAuthContextInfo info = new JWTAuthContextInfo();
        info.setSecretVerificationKey(new SecretKeySpec(requireStrong(secret), "HmacSHA256"));
        info.setSignatureAlgorithm(Set.of(SignatureAlgorithm.HS256));
        info.setIssuedBy(ISSUER);
        info.setExpGracePeriodSecs(CLOCK_SKEW_SECONDS);
        info.setTokenHeader("Authorization");
        info.setGroupsPath("role");
        info.setRequireNamedPrincipal(true);
        return info;
    }

    /** At least 32 bytes, like common's JwtProperties. The message never contains the secret. */
    static byte[] requireStrong(String secret) {
        byte[] bytes = secret == null ? new byte[0] : secret.getBytes(StandardCharsets.UTF_8);
        if (secret == null || secret.isBlank() || bytes.length < MIN_SECRET_BYTES) {
            throw new IllegalStateException("JWT_SECRET must be set and at least " + MIN_SECRET_BYTES + " bytes long");
        }
        return bytes;
    }
}
