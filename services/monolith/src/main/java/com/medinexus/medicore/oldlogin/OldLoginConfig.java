package com.medinexus.medicore.oldlogin;

import java.time.Clock;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Primary;
import org.springframework.security.oauth2.jwt.JwtDecoder;

/** The beans of the monolith's own login ({@link OldLoginTokens}). */
@Configuration(proxyBeanMethods = false)
public class OldLoginConfig {

    @Bean
    public OldLoginTokens oldLoginTokens(@Value("${medinexus.jwt.secret}") String secret,
            @Value("${medinexus.jwt.secure-cookie:false}") boolean secureCookie) {
        return new OldLoginTokens(secret, secureCookie, Clock.systemUTC());
    }

    /** Instead of the shared decoder, which takes user tokens from Keycloak only. */
    @Bean
    @Primary
    public JwtDecoder oldLoginDecoder(OldLoginTokens tokens) {
        return tokens.decoder();
    }

    @Bean
    public CookieBearerTokenResolver cookieBearerTokenResolver(OldLoginTokens tokens) {
        return new CookieBearerTokenResolver(OldLoginTokens.COOKIE, tokens.decoder());
    }
}
