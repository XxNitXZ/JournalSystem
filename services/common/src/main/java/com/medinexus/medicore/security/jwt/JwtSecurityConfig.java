package com.medinexus.medicore.security.jwt;

import java.net.MalformedURLException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;

import javax.crypto.SecretKey;
import javax.crypto.spec.SecretKeySpec;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.oauth2.core.DelegatingOAuth2TokenValidator;
import org.springframework.security.oauth2.jose.jws.MacAlgorithm;
import org.springframework.security.oauth2.jose.jws.SignatureAlgorithm;
import org.springframework.security.oauth2.jwt.JwtAudienceValidator;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.JwtEncoder;
import org.springframework.security.oauth2.jwt.JwtValidators;
import org.springframework.security.oauth2.jwt.NimbusJwtDecoder;
import org.springframework.security.oauth2.jwt.NimbusJwtEncoder;

import com.medinexus.medicore.common.http.ServiceClients;
import com.nimbusds.jose.jwk.source.ImmutableSecret;
import com.nimbusds.jose.jwk.source.JWKSource;
import com.nimbusds.jose.jwk.source.JWKSourceBuilder;
import com.nimbusds.jose.proc.SecurityContext;
import com.nimbusds.jose.util.DefaultResourceRetriever;

/**
 * Beans for JWT authentication. User tokens come from Keycloak and are verified with its public keys (NIT-981). The
 * services' own tokens for calls to each other are signed and verified with the HS256 key from
 * {@code medinexus.jwt.secret} until NIT-1005.
 * Self-contained so it can move to the shared {@code common} module (NIT-788) and be imported by every service.
 */
@Configuration(proxyBeanMethods = false)
@EnableConfigurationProperties({JwtProperties.class, KeycloakProperties.class})
public class JwtSecurityConfig {

    @Bean
    public JwtEncoder jwtEncoder(JwtProperties properties) {
        return new NimbusJwtEncoder(new ImmutableSecret<>(signingKey(properties)));
    }

    /** Every request's token goes through here: a user's from Keycloak or another service's, chosen by issuer. */
    @Bean
    public JwtDecoder jwtDecoder(JwtProperties properties, KeycloakProperties keycloak) {
        return new IssuerRoutingJwtDecoder(keycloak.issuer(), keycloakDecoder(keycloak), medicoreDecoder(properties));
    }

    /**
     * Verifies a Keycloak token: RS256 signature with Keycloak's public keys, expiry (60 s clock skew), issuer, audience,
     * and a valid {@code account_id} and role ({@link KeycloakClaimsConverter}).
     */
    private static JwtDecoder keycloakDecoder(KeycloakProperties keycloak) {
        NimbusJwtDecoder decoder = NimbusJwtDecoder.withJwkSource(keycloakKeys(keycloak.jwkSetUri()))
                .jwsAlgorithm(SignatureAlgorithm.RS256)
                .build();
        decoder.setClaimSetConverter(new KeycloakClaimsConverter());
        decoder.setJwtValidator(new DelegatingOAuth2TokenValidator<>(
                JwtValidators.createDefaultWithIssuer(keycloak.issuer()),
                new JwtAudienceValidator(keycloak.audience()),
                new MediCoreClaimsValidator(JwtTokenService.TYPE_USER)));
        return decoder;
    }

    /**
     * Keycloak's public keys: fetched when the first Keycloak token arrives (so a service starts without Keycloak),
     * kept for 5 minutes, and fetched again for an unknown key id, but at most every 30 seconds. While Keycloak is
     * down, the last keys stay usable for up to 4 hours.
     */
    private static JWKSource<SecurityContext> keycloakKeys(String address) {
        try {
            return JWKSourceBuilder.<SecurityContext>create(URI.create(address).toURL(),
                            new DefaultResourceRetriever(2_000, 3_000, JWKSourceBuilder.DEFAULT_HTTP_SIZE_LIMIT))
                    .refreshAheadCache(false)
                    .outageTolerant(Duration.ofHours(4).toMillis())
                    .build();
        } catch (MalformedURLException | IllegalArgumentException invalid) {
            throw new IllegalArgumentException("medinexus.keycloak.jwk-set-uri (env KEYCLOAK_JWKS_URL) is not a URL",
                    invalid);
        }
    }

    /** Verifies a service token: HS256 signature, expiry (60 s clock skew), issuer and claim shape. Never a user. */
    private static JwtDecoder medicoreDecoder(JwtProperties properties) {
        NimbusJwtDecoder decoder = NimbusJwtDecoder.withSecretKey(signingKey(properties))
                .macAlgorithm(MacAlgorithm.HS256)
                .build();
        decoder.setJwtValidator(new DelegatingOAuth2TokenValidator<>(
                JwtValidators.createDefaultWithIssuer(properties.issuer()),
                new MediCoreClaimsValidator(JwtTokenService.TYPE_SERVICE)));
        return decoder;
    }

    @Bean
    public JwtTokenService jwtTokenService(JwtEncoder encoder, JwtProperties properties) {
        return new JwtTokenService(encoder, properties, Clock.systemUTC());
    }

    @Bean
    public JwtPrincipalConverter jwtPrincipalConverter() {
        return new JwtPrincipalConverter();
    }

    /** Clients for calls to other services, signed as {@code medinexus.service-name} (NIT-328). */
    @Bean
    public ServiceClients serviceClients(JwtTokenService tokens,
            @Value("${medinexus.service-name:medicore}") String serviceName) {
        return new ServiceClients(tokens, serviceName);
    }

    private static SecretKey signingKey(JwtProperties properties) {
        return new SecretKeySpec(properties.secret().getBytes(StandardCharsets.UTF_8), "HmacSHA256");
    }
}
