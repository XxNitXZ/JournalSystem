package com.medinexus.medicore.auth.dto;

import com.medinexus.medicore.auth.entity.Role;

/**
 * Public account registration; first name, last name and personnummer ({@code YYYYMMDDXXXX} or
 * {@code YYYYMMDD-XXXX}) are required. The phone number is optional. The role may be left out; only {@code PATIENT} is accepted.
 */
public record RegistrationRequest(String email, String password, Role role, String givenName, String familyName,
        String personnummer, String phoneNumber) {
}
