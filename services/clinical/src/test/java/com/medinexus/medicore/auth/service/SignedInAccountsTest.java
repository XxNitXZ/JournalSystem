package com.medinexus.medicore.auth.service;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.jwt.JwtDecoder;

import com.medinexus.medicore.auth.dto.UserDto;
import com.medinexus.medicore.auth.entity.Role;
import com.medinexus.medicore.security.jwt.JwtPrincipalConverter;
import com.medinexus.medicore.security.jwt.JwtSecurityConfig;
import com.medinexus.medicore.security.jwt.TestTokens;
import com.medinexus.medicore.security.jwt.UserClaims;

/**
 * D1: the signed-in account comes from the verified JWT of the request. Tokens are real (test key), verified by the
 * real decoder and turned into the principal by the real converter, exactly as in the filter chain.
 */
class SignedInAccountsTest {

    private final JwtDecoder decoder = new JwtSecurityConfig().jwtDecoder(TestTokens.properties());
    private final SignedInAccounts accounts = new SignedInAccounts();

    @AfterEach
    void clear() {
        SecurityContextHolder.clearContext();
    }

    private void signIn(String token) {
        SecurityContextHolder.getContext().setAuthentication(new JwtPrincipalConverter().convert(decoder.decode(token)));
    }

    private static String userToken(long id, Role role, String fhirPatientId, String fhirPractitionerId) {
        return TestTokens.tokens().userToken(new UserClaims(id, "user@example.test", role, "Anna", "Testsson",
                fhirPatientId, fhirPractitionerId));
    }

    @Test
    void theSignedInAccountIsReadFromItsVerifiedTokenWithItsFhirLinks() {
        signIn(userToken(8L, Role.PATIENT, "syn-patient-1", null));
        assertThat(accounts.findById(8L))
                .contains(new ClinicalAccount(8L, "user@example.test", Role.PATIENT, "syn-patient-1", null));

        signIn(userToken(7L, Role.DOCTOR, null, "syn-pract-1"));
        assertThat(accounts.findById(7L))
                .contains(new ClinicalAccount(7L, "user@example.test", Role.DOCTOR, null, "syn-pract-1"));
    }

    @Test
    void anUnlinkedPatientHasNoFhirPatientId() {
        signIn(userToken(8L, Role.PATIENT, null, null));
        assertThat(accounts.findById(8L)).hasValueSatisfying(account -> assertThat(account.fhirPatientId()).isNull());
    }

    @Test
    void onlyTheSignedInAccountItselfCanBeFound() {
        signIn(userToken(8L, Role.PATIENT, "syn-patient-1", null));
        // Another account's id never resolves, so its role or record can't be borrowed.
        assertThat(accounts.findById(9L)).isEmpty();
        assertThat(accounts.findById(null)).isEmpty();
        assertThat(accounts.findById(0L)).isEmpty();
        assertThat(accounts.findById(-8L)).isEmpty();
    }

    @Test
    void serviceTokensAndRequestsWithoutAVerifiedTokenHaveNoAccount() {
        assertThat(accounts.findById(8L)).as("no authentication").isEmpty();

        signIn(TestTokens.tokens().serviceToken("identity"));
        assertThat(accounts.findById(8L)).as("service token").isEmpty();

        // A principal without a verified JWT behind it (e.g. set up by other code) is not trusted.
        SecurityContextHolder.getContext().setAuthentication(UsernamePasswordAuthenticationToken.authenticated(
                new UserDto(8L, "user@example.test", Role.DOCTOR), null,
                List.of(new SimpleGrantedAuthority("ROLE_DOCTOR"))));
        assertThat(accounts.findById(8L)).as("no JWT credentials").isEmpty();
    }
}
