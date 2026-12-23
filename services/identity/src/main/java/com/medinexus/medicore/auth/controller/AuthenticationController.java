package com.medinexus.medicore.auth.controller;

import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.medinexus.medicore.auth.dto.UserDto;
import com.medinexus.medicore.auth.service.ProfileService;

/** Who is signed in. Signing in and out happens at Keycloak (NIT-1021). */
@RestController
@RequestMapping("/api/auth")
public class AuthenticationController {

    private final ProfileService profileService;

    public AuthenticationController(ProfileService profileService) {
        this.profileService = profileService;
    }

    /**
     * The signed-in account, read fresh from the database: the token can be a few minutes old. An account deleted since
     * the token was issued gives 401.
     */
    @GetMapping("/me")
    public ResponseEntity<UserDto> me(@AuthenticationPrincipal UserDto user) {
        return profileService.signedIn(user).map(ResponseEntity::ok)
                .orElseGet(() -> ResponseEntity.status(401).build());
    }
}
