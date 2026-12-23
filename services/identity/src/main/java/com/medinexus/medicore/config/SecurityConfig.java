package com.medinexus.medicore.config;

import java.io.IOException;
import java.nio.charset.StandardCharsets;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatusCode;
import org.springframework.http.MediaType;
import org.springframework.security.authentication.ProviderManager;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationProvider;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.security.config.annotation.web.configurers.AbstractHttpConfigurer;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.web.SecurityFilterChain;

import com.medinexus.medicore.common.exception.ApiError;
import com.medinexus.medicore.security.jwt.JwtPrincipalConverter;
import com.medinexus.medicore.security.jwt.JwtSecurityConfig;

import jakarta.servlet.DispatcherType;
import jakarta.servlet.http.HttpServletResponse;

/**
 * Identity's security (NIT-330): the monolith's rules for the routes Identity owns (docs/architecture.md §8:
 * /api/auth, /api/journal-access, /api/journal-access-requests, /api/health), plus /internal/** for service tokens.
 * Every other path is denied.
 *
 * <p>Stateless: no HTTP session and no cookie. Every request carries its token as {@code Authorization: Bearer}, which
 * Spring Security's OAuth2 resource server verifies: users' from Keycloak, services' own for {@code /internal/**}. CSRF
 * tokens are not needed, because a browser never adds that header by itself. Users sign in and out at Keycloak, so there
 * is no login here (NIT-1021).
 */
@Configuration
@EnableWebSecurity
@Import(JwtSecurityConfig.class)
public class SecurityConfig {

    /** Every role a person can have; service tokens ({@code ROLE_SERVICE}) are excluded. */
    private static final String[] USER_ROLES = {"PATIENT", "DOCTOR", "STAFF"};

    @Bean
    public SecurityFilterChain securityFilterChain(HttpSecurity http, JwtDecoder jwtDecoder,
            JwtPrincipalConverter principalConverter) throws Exception {
        JwtAuthenticationProvider jwtProvider = new JwtAuthenticationProvider(jwtDecoder);
        jwtProvider.setJwtAuthenticationConverter(principalConverter);
        ProviderManager jwtAuthentication = new ProviderManager(jwtProvider);
        // Keep the verified token as the credentials: ProfileController reads the login time (auth_time) from it.
        jwtAuthentication.setEraseCredentialsAfterAuthentication(false);
        return http
                .cors(Customizer.withDefaults())
                .csrf(AbstractHttpConfigurer::disable)
                .sessionManagement(session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .requestCache(AbstractHttpConfigurer::disable)
                .formLogin(AbstractHttpConfigurer::disable)
                .httpBasic(AbstractHttpConfigurer::disable)
                .oauth2ResourceServer(resourceServer -> resourceServer
                        .jwt(jwt -> jwt.authenticationManager(jwtAuthentication))
                        .authenticationEntryPoint((request, response, exception) -> writeError(response, 401))
                        .accessDeniedHandler((request, response, exception) -> writeError(response, 403)))
                .authorizeHttpRequests(authorize -> authorize
                        .dispatcherTypeMatchers(DispatcherType.ERROR).permitAll()
                        .requestMatchers(HttpMethod.POST, "/api/auth/register").permitAll()
                        .requestMatchers(HttpMethod.GET, "/api/health",
                                "/v3/api-docs/**", "/v3/api-docs.yaml", "/swagger-ui/**", "/swagger-ui.html").permitAll()
                        // Kubernetes probes call /actuator/health/liveness and /readiness without a token (NIT-361).
                        .requestMatchers(HttpMethod.GET, "/actuator/health", "/actuator/health/**").permitAll()
                        // Service-to-service endpoints (EPIC-02); never reachable with a user token.
                        .requestMatchers("/internal/**").hasRole("SERVICE")
                        .requestMatchers(HttpMethod.GET, "/api/auth/me").hasAnyRole(USER_ROLES)
                        // The signed-in user's own account: read, change e-mail/phone. The password is changed in Keycloak.
                        .requestMatchers(HttpMethod.GET, "/api/auth/profile").hasAnyRole(USER_ROLES)
                        .requestMatchers(HttpMethod.PATCH, "/api/auth/profile").hasAnyRole(USER_ROLES)
                        // Journal access: PATIENT status and own request; DOCTOR review (list, count, details,
                        // decisions).
                        .requestMatchers(HttpMethod.GET, "/api/journal-access/me").hasRole("PATIENT")
                        .requestMatchers(HttpMethod.POST, "/api/journal-access/me/request").hasRole("PATIENT")
                        .requestMatchers(HttpMethod.GET, "/api/journal-access-requests", "/api/journal-access-requests/**")
                                .hasRole("DOCTOR")
                        .requestMatchers(HttpMethod.POST, "/api/journal-access-requests/*/approve",
                                "/api/journal-access-requests/*/reject", "/api/journal-access-requests/*/reopen")
                                .hasRole("DOCTOR")
                        .anyRequest().denyAll())
                .exceptionHandling(errors -> errors
                        .authenticationEntryPoint((request, response, exception) -> writeError(response, 401))
                        .accessDeniedHandler((request, response, exception) -> writeError(response, 403)))
                .build();
    }

    /**
     * Writes the common {@link ApiError} body for a 401 or 403 decided by the security filters, which run before
     * Spring MVC and its {@code @ExceptionHandler}s (NIT-328).
     */
    static void writeError(HttpServletResponse response, int status) throws IOException {
        response.setStatus(status);
        response.setContentType(MediaType.APPLICATION_JSON_VALUE);
        response.setCharacterEncoding(StandardCharsets.UTF_8.name());
        response.getWriter().write(ApiError.of(HttpStatusCode.valueOf(status)).toJson());
    }
}
