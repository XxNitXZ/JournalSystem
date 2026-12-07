package com.medinexus.medicore.search.security;

import org.eclipse.microprofile.config.inject.ConfigProperty;

import io.quarkus.runtime.StartupEvent;
import jakarta.enterprise.context.ApplicationScoped;
import jakarta.enterprise.event.Observes;

/**
 * Stops startup when JWT_SECRET is missing or shorter than 32 bytes, like common's JwtProperties. JwtVerification only
 * runs on the first request that needs a login, so without this check the service would start and then answer every
 * search with an error. The message never contains the secret.
 */
@ApplicationScoped
public class JwtSecretCheck {

    void onStart(@Observes StartupEvent event, @ConfigProperty(name = "medicore.jwt.secret") String secret) {
        JwtVerification.requireStrong(secret);
    }
}
