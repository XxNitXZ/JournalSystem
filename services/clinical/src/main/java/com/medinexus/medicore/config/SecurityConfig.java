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
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.security.config.annotation.web.configurers.AbstractHttpConfigurer;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationProvider;
import org.springframework.security.web.SecurityFilterChain;

import com.medinexus.medicore.common.exception.ApiError;
import com.medinexus.medicore.security.jwt.CookieBearerTokenResolver;
import com.medinexus.medicore.security.jwt.JwtPrincipalConverter;
import com.medinexus.medicore.security.jwt.JwtSecurityConfig;

import jakarta.servlet.DispatcherType;
import jakarta.servlet.http.HttpServletResponse;

/**
 * Clinical's security (NIT-332): stateless JWT cookie or Bearer token from {@code medicore-common}, exactly as in
 * Identity and Messaging (HS256, same claims, same principal).
 *
 * <ul>
 *   <li>The Lab 1 clinical routes with the same roles, copied unchanged from the monolith's {@code SecurityConfig}
 *       (docs/architecture.md §2, Clinical). Their controllers move here in NIT-333; until then an allowed request
 *       reaches no handler and gets 404.</li>
 *   <li>{@code /internal/**}: service tokens only ({@code ROLE_SERVICE}), for the internal API C1–C5 (§12): C1–C4
 *       for Identity, C5 for the Images service (NIT-341). A user token gets 403. The Ingress never routes these
 *       paths (§8).</li>
 *   <li>The health check (Kubernetes probes) and the OpenAPI docs are public.</li>
 *   <li>Everything else is denied, for every role.</li>
 * </ul>
 * Rules order: the PATIENT's own {@code /api/patients/me...} rules must come before the DOCTOR/STAFF rules for
 * {@code /api/patients/*}, because the first matching rule wins.
 */
@Configuration
@EnableWebSecurity
@Import(JwtSecurityConfig.class)
public class SecurityConfig {

    @Bean
    public SecurityFilterChain securityFilterChain(HttpSecurity http, CookieBearerTokenResolver tokenResolver,
            JwtDecoder jwtDecoder, JwtPrincipalConverter principalConverter) throws Exception {
        // Tokens are checked by a manager that knows only JWTs (see the monolith's SecurityConfig, NIT-327).
        JwtAuthenticationProvider jwtProvider = new JwtAuthenticationProvider(jwtDecoder);
        jwtProvider.setJwtAuthenticationConverter(principalConverter);
        ProviderManager jwtAuthentication = new ProviderManager(jwtProvider);
        // Keep the verified Jwt as the credentials (NIT-334): SignedInAccounts reads the role and FHIR links from it
        // (D1). By default the manager erases credentials, which left every clinical user request with 403. The Jwt
        // is the client's own, already verified token, and Spring's JwtAuthenticationToken keeps it the same way.
        jwtAuthentication.setEraseCredentialsAfterAuthentication(false);
        return http
                .csrf(AbstractHttpConfigurer::disable)
                .sessionManagement(session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .requestCache(AbstractHttpConfigurer::disable)
                .formLogin(AbstractHttpConfigurer::disable)
                .httpBasic(AbstractHttpConfigurer::disable)
                .oauth2ResourceServer(resourceServer -> resourceServer
                        .bearerTokenResolver(tokenResolver)
                        .jwt(jwt -> jwt.authenticationManager(jwtAuthentication))
                        .authenticationEntryPoint((request, response, exception) -> writeError(response, 401))
                        .accessDeniedHandler((request, response, exception) -> writeError(response, 403)))
                .authorizeHttpRequests(authorize -> authorize
                        // Error dispatches carry the original request's decision; don't block the error body.
                        .dispatcherTypeMatchers(DispatcherType.ERROR).permitAll()
                        // Kubernetes probes (/actuator/health/liveness, /readiness) and developer docs.
                        .requestMatchers(HttpMethod.GET, "/actuator/health", "/actuator/health/**").permitAll()
                        .requestMatchers(HttpMethod.GET, "/v3/api-docs/**", "/v3/api-docs.yaml", "/swagger-ui/**",
                                "/swagger-ui.html").permitAll()
                        // Service-to-service endpoints C1–C5 (docs/architecture.md §12); never with a user token.
                        .requestMatchers("/internal/**").hasRole("SERVICE")
                        // Register a new FHIR Patient.
                        .requestMatchers(HttpMethod.POST, "/api/patients").hasAnyRole("DOCTOR", "STAFF")
                        // Search among MediCore's own Patients; the query is in the body, never in the URL.
                        .requestMatchers(HttpMethod.POST, "/api/patients/search").hasAnyRole("DOCTOR", "STAFF")
                        // Import of existing FHIR Patients: discovery search on the FHIR server and registry entry.
                        .requestMatchers(HttpMethod.POST, "/api/patients/import", "/api/patients/import/search")
                                .hasAnyRole("DOCTOR", "STAFF")
                        // The PATIENT's own record and records; before the DOCTOR/STAFF rules for /api/patients/*.
                        .requestMatchers(HttpMethod.GET, "/api/patients/me").hasRole("PATIENT")
                        .requestMatchers(HttpMethod.GET, "/api/patients/me/observations").hasRole("PATIENT")
                        .requestMatchers(HttpMethod.GET, "/api/patients/*/observations").hasAnyRole("DOCTOR", "STAFF")
                        .requestMatchers(HttpMethod.POST, "/api/patients/*/observations").hasAnyRole("DOCTOR", "STAFF")
                        .requestMatchers(HttpMethod.GET, "/api/patients/me/encounters").hasRole("PATIENT")
                        .requestMatchers(HttpMethod.GET, "/api/patients/*/encounters").hasAnyRole("DOCTOR", "STAFF")
                        .requestMatchers(HttpMethod.POST, "/api/patients/*/encounters").hasAnyRole("DOCTOR", "STAFF")
                        .requestMatchers(HttpMethod.GET, "/api/patients/me/notes").hasRole("PATIENT")
                        .requestMatchers(HttpMethod.GET, "/api/patients/*/notes").hasAnyRole("DOCTOR", "STAFF")
                        .requestMatchers(HttpMethod.POST, "/api/patients/*/notes").hasAnyRole("DOCTOR", "STAFF")
                        .requestMatchers(HttpMethod.GET, "/api/patients/me/conditions").hasRole("PATIENT")
                        .requestMatchers(HttpMethod.GET, "/api/patients/*/conditions").hasAnyRole("DOCTOR", "STAFF")
                        .requestMatchers(HttpMethod.POST, "/api/patients/*/conditions").hasAnyRole("DOCTOR", "STAFF")
                        .requestMatchers(HttpMethod.GET, "/api/organizations").hasAnyRole("DOCTOR", "STAFF")
                        .requestMatchers(HttpMethod.GET, "/api/practitioners").hasAnyRole("DOCTOR", "STAFF")
                        // One Patient by ID only; there is no patient list (GET /api/patients stays denied).
                        .requestMatchers(HttpMethod.GET, "/api/patients/*").hasAnyRole("DOCTOR", "STAFF")
                        // Gender of one registered Patient (US-04.04); never for PATIENT accounts.
                        .requestMatchers(HttpMethod.PATCH, "/api/patients/*").hasAnyRole("DOCTOR", "STAFF")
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
