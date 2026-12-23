package com.medinexus.medicore.security.jwt;

import java.text.ParseException;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.security.oauth2.jwt.BadJwtException;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.JwtException;

import com.nimbusds.jose.jwk.source.RateLimitReachedException;
import com.nimbusds.jwt.JWTParser;

/**
 * Accepts two kinds of token: users' from Keycloak (NIT-981), and MediCore's own for calls between services (until
 * NIT-1005). A user token that MediCore signed itself, as the old login did, is refused (NIT-1021).
 *
 * <p>The {@code iss} claim is read <b>before</b> anything is verified, and only to choose the decoder. That is safe:
 * each decoder then checks the signature with its own key and algorithm only (Keycloak RS256, MediCore HS256) and
 * requires its own issuer. So a token can't get a weaker check by naming another issuer, and Keycloak's public key can
 * never be used as an HS256 secret.
 */
class IssuerRoutingJwtDecoder implements JwtDecoder {

    private static final Logger log = LoggerFactory.getLogger(IssuerRoutingJwtDecoder.class);

    private final String keycloakIssuer;
    private final JwtDecoder keycloak;
    private final JwtDecoder medicore;

    IssuerRoutingJwtDecoder(String keycloakIssuer, JwtDecoder keycloak, JwtDecoder medicore) {
        this.keycloakIssuer = keycloakIssuer;
        this.keycloak = keycloak;
        this.medicore = medicore;
    }

    @Override
    public Jwt decode(String token) {
        return keycloakIssuer.equals(unverifiedIssuer(token)) ? decodeKeycloak(token) : medicore.decode(token);
    }

    /**
     * If Keycloak's keys can't be fetched, the token can't be checked, so it is refused like any other bad token (401).
     * Spring would otherwise answer 500. The warning tells an operator the real reason.
     */
    private Jwt decodeKeycloak(String token) {
        try {
            return keycloak.decode(token);
        } catch (BadJwtException invalid) {
            throw invalid;
        } catch (JwtException noKeys) {
            // Rate limit: tokens with unknown key ids keep coming, which is not an outage.
            if (!(noKeys.getCause() instanceof RateLimitReachedException)) {
                log.warn("Keycloak's public keys could not be read; its tokens are refused: {}", noKeys.getMessage());
            }
            throw new BadJwtException("The token could not be verified", noKeys);
        }
    }

    private static String unverifiedIssuer(String token) {
        try {
            return JWTParser.parse(token).getJWTClaimsSet().getIssuer();
        } catch (ParseException | RuntimeException malformed) {
            throw new BadJwtException("Malformed token", malformed);
        }
    }
}
