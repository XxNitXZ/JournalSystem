package com.medinexus.medicore.auth.service;

import java.time.Duration;
import java.time.Instant;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import com.medinexus.medicore.auth.dto.AccountProfileDto;
import com.medinexus.medicore.auth.dto.ProfileUpdateRequest;
import com.medinexus.medicore.auth.dto.UserDto;
import com.medinexus.medicore.auth.entity.User;
import com.medinexus.medicore.auth.repository.UserRepository;
import com.medinexus.medicore.keycloak.KeycloakUserExistsException;
import com.medinexus.medicore.keycloak.KeycloakUsers;

/**
 * The signed-in user's own account. The account is always the one in the security context (by its stable ID), never
 * one named in a request. First name, last name and personnummer are read-only after registration; the holder can
 * change the login e-mail (shortly after signing in) and the optional phone number. The password belongs to Keycloak.
 * Nothing here writes to FHIR. Logs contain the account ID only, never e-mail, phone numbers or passwords.
 */
@Service
public class ProfileService {

    private static final Logger log = LoggerFactory.getLogger(ProfileService.class);

    /** How recently the user must have signed in to change the e-mail address. */
    static final Duration RECENT_LOGIN = Duration.ofMinutes(5);

    private final UserRepository repository;
    private final KeycloakUsers keycloakUsers;

    public ProfileService(UserRepository repository, KeycloakUsers keycloakUsers) {
        this.repository = repository;
        this.keycloakUsers = keycloakUsers;
    }

    /** The result of a contact change: the account and the principal to keep in the session. */
    public record ContactChange(AccountProfileDto profile, UserDto principal) {
    }

    /** @throws AccessDeniedException without a principal or if the account no longer exists */
    @Transactional(readOnly = true)
    public AccountProfileDto profile(UserDto principal) {
        return toProfile(account(principal));
    }

    /**
     * Changes the e-mail and/or phone number of the signed-in account. Everything is validated before anything is
     * written, both changes are made in one transaction, and a new e-mail requires a recent login and must not belong
     * to another account. An unchanged e-mail needs no recent login. The new e-mail is also set in Keycloak.
     *
     * @param signedInAt when the user last entered their password, or null if unknown
     * @throws AccountChangeException with a code (see {@link AccountChangeException})
     * @throws AccessDeniedException  without a principal or if the account no longer exists
     */
    @Transactional
    public ContactChange updateContact(UserDto principal, ProfileUpdateRequest update, Instant signedInAt) {
        User account = account(principal);
        if (update == null || !update.emailPresent() && !update.phoneNumberPresent()) {
            throw new AccountChangeException("NOTHING_TO_CHANGE");
        }
        String oldEmail = account.getEmail();
        String email = oldEmail;
        boolean emailChanges = false;
        if (update.emailPresent()) {
            try {
                email = AccountCredentials.email(update.email());
            } catch (IllegalArgumentException invalid) {
                throw new AccountChangeException("EMAIL_INVALID");
            }
            emailChanges = !email.equals(oldEmail);
        }
        String phoneNumber = account.getPhoneNumber();
        if (update.phoneNumberPresent()) {
            try {
                phoneNumber = PhoneNumbers.normalize(update.phoneNumber());
            } catch (IllegalArgumentException invalid) {
                throw new AccountChangeException("PHONE_INVALID");
            }
        }
        if (emailChanges) {
            requireRecentLogin(account, signedInAt);
            if (repository.existsByEmail(email)) throw new AccountChangeException("EMAIL_TAKEN");
            try {
                if (repository.updateEmail(account.getId(), email) != 1) throw new AccessDeniedException("Access denied");
            } catch (DataIntegrityViolationException concurrentDuplicate) {
                throw new AccountChangeException("EMAIL_TAKEN");
            }
            log.info("Account e-mail changed: accountId={}", account.getId());
        }
        if (update.phoneNumberPresent()) {
            if (repository.updatePhoneNumber(account.getId(), phoneNumber) != 1) {
                throw new AccessDeniedException("Access denied");
            }
            log.info("Account phone number {}: accountId={}", phoneNumber == null ? "removed" : "changed",
                    account.getId());
        }
        // Last, so that nothing in MediCore can fail after Keycloak has changed.
        if (emailChanges) changeKeycloakEmail(account.getId(), oldEmail, email);
        AccountProfileDto profile = new AccountProfileDto(account.getGivenName(), account.getFamilyName(),
                account.getPersonnummer(), email, phoneNumber, account.getRole());
        UserDto newPrincipal = new UserDto(account.getId(), email, account.getRole(), account.getGivenName(),
                account.getFamilyName());
        return new ContactChange(profile, newPrincipal);
    }

    /** Changes the address in Keycloak, and changes it back if this transaction is rolled back afterwards. */
    private void changeKeycloakEmail(Long accountId, String oldEmail, String newEmail) {
        if (TransactionSynchronizationManager.isSynchronizationActive()) {
            TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                @Override
                public void afterCompletion(int status) {
                    if (status == STATUS_UNKNOWN) {
                        // The database connection broke during the commit: either address may be the stored one.
                        log.error("Keycloak may have another e-mail than MediCore: accountId={}, cause=unknown commit "
                                + "result", accountId);
                    }
                    if (status != STATUS_ROLLED_BACK) return;
                    try {
                        keycloakUsers.changeEmail(accountId, oldEmail);
                    } catch (RuntimeException failure) {
                        log.error("Keycloak may have another e-mail than MediCore: accountId={}, cause={}", accountId,
                                failure.getClass().getSimpleName());
                    }
                }
            });
        }
        try {
            keycloakUsers.changeEmail(accountId, newEmail);
        } catch (KeycloakUserExistsException exists) {
            throw new AccountChangeException("EMAIL_TAKEN");
        } catch (IllegalArgumentException rejected) {
            throw new AccountChangeException("EMAIL_INVALID");
        }
    }

    /**
     * A new e-mail is a new login name, so a forgotten open browser must not be enough to change it. The login time
     * comes from Keycloak's token; the old login's cookie has none, so it can't change the e-mail.
     */
    private static void requireRecentLogin(User account, Instant signedInAt) {
        if (signedInAt == null || signedInAt.isBefore(Instant.now().minus(RECENT_LOGIN))) {
            log.info("E-mail change needs a new login: accountId={}", account.getId());
            throw new AccountChangeException("RECENT_LOGIN_REQUIRED");
        }
    }

    private User account(UserDto principal) {
        if (principal == null || principal.id() == null || principal.id() <= 0) {
            throw new AccessDeniedException("Access denied");
        }
        return repository.findById(principal.id()).orElseThrow(() -> new AccessDeniedException("Access denied"));
    }

    private static AccountProfileDto toProfile(User account) {
        return new AccountProfileDto(account.getGivenName(), account.getFamilyName(), account.getPersonnummer(),
                account.getEmail(), account.getPhoneNumber(), account.getRole());
    }
}
