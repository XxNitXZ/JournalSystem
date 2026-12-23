package com.medinexus.medicore.auth.service;

import java.sql.SQLException;
import java.time.LocalDate;
import java.time.ZoneId;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import com.medinexus.medicore.auth.dto.UserDto;
import com.medinexus.medicore.auth.entity.Role;
import com.medinexus.medicore.auth.entity.User;
import com.medinexus.medicore.auth.repository.UserRepository;
import com.medinexus.medicore.keycloak.KeycloakUserExistsException;
import com.medinexus.medicore.keycloak.KeycloakUsers;
import com.medinexus.medicore.patient.validation.Personnummer;

@Service
public class RegistrationService {

    private static final Logger log = LoggerFactory.getLogger(RegistrationService.class);
    private static final ZoneId SWEDEN = ZoneId.of("Europe/Stockholm");

    private final UserRepository userRepository;
    private final PasswordEncoder passwordEncoder;
    private final KeycloakUsers keycloakUsers;

    public RegistrationService(UserRepository userRepository, PasswordEncoder passwordEncoder,
            KeycloakUsers keycloakUsers) {
        this.userRepository = userRepository;
        this.passwordEncoder = passwordEncoder;
        this.keycloakUsers = keycloakUsers;
    }

    /**
     * Creates an account and its Keycloak user (NIT-1002): both or neither. The account is written first, inside this
     * transaction, because Keycloak needs its id. If Keycloak then fails, the transaction rolls back; if the transaction
     * itself rolls back, the Keycloak user is removed again.
     *
     * <p>The account has an explicit role, the holder's first and last name and personnummer. Callers are
     * responsible for authorization. Names are stripped of surrounding whitespace and must be nonblank, at most
     * 100 characters and free of control characters. The personnummer must be valid (12 digits, a real date, not in the
     * future), is stored normalized to 12 digits and must not belong to another account. Error messages never
     * contain the submitted values.
     *
     * @throws PersonnummerAlreadyRegisteredException if another account has the personnummer
     * @throws DuplicateKeyException                  if the e-mail address is already registered
     */
    @Transactional
    public UserDto register(String email, String password, Role role, String givenName, String familyName,
            String personnummer) {
        return register(email, password, role, givenName, familyName, personnummer, null);
    }

    /**
     * As {@link #register(String, String, Role, String, String, String)}, with an optional phone number (null or
     * blank for none), validated and normalized by {@link PhoneNumbers}.
     */
    @Transactional
    public UserDto register(String email, String password, Role role, String givenName, String familyName,
            String personnummer, String phoneNumber) {
        String normalizedEmail = AccountCredentials.email(email);
        // BCrypt supports at most 72 UTF-8 bytes. Do not trim or truncate passwords.
        if (!AccountCredentials.isAcceptablePassword(password)) {
            throw new IllegalArgumentException("Password must be nonblank and at most 72 UTF-8 bytes");
        }
        if (role == null) {
            throw new IllegalArgumentException("A role is required");
        }
        String validGivenName = AccountNames.givenName(givenName);
        String validFamilyName = AccountNames.familyName(familyName);
        String validPersonnummer = Personnummer.normalize(personnummer, LocalDate.now(SWEDEN));
        if (validPersonnummer == null) {
            throw new IllegalArgumentException("A valid Swedish personnummer is required");
        }
        String validPhoneNumber = PhoneNumbers.normalize(phoneNumber);
        if (userRepository.existsByEmail(normalizedEmail)) {
            throw new DuplicateKeyException("Email is already registered");
        }
        if (userRepository.existsByPersonnummer(validPersonnummer)) {
            throw new PersonnummerAlreadyRegisteredException();
        }

        User user = new User();
        user.setEmail(normalizedEmail);
        user.setPasswordHash(passwordEncoder.encode(password));
        user.setRole(role);
        user.setGivenName(validGivenName);
        user.setFamilyName(validFamilyName);
        user.setPersonnummer(validPersonnummer);
        user.setPhoneNumber(validPhoneNumber);
        // Flush here so the database unique constraints also reject concurrent duplicates.
        User saved;
        try {
            saved = userRepository.saveAndFlush(user);
        } catch (DataIntegrityViolationException exception) {
            for (Throwable cause = exception; cause != null; cause = cause.getCause()) {
                if (cause instanceof DuplicateKeyException
                        || cause instanceof SQLException sqlException
                        && "23505".equals(sqlException.getSQLState())) {
                    // Only the constraint name is inspected; the message may contain the duplicate value.
                    if (String.valueOf(cause.getMessage()).contains("uq_users_personnummer")) {
                        throw new PersonnummerAlreadyRegisteredException(exception);
                    }
                    throw new DuplicateKeyException("Email is already registered", exception);
                }
            }
            throw exception;
        }
        removeKeycloakUserOnRollback(saved.getId());
        try {
            keycloakUsers.create(saved.getId(), saved.getEmail(), password, saved.getRole(), saved.getGivenName(),
                    saved.getFamilyName(), userRepository::existsById);
        } catch (KeycloakUserExistsException exists) {
            throw new DuplicateKeyException("Email is already registered", exists);
        }
        return new UserDto(saved.getId(), saved.getEmail(), saved.getRole(), saved.getGivenName(),
                saved.getFamilyName());
    }

    /**
     * Registered before Keycloak is called, so it also covers a user that Keycloak created although its answer never
     * arrived. If the removal fails too, the next registration with the same address replaces the user.
     */
    private void removeKeycloakUserOnRollback(Long accountId) {
        if (!TransactionSynchronizationManager.isSynchronizationActive()) return;
        TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
            @Override
            public void afterCompletion(int status) {
                if (status == STATUS_UNKNOWN) {
                    // The database connection broke during the commit, so the account may exist: don't remove its login.
                    log.error("Registration has an unknown result, check that account and Keycloak user both exist: "
                            + "accountId={}", accountId);
                }
                if (status != STATUS_ROLLED_BACK) return;
                try {
                    keycloakUsers.deleteForAccount(accountId);
                } catch (RuntimeException failure) {
                    log.warn("Keycloak user of a failed registration not removed: accountId={}, cause={}", accountId,
                            failure.getClass().getSimpleName());
                }
            }
        });
    }
}
