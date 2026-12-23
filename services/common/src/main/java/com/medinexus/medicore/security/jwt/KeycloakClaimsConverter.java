package com.medinexus.medicore.security.jwt;

import static com.medinexus.medicore.security.jwt.JwtTokenService.CLAIM_EMAIL;
import static com.medinexus.medicore.security.jwt.JwtTokenService.CLAIM_FAMILY_NAME;
import static com.medinexus.medicore.security.jwt.JwtTokenService.CLAIM_FHIR_PATIENT_ID;
import static com.medinexus.medicore.security.jwt.JwtTokenService.CLAIM_FHIR_PRACTITIONER_ID;
import static com.medinexus.medicore.security.jwt.JwtTokenService.CLAIM_GIVEN_NAME;
import static com.medinexus.medicore.security.jwt.JwtTokenService.CLAIM_ROLE;
import static com.medinexus.medicore.security.jwt.JwtTokenService.CLAIM_TYPE;
import static com.medinexus.medicore.security.jwt.JwtTokenService.TYPE_USER;

import java.util.Collection;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import org.springframework.core.convert.converter.Converter;
import org.springframework.security.oauth2.jwt.JwtClaimNames;
import org.springframework.security.oauth2.jwt.MappedJwtClaimSetConverter;

import com.medinexus.medicore.auth.entity.Role;

/**
 * Translates the claims of a Keycloak access token into the ones MediCore's own user tokens have, so everything after
 * the decoder (principal, role rules, {@code SignedInAccounts}) treats both the same (NIT-981, NIT-1019):
 *
 * <table>
 *   <tr><td>{@code account_id}</td><td>→ {@code sub}: MediCore's account id. Keycloak's own {@code sub} is its
 *       internal user id, which no MediCore table knows.</td></tr>
 *   <tr><td>{@code realm_access.roles}</td><td>→ {@code role}: the one MediCore role in it</td></tr>
 *   <tr><td>{@code typ=Bearer}</td><td>→ {@code typ=user}; an ID or refresh token has another {@code typ}</td></tr>
 *   <tr><td>{@code given_name}, {@code family_name}</td><td>→ {@code givenName}, {@code familyName}</td></tr>
 * </table>
 *
 * A claim that is missing or malformed is left out, and {@link MediCoreClaimsValidator} then rejects the token (401).
 * There is never a fallback to Keycloak's {@code sub}. {@code iss} is kept: it still says who issued the token.
 */
class KeycloakClaimsConverter implements Converter<Map<String, Object>, Map<String, Object>> {

    static final String CLAIM_ACCOUNT_ID = "account_id";

    private final Converter<Map<String, Object>, Map<String, Object>> defaults =
            MappedJwtClaimSetConverter.withDefaults(Map.of());

    @Override
    public Map<String, Object> convert(Map<String, Object> keycloak) {
        Map<String, Object> claims = new HashMap<>(defaults.convert(keycloak));
        set(claims, CLAIM_TYPE, "Bearer".equals(keycloak.get("typ")) ? TYPE_USER : null);
        set(claims, JwtClaimNames.SUB, accountId(keycloak.get(CLAIM_ACCOUNT_ID)));
        set(claims, CLAIM_ROLE, role(keycloak.get("realm_access")));
        set(claims, CLAIM_EMAIL, text(keycloak.get(CLAIM_EMAIL)));
        set(claims, CLAIM_GIVEN_NAME, text(keycloak.get("given_name")));
        set(claims, CLAIM_FAMILY_NAME, text(keycloak.get("family_name")));
        set(claims, CLAIM_FHIR_PATIENT_ID, text(keycloak.get(CLAIM_FHIR_PATIENT_ID)));
        set(claims, CLAIM_FHIR_PRACTITIONER_ID, text(keycloak.get(CLAIM_FHIR_PRACTITIONER_ID)));
        return claims;
    }

    private static void set(Map<String, Object> claims, String name, String value) {
        if (value == null) claims.remove(name);
        else claims.put(name, value);
    }

    /** Digits only, no sign or leading zero; {@link MediCoreClaimsValidator} checks that it fits in a long. */
    private static String accountId(Object value) {
        return value instanceof String id && id.matches("[1-9][0-9]{0,18}") ? id : null;
    }

    /** The user's MediCore role; null if there is none, or more than one (MediCore accounts have exactly one). */
    private static String role(Object realmAccess) {
        if (!(realmAccess instanceof Map<?, ?> access) || !(access.get("roles") instanceof Collection<?> names)) {
            return null;
        }
        List<Role> roles = List.of(Role.values()).stream().filter(role -> names.contains(role.name())).toList();
        return roles.size() == 1 ? roles.getFirst().name() : null;
    }

    private static String text(Object value) {
        return value instanceof String text && !text.isBlank() ? text : null;
    }
}
