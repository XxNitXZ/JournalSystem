package com.medinexus.medicore.auth.controller;

import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.medinexus.medicore.common.exception.ApiError;
import com.medinexus.medicore.auth.dto.RegistrationRequest;
import com.medinexus.medicore.auth.dto.UserDto;
import com.medinexus.medicore.auth.entity.Role;
import com.medinexus.medicore.auth.service.PersonnummerAlreadyRegisteredException;
import com.medinexus.medicore.auth.service.RegistrationService;

/**
 * Public account registration. It creates the account and its Keycloak user, and always gives the role
 * <strong>PATIENT</strong> (NIT-1002): nobody checks who fills in the form, so it must not hand out access to other
 * people's records. A request for another role is rejected, not quietly turned into a patient account.
 *
 * <p>Nobody is signed in by registering. The new user signs in through Keycloak.
 */
@RestController
@RequestMapping("/api/auth")
public class RegistrationController {

    private final RegistrationService registrationService;

    public RegistrationController(RegistrationService registrationService) {
        this.registrationService = registrationService;
    }

    @PostMapping("/register")
    public ResponseEntity<UserDto> register(@RequestBody RegistrationRequest request) {
        if (request.role() != null && request.role() != Role.PATIENT) {
            throw new IllegalArgumentException("Only patients can register themselves");
        }
        UserDto user = registrationService.register(request.email(), request.password(), Role.PATIENT,
                request.givenName(), request.familyName(), request.personnummer(), request.phoneNumber());
        return ResponseEntity.status(HttpStatus.CREATED).body(user);
    }

    @ExceptionHandler(IllegalArgumentException.class)
    public ResponseEntity<ApiError> invalidRegistration() {
        return ApiError.response(HttpStatus.BAD_REQUEST);
    }

    /** The personnummer belongs to another account; a code tells the client which field conflicts. */
    @ExceptionHandler(PersonnummerAlreadyRegisteredException.class)
    public ResponseEntity<ApiError> duplicatePersonnummer() {
        return ApiError.response(HttpStatus.CONFLICT, "PERSONNUMMER_TAKEN");
    }

    @ExceptionHandler(DuplicateKeyException.class)
    public ResponseEntity<ApiError> duplicateEmail() {
        return ApiError.response(HttpStatus.CONFLICT);
    }
}
