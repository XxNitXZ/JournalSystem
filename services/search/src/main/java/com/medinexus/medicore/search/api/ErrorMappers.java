package com.medinexus.medicore.search.api;

import org.jboss.logging.Logger;
import org.jboss.resteasy.reactive.server.ServerExceptionMapper;

import com.medinexus.medicore.search.fhir.FhirFailure;

import io.quarkus.security.AuthenticationFailedException;
import io.quarkus.security.ForbiddenException;
import io.quarkus.security.UnauthorizedException;

import java.util.stream.StreamSupport;

import jakarta.validation.ConstraintViolationException;
import jakarta.validation.ElementKind;
import jakarta.ws.rs.NotFoundException;
import jakarta.ws.rs.WebApplicationException;
import jakarta.ws.rs.core.MediaType;
import jakarta.ws.rs.core.Response;

/**
 * Turns exceptions into the common ApiError body. Quarkus calls the most specific {@code @ServerExceptionMapper}.
 * No body ever repeats the request or an exception message.
 */
public class ErrorMappers {

    private static final Logger LOG = Logger.getLogger(ErrorMappers.class);

    /**
     * Invalid request parameters (Bean Validation), instead of Quarkus' own violation report that echoes the input.
     * A violation on a return value is our bug, so it stays 500.
     */
    @ServerExceptionMapper
    public Response invalid(ConstraintViolationException e) {
        boolean returnValue = e.getConstraintViolations().stream()
                .anyMatch(v -> StreamSupport.stream(v.getPropertyPath().spliterator(), false)
                        .anyMatch(node -> node.getKind() == ElementKind.RETURN_VALUE));
        if (returnValue) {
            LOG.error("Return value failed validation");
        }
        return respond(returnValue ? 500 : 400);
    }

    /** No token, or one that failed verification (signature, expiry, issuer, claim shape). */
    @ServerExceptionMapper({UnauthorizedException.class, AuthenticationFailedException.class})
    public Response unauthenticated(RuntimeException e) {
        return respond(401);
    }

    /** Signed in, but the role may not use this endpoint (PATIENT, or a service token on a user endpoint). */
    @ServerExceptionMapper
    public Response forbidden(ForbiddenException e) {
        return respond(403);
    }

    @ServerExceptionMapper
    public Response fhir(FhirFailure e) {
        return respond(e.type() == FhirFailure.Type.UNAVAILABLE ? 503 : 502);
    }

    /**
     * The JAX-RS standard answers 404 when a query value can't be converted (e.g. {@code limit=abc}); the framework
     * then sets the conversion error as the cause. That is a bad request, not a missing page. An unknown path has no
     * cause and stays 404.
     */
    @ServerExceptionMapper
    public Response notFound(NotFoundException e) {
        return respond(e.getCause() != null ? 400 : 404);
    }

    /** Other framework errors with a status (405 wrong method, 415, …). */
    @ServerExceptionMapper
    public Response web(WebApplicationException e) {
        return respond(e.getResponse().getStatus());
    }

    /** Anything unexpected: 500, with the type logged and nothing about it in the body. */
    @ServerExceptionMapper
    public Response unexpected(Exception e) {
        LOG.error("Unexpected error", e);
        return respond(500);
    }

    private static Response respond(int status) {
        return Response.status(status).type(MediaType.APPLICATION_JSON).entity(ApiError.of(status)).build();
    }
}
