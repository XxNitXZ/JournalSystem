package com.medinexus.medicore.auth.controller;

import java.time.Instant;
import java.util.Map;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.medinexus.medicore.common.exception.ApiError;
import com.medinexus.medicore.auth.dto.AccountProfileDto;
import com.medinexus.medicore.auth.dto.ProfileUpdateRequest;
import com.medinexus.medicore.auth.dto.UserDto;
import com.medinexus.medicore.auth.service.AccountChangeException;
import com.medinexus.medicore.auth.service.AccountTokenService;
import com.medinexus.medicore.auth.service.ProfileService;

import jakarta.servlet.http.HttpServletResponse;

/**
 * The signed-in user's own account; requires a signed-in user ({@code SecurityConfig}).
 * <ul>
 *   <li>{@code GET /api/auth/profile}: names, personnummer, e-mail, phone number and role (names and personnummer
 *       are read-only);</li>
 *   <li>{@code PATCH /api/auth/profile}: {@code email} (only within five minutes after signing in, else 403
 *       {@code RECENT_LOGIN_REQUIRED}) and/or {@code phoneNumber}; any other property is 400
 *       {@code FIELD_NOT_EDITABLE}.</li>
 * </ul>
 * The password is not here: MediPortal opens Keycloak's own page for it (NIT-1002). Errors: 400/403/409 with a
 * {@code code}, never echoing input.
 */
@RestController
@RequestMapping("/api/auth")
public class ProfileController {

    private final ProfileService profileService;
    private final AccountTokenService accountTokens;

    public ProfileController(ProfileService profileService, AccountTokenService accountTokens) {
        this.profileService = profileService;
        this.accountTokens = accountTokens;
    }

    @GetMapping("/profile")
    public AccountProfileDto profile(@AuthenticationPrincipal UserDto principal) {
        return profileService.profile(principal);
    }

    @PatchMapping("/profile")
    public AccountProfileDto updateProfile(@AuthenticationPrincipal UserDto principal,
            Authentication authentication, @RequestBody Map<String, Object> body, HttpServletResponse response) {
        ProfileService.ContactChange change = profileService.updateContact(principal, ProfileUpdateRequest.from(body),
                signedInAt(authentication));
        // The e-mail may have changed, and it is a token claim: issue a new token with the stored values.
        accountTokens.renew(change.principal().id(), response);
        return change.profile();
    }

    /**
     * When the user last entered their password, from the token's {@code auth_time}. Renewing a token doesn't change it.
     * Null for the old login's cookie. Needs the token as the credentials; SecurityConfig keeps it there.
     */
    private static Instant signedInAt(Authentication authentication) {
        return authentication.getCredentials() instanceof Jwt token
                && token.getClaims().get("auth_time") instanceof Number seconds
                ? Instant.ofEpochSecond(seconds.longValue()) : null;
    }

    @ExceptionHandler(AccountChangeException.class)
    public ResponseEntity<ApiError> rejected(AccountChangeException rejected) {
        HttpStatus status = switch (rejected.code()) {
            case "RECENT_LOGIN_REQUIRED" -> HttpStatus.FORBIDDEN;
            case "EMAIL_TAKEN" -> HttpStatus.CONFLICT;
            default -> HttpStatus.BAD_REQUEST;
        };
        return ApiError.response(status, rejected.code());
    }

    /** Unreadable JSON; the body is empty so that no input is echoed. */
    @ExceptionHandler({IllegalArgumentException.class, HttpMessageNotReadableException.class})
    public ResponseEntity<ApiError> invalidProfile() {
        return ApiError.response(HttpStatus.BAD_REQUEST);
    }

    @ExceptionHandler(AccessDeniedException.class)
    public ResponseEntity<ApiError> denied() {
        return ApiError.response(HttpStatus.FORBIDDEN);
    }
}
