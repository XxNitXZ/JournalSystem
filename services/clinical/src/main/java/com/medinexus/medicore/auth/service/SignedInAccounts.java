package com.medinexus.medicore.auth.service;

import static com.medinexus.medicore.security.jwt.JwtTokenService.CLAIM_FHIR_PATIENT_ID;
import static com.medinexus.medicore.security.jwt.JwtTokenService.CLAIM_FHIR_PRACTITIONER_ID;
import static com.medinexus.medicore.security.jwt.JwtTokenService.CLAIM_TYPE;
import static com.medinexus.medicore.security.jwt.JwtTokenService.TYPE_USER;

import java.util.Optional;

import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.stereotype.Component;

import com.medinexus.medicore.auth.dto.UserDto;

/**
 * Clinical's replacement for the Lab 1 {@code users.findById(principal.id())} lookups (docs/architecture.md D1): the
 * account's role and FHIR links come from the <b>verified JWT of the current request</b>, not from a database.
 *
 * <p>Only the signed-in account itself can be found: the request must carry a verified user token
 * ({@code typ=user}) whose {@code sub} is exactly the asked-for id. Anything else (no token, a service token, a
 * principal that doesn't belong to the token) gives empty, which every caller treats as "access denied". The token's
 * signature, expiry, issuer and claim shape were already checked by Spring Security and
 * {@code MediCoreClaimsValidator}; the {@link UserDto} principal was built from the same token by
 * {@code JwtPrincipalConverter}, which keeps the {@link Jwt} as the credentials.
 *
 * <p>Trade-off, as everywhere in Lab 2 (§9): a role or link changed in Identity is seen here when the token is
 * renewed (at most 30 minutes). A new {@code fhirPatientId} after approval arrives with the token that Identity
 * re-issues on {@code GET /api/auth/me} or {@code GET /api/journal-access/me}.
 */
@Component
public class SignedInAccounts {

    /** The signed-in account if it has this id, from its verified token; otherwise empty. */
    public Optional<ClinicalAccount> findById(Long accountId) {
        if (accountId == null || accountId <= 0) return Optional.empty();
        Authentication authentication = SecurityContextHolder.getContext().getAuthentication();
        if (authentication == null || !authentication.isAuthenticated()
                || !(authentication.getCredentials() instanceof Jwt token)
                || !(authentication.getPrincipal() instanceof UserDto user)
                || !TYPE_USER.equals(token.getClaimAsString(CLAIM_TYPE))
                || !accountId.toString().equals(token.getSubject()) || !accountId.equals(user.id())) {
            return Optional.empty();
        }
        return Optional.of(new ClinicalAccount(user.id(), user.email(), user.role(),
                token.getClaimAsString(CLAIM_FHIR_PATIENT_ID), token.getClaimAsString(CLAIM_FHIR_PRACTITIONER_ID)));
    }
}
