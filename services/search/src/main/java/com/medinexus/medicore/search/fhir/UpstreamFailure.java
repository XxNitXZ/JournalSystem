package com.medinexus.medicore.search.fhir;

import java.io.InterruptedIOException;
import java.net.ConnectException;
import java.net.UnknownHostException;
import java.util.concurrent.TimeoutException;

import javax.net.ssl.SSLException;

import jakarta.ws.rs.ProcessingException;
import jakarta.ws.rs.WebApplicationException;

/**
 * A call to a service Search depends on (the FHIR server, or Clinical for the registered ids) that didn't give a
 * usable answer. Mapped by api.ErrorMappers to 504 ({@link Type#TIMEOUT}), 503 ({@link Type#UNAVAILABLE}) or 502
 * ({@link Type#INVALID}) as NIT-351 asks, without any detail from the other service. The message holds only a status
 * or a type name, never request data.
 */
public class UpstreamFailure extends RuntimeException {

    public enum Type {
        /** No answer in time, or the other side (or a proxy in front of it) answered 504. */
        TIMEOUT,
        /** Couldn't connect, or the other side answered 502/503. */
        UNAVAILABLE,
        /** It answered, but with another error status or something that isn't usable. */
        INVALID
    }

    private final Type type;

    public UpstreamFailure(Type type, String message) {
        super(message, null, false, false);
        this.type = type;
    }

    public Type type() {
        return type;
    }

    /**
     * Translates what a REST client failed with. Anything that isn't an upstream or transport problem (a bug in our
     * own code) is returned unchanged, so it reaches the 500 mapper instead of being blamed on the other service.
     */
    public static Throwable from(Throwable failure) {
        if (failure instanceof UpstreamFailure) {
            return failure;
        }
        if (failure instanceof WebApplicationException web) {
            int status = web.getResponse().getStatus();
            Type type = status == 504 ? Type.TIMEOUT
                    : status == 502 || status == 503 ? Type.UNAVAILABLE
                    : Type.INVALID;
            return new UpstreamFailure(type, "answered " + status);
        }
        for (Throwable t = failure; t != null; t = t.getCause() == t ? null : t.getCause()) {
            String name = t.getClass().getSimpleName();
            if (t.getClass().getName().startsWith("com.fasterxml.jackson")) {
                return new UpstreamFailure(Type.INVALID, name);
            }
            if (t instanceof TimeoutException || t instanceof InterruptedIOException || name.contains("Timeout")) {
                return new UpstreamFailure(Type.TIMEOUT, name);
            }
            if (t instanceof ConnectException || t instanceof UnknownHostException || t instanceof SSLException) {
                return new UpstreamFailure(Type.UNAVAILABLE, name);
            }
        }
        // Any other failure while sending the request or reading the answer is a transport problem.
        if (failure instanceof ProcessingException) {
            return new UpstreamFailure(Type.UNAVAILABLE, failure.getClass().getSimpleName());
        }
        return failure;
    }
}
