package com.medinexus.medicore.keycloak;

/** Another Keycloak user already has the e-mail address. The message never contains it. */
public class KeycloakUserExistsException extends RuntimeException {

    public KeycloakUserExistsException() {
        super("A Keycloak user with this e-mail address already exists");
    }
}
