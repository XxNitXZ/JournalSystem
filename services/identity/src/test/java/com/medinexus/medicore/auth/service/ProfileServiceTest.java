package com.medinexus.medicore.auth.service;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.time.Instant;
import java.util.HashMap;
import java.util.Map;
import java.util.Optional;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import com.medinexus.medicore.auth.dto.AccountProfileDto;
import com.medinexus.medicore.auth.dto.ProfileUpdateRequest;
import com.medinexus.medicore.auth.dto.UserDto;
import com.medinexus.medicore.auth.entity.Role;
import com.medinexus.medicore.auth.entity.User;
import com.medinexus.medicore.auth.repository.UserRepository;
import com.medinexus.medicore.keycloak.KeycloakUserExistsException;
import com.medinexus.medicore.keycloak.KeycloakUsers;

/** The signed-in user's own account: read-only identity, e-mail and phone. Fictional data only. */
@ExtendWith(OutputCaptureExtension.class)
class ProfileServiceTest {

    private static final Instant JUST_NOW = Instant.now();

    private final UserRepository repository = mock(UserRepository.class);
    private final KeycloakUsers keycloak = mock(KeycloakUsers.class);
    private final ProfileService service = new ProfileService(repository, keycloak);
    private final UserDto principal = new UserDto(7L, "anna@example.test", Role.PATIENT, "Anna", "Testsson");
    private User account;

    @BeforeEach
    void storedAccount() {
        account = new User();
        ReflectionTestUtils.setField(account, "id", 7L);
        account.setEmail("anna@example.test");
        account.setRole(Role.PATIENT);
        account.setGivenName("Anna");
        account.setFamilyName("Testsson");
        account.setPersonnummer("200412201971");
        account.setPhoneNumber("+46701234567");
        when(repository.findById(7L)).thenReturn(Optional.of(account));
        when(repository.updateEmail(eq(7L), anyString())).thenReturn(1);
        when(repository.updatePhoneNumber(eq(7L), any())).thenReturn(1);
    }

    private static ProfileUpdateRequest update(Object... keyValues) {
        Map<String, Object> body = new HashMap<>();
        for (int i = 0; i < keyValues.length; i += 2) body.put((String) keyValues[i], keyValues[i + 1]);
        return ProfileUpdateRequest.from(body);
    }

    private static void assertCode(org.assertj.core.api.ThrowableAssert.ThrowingCallable call, String code) {
        assertThatThrownBy(call).isInstanceOfSatisfying(AccountChangeException.class,
                failure -> assertThat(failure.code()).isEqualTo(code));
    }

    private void assertNothingWritten() {
        verify(repository, never()).updateEmail(anyLong(), anyString());
        verify(repository, never()).updatePhoneNumber(anyLong(), any());
        verify(repository, never()).save(any());
        verify(repository, never()).saveAndFlush(any());
    }

    @Test
    void theSignedInAccountIsReadFreshAndEmptyOnceDeleted() {
        assertThat(service.signedIn(principal)).hasValueSatisfying(
                stored -> assertThat(stored.id()).isEqualTo(principal.id()));
        assertThat(service.signedIn(new UserDto(99L, "deleted@example.test", Role.PATIENT))).isEmpty();
    }

    @Test
    void theProfileShowsTheOwnAccountIncludingTheReadOnlyIdentity() {
        assertThat(service.profile(principal)).isEqualTo(new AccountProfileDto("Anna", "Testsson", "200412201971",
                "anna@example.test", "+46701234567", Role.PATIENT));
    }

    @Test
    void thePhoneNumberCanBeAddedChangedAndRemovedWithoutARecentLogin() {
        var changed = service.updateContact(principal, update("phoneNumber", " 070-123 45 67 "), null);
        verify(repository).updatePhoneNumber(7L, "0701234567");
        assertThat(changed.phoneNumber()).isEqualTo("0701234567");

        assertThat(service.updateContact(principal, update("phoneNumber", "+44 (20) 7946 0958"), null).phoneNumber())
                .isEqualTo("+442079460958");
        assertThat(service.updateContact(principal, update("phoneNumber", null), null).phoneNumber()).isNull();
        assertThat(service.updateContact(principal, update("phoneNumber", "  "), null).phoneNumber()).isNull();
        verify(repository, org.mockito.Mockito.times(2)).updatePhoneNumber(7L, null);
        verify(repository, never()).updateEmail(anyLong(), anyString());
    }

    @Test
    void theEmailChangesInMediCoreAndThenInKeycloak(CapturedOutput output) {
        var changed = service.updateContact(principal, update("email", "Anna.New@Example.TEST"), JUST_NOW);
        var order = org.mockito.Mockito.inOrder(repository, keycloak);
        order.verify(repository).updateEmail(7L, "anna.new@example.test");
        order.verify(keycloak).changeEmail(7L, "anna.new@example.test");
        assertThat(changed.email()).isEqualTo("anna.new@example.test");
        // Same account ID, role and names; only the e-mail differs.
        assertThat(output.getAll()).contains("Account e-mail changed: accountId=7").doesNotContain("anna.new@example.test");
    }

    @Test
    void anOldOrUnknownLoginCannotChangeTheEmail() {
        for (Instant signedInAt : new Instant[] {null, Instant.now().minusSeconds(301), Instant.EPOCH}) {
            assertCode(() -> service.updateContact(principal, update("email", "new@example.test", "phoneNumber",
                    "0701234567"), signedInAt), "RECENT_LOGIN_REQUIRED");
        }
        assertNothingWritten();
        service.updateContact(principal, update("email", "new@example.test"), Instant.now().minusSeconds(280));
        verify(repository).updateEmail(7L, "new@example.test");
    }

    @Test
    void anAddressThatKeycloakRefusesIsReportedLikeOurOwnChecks() {
        doThrow(new KeycloakUserExistsException()).when(keycloak).changeEmail(7L, "taken@example.test");
        assertCode(() -> service.updateContact(principal, update("email", "taken@example.test"), JUST_NOW), "EMAIL_TAKEN");
        doThrow(new IllegalArgumentException()).when(keycloak).changeEmail(7L, "odd@example.test");
        assertCode(() -> service.updateContact(principal, update("email", "odd@example.test"), JUST_NOW), "EMAIL_INVALID");
    }

    @Test
    void aRollbackRestoresTheAddressInKeycloak() {
        for (int status : new int[] {TransactionSynchronization.STATUS_COMMITTED, TransactionSynchronization.STATUS_UNKNOWN,
                TransactionSynchronization.STATUS_ROLLED_BACK}) {
            TransactionSynchronizationManager.initSynchronization();
            service.updateContact(principal, update("email", "new@example.test"), JUST_NOW);
            var synchronizations = TransactionSynchronizationManager.getSynchronizations();
            TransactionSynchronizationManager.clearSynchronization();
            verify(keycloak, never()).changeEmail(7L, "anna@example.test");
            synchronizations.forEach(synchronization -> synchronization.afterCompletion(status));
        }
        verify(keycloak).changeEmail(7L, "anna@example.test");
    }

    @Test
    void anEmailOfAnotherAccountIsRejectedAlsoWhenRegisteredConcurrently() {
        when(repository.existsByEmail("taken@example.test")).thenReturn(true);
        assertCode(() -> service.updateContact(principal, update("email", "taken@example.test"), JUST_NOW), "EMAIL_TAKEN");
        verify(repository, never()).updateEmail(anyLong(), anyString());

        when(repository.updateEmail(7L, "race@example.test")).thenThrow(new DataIntegrityViolationException("uq"));
        assertCode(() -> service.updateContact(principal, update("email", "race@example.test"), JUST_NOW), "EMAIL_TAKEN");
    }

    @Test
    void anUnchangedEmailNeedsNoRecentLogin() {
        service.updateContact(principal, update("email", "ANNA@example.test", "phoneNumber", "0701234567"), null);
        verify(repository, never()).updateEmail(anyLong(), anyString());
        verify(repository).updatePhoneNumber(7L, "0701234567");
    }

    @Test
    void invalidValuesAreRejectedBeforeAnythingIsWritten() {
        for (String email : new String[] {"", "not-an-email", "a@b", "x".repeat(250) + "@example.test"}) {
            assertCode(() -> service.updateContact(principal, update("email", email), JUST_NOW),
                    "EMAIL_INVALID");
        }
        assertCode(() -> service.updateContact(principal, update("email", null), JUST_NOW),
                "EMAIL_INVALID");
        for (String phone : new String[] {"12345", "0701234567890123456", "070 ABC", "+46+70", "070/1234567",
                "1".repeat(40), "++46701234567"}) {
            // A valid new e-mail in the same request is not written either.
            assertCode(() -> service.updateContact(principal, update("email", "new@example.test",
                    "phoneNumber", phone), JUST_NOW), "PHONE_INVALID");
        }
        assertCode(() -> service.updateContact(principal, update(), null), "NOTHING_TO_CHANGE");
        assertNothingWritten();
    }

    @ParameterizedTest
    @ValueSource(strings = {"givenName", "familyName", "personnummer", "role", "id", "userId", "fhirPatientId",
            "fhirPractitionerId", "password", "currentPassword", "passwordHash", "unknown"})
    void identityAndOtherFieldsCannotBeChanged(String field) {
        Map<String, Object> body = new HashMap<>();
        body.put("phoneNumber", "0701234567");
        body.put(field, "Changed");
        assertCode(() -> ProfileUpdateRequest.from(body), "FIELD_NOT_EDITABLE");
    }

    @Test
    void nonTextValuesAreRejected() {
        assertCode(() -> update("phoneNumber", 701234567), "INVALID_REQUEST");
        assertCode(() -> update("email", Map.of("a", "b")), "INVALID_REQUEST");
        assertCode(() -> ProfileUpdateRequest.from(null), "INVALID_REQUEST");
    }

    @Test
    void onlyTheSignedInAccountCanBeChanged() {
        when(repository.findById(99L)).thenReturn(Optional.empty());
        for (UserDto other : new UserDto[] {null, new UserDto(null, "x@example.test", Role.STAFF),
                new UserDto(0L, "x@example.test", Role.STAFF), new UserDto(99L, "x@example.test", Role.STAFF)}) {
            assertThatThrownBy(() -> service.profile(other)).isInstanceOf(AccessDeniedException.class);
            assertThatThrownBy(() -> service.updateContact(other, update("phoneNumber", "0701234567"), null))
                    .isInstanceOf(AccessDeniedException.class);
        }
        assertNothingWritten();
    }
}
