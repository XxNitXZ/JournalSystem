package com.medinexus.medicore.security.jwt;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Date;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;
import java.util.stream.Stream;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.EnumSource;
import org.junit.jupiter.params.provider.MethodSource;
import org.springframework.security.oauth2.jwt.BadJwtException;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.jwt.JwtDecoder;

import com.medinexus.medicore.auth.dto.UserDto;
import com.medinexus.medicore.auth.entity.Role;
import com.nimbusds.jose.JWSAlgorithm;
import com.nimbusds.jose.JWSHeader;
import com.nimbusds.jose.crypto.MACSigner;
import com.nimbusds.jwt.JWTClaimsSet;
import com.nimbusds.jwt.PlainJWT;
import com.nimbusds.jwt.SignedJWT;

/** NIT-981 and NIT-1019: which Keycloak tokens Identity, Clinical and Messaging accept, and the account they give. */
class KeycloakTokenTest {

    private final FakeKeycloak keycloak = new FakeKeycloak();
    private final JwtDecoder decoder = TestTokens.decoder(keycloak.keysUrl());

    @AfterEach
    void stop() {
        keycloak.close();
    }

    @ParameterizedTest
    @EnumSource(Role.class)
    void aValidTokenGivesTheAccountFromAccountIdAndItsRole(Role role) {
        Jwt token = decoder.decode(keycloak.token(role.name(), 42));
        var authentication = new JwtPrincipalConverter().convert(token);
        assertThat(authentication.getPrincipal())
                .isEqualTo(new UserDto(42L, "anna@example.test", role, "Anna", "Testsson"));
        assertThat(authentication.getAuthorities()).extracting(Object::toString).containsExactly("ROLE_" + role);
        assertThat(token.getClaimAsString(role == Role.PATIENT ? "fhirPatientId" : "fhirPractitionerId"))
                .isEqualTo(role == Role.PATIENT ? "syn-patient-1" : "syn-pract-1");
    }

    @Test
    void serviceTokensNeedNoKeycloak() {
        assertThat(decoder.decode(TestTokens.tokens().serviceToken("clinical")).getSubject()).isEqualTo("clinical");
        assertThat(keycloak.keyRequests()).isZero();
    }

    /** NIT-1021: whoever has JWT_SECRET can still not sign in as a user. */
    @ParameterizedTest
    @EnumSource(Role.class)
    void aUserTokenSignedByMediCoreItselfIsRefused(Role role) {
        String old = TestTokens.oldLoginToken(new UserClaims(7L, "a@example.test", role, null, null, null, null));
        assertThatThrownBy(() -> decoder.decode(old)).isInstanceOf(BadJwtException.class);
    }

    static Stream<Arguments> badClaims() {
        Instant now = Instant.now();
        return Stream.of(
                bad("another realm", c -> c.issuer("http://localhost/auth/realms/master")),
                bad("another audience", c -> c.audience("account")),
                bad("no audience", c -> c.audience((String) null)),
                bad("expired beyond the 60 s skew", c -> c.expirationTime(Date.from(now.minusSeconds(90)))
                        .issueTime(Date.from(now.minusSeconds(400)))),
                bad("no expiry", c -> c.expirationTime(null)),
                bad("an ID token", c -> c.claim("typ", "ID")),
                bad("claims to be MediCore's own type", c -> c.claim("typ", "service").claim("role", "SERVICE")),
                bad("no account_id", c -> c.claim("account_id", null)),
                bad("no account_id but a numeric sub", c -> c.claim("account_id", null).subject("42")),
                bad("account_id is empty", c -> c.claim("account_id", "")),
                bad("account_id is text", c -> c.claim("account_id", "42x")),
                bad("account_id is zero", c -> c.claim("account_id", "0")),
                bad("account_id is negative", c -> c.claim("account_id", "-42")),
                bad("account_id is too large", c -> c.claim("account_id", "9223372036854775808")),
                bad("account_id is a list", c -> c.claim("account_id", List.of("42", "43"))),
                bad("no roles", c -> c.claim("realm_access", null)),
                bad("only an unknown role", c -> c.claim("realm_access", Map.of("roles", List.of("offline_access")))),
                bad("a role outside realm_access", c -> c.claim("realm_access", null).claim("role", "DOCTOR")),
                bad("SERVICE as a role", c -> c.claim("realm_access", Map.of("roles", List.of("SERVICE")))),
                bad("two MediCore roles", c -> c.claim("realm_access", Map.of("roles", List.of("DOCTOR", "PATIENT")))),
                bad("a blank email", c -> c.claim("email", " ")),
                bad("no email", c -> c.claim("email", null)));
    }

    private static Arguments bad(String why, Consumer<JWTClaimsSet.Builder> change) {
        return Arguments.of(why, change);
    }

    @ParameterizedTest(name = "{0}")
    @MethodSource("badClaims")
    void aCorrectlySignedTokenWithWrongClaimsIsRejected(String why, Consumer<JWTClaimsSet.Builder> change) {
        String token = keycloak.token("DOCTOR", 42, change);
        assertThatThrownBy(() -> decoder.decode(token)).isInstanceOf(BadJwtException.class);
    }

    @Test
    void forgedSignaturesAreRejected() throws Exception {
        JWTClaimsSet claims = FakeKeycloak.claims("DOCTOR", 42, c -> { });
        // Another key that uses the real key's id.
        String otherKey = FakeKeycloak.sign(FakeKeycloak.newKey(keycloak.key().getKeyID()), claims);
        // HS256 with the public key as the secret, and with MediCore's own secret.
        String publicKeyAsSecret = hs256(claims, keycloak.key().toRSAPublicKey().getEncoded());
        String ownSecret = hs256(claims, TestTokens.SECRET.getBytes(StandardCharsets.UTF_8));
        String unsigned = new PlainJWT(claims).serialize();
        for (String token : List.of(otherKey, publicKeyAsSecret, ownSecret, unsigned, "abc.def.ghi", "")) {
            assertThatThrownBy(() -> decoder.decode(token)).isInstanceOf(BadJwtException.class);
        }
        // Signed by Keycloak, but claiming to come from MediCore itself.
        String wrongSide = keycloak.token("DOCTOR", 42, c -> c.issuer("medicore").subject("42").claim("typ", "user")
                .claim("role", "DOCTOR"));
        assertThatThrownBy(() -> decoder.decode(wrongSide)).isInstanceOf(BadJwtException.class);
    }

    private static String hs256(JWTClaimsSet claims, byte[] secret) throws Exception {
        SignedJWT token = new SignedJWT(new JWSHeader(JWSAlgorithm.HS256), claims);
        token.sign(new MACSigner(secret));
        return token.serialize();
    }

    @Test
    void theKeysAreFetchedOnceAndAgainAfterARotation() {
        for (int i = 0; i < 5; i++) decoder.decode(keycloak.token("DOCTOR", 42));
        assertThat(keycloak.keyRequests()).isEqualTo(1);
        keycloak.rotateKey("key-2");
        assertThat(decoder.decode(keycloak.token("DOCTOR", 42)).getSubject()).isEqualTo("42");
        assertThat(keycloak.keyRequests()).isEqualTo(2);
    }

    @Test
    void withoutKeysTokensAreRefusedUntilKeycloakIsBack() {
        keycloak.setDown(true);
        String token = keycloak.token("DOCTOR", 42);
        assertThatThrownBy(() -> decoder.decode(token)).isInstanceOf(BadJwtException.class);
        keycloak.setDown(false);
        assertThat(decoder.decode(token).getSubject()).isEqualTo("42");
    }
}
