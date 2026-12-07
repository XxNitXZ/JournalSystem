package com.medinexus.medicore.search.fhir;

import java.io.InterruptedIOException;
import java.net.ConnectException;
import java.net.UnknownHostException;
import java.util.concurrent.TimeoutException;

import javax.net.ssl.SSLException;

import jakarta.ws.rs.ProcessingException;
import jakarta.ws.rs.WebApplicationException;

/**
 * A FHIR call that didn't give a usable answer. Mapped to 503 ({@link Type#UNAVAILABLE}) or 502 ({@link Type#INVALID})
 * the same way as Clinical's FhirExceptionTranslator, without any detail from FHIR. The message holds only a status or
 * a type name, never request data.
 */
public class FhirFailure extends RuntimeException {

    public enum Type {
        /** Couldn't connect, timed out, or FHIR (or a proxy in front of it) answered 502/503/504. */
        UNAVAILABLE,
        /** FHIR answered, but with another error status or something that isn't a usable search result. */
        INVALID
    }

    private final Type type;

    public FhirFailure(Type type, String message) {
        super(message, null, false, false);
        this.type = type;
    }

    public Type type() {
        return type;
    }

    /**
     * Translates what the REST client failed with. Anything that isn't a FHIR or transport problem (a bug in our own
     * code) is returned unchanged, so it reaches the 500 mapper instead of being reported as "FHIR unavailable".
     */
    public static Throwable from(Throwable failure) {
        if (failure instanceof FhirFailure) {
            return failure;
        }
        if (failure instanceof WebApplicationException web) {
            int status = web.getResponse().getStatus();
            boolean gateway = status == 502 || status == 503 || status == 504;
            return new FhirFailure(gateway ? Type.UNAVAILABLE : Type.INVALID, "FHIR answered " + status);
        }
        for (Throwable t = failure; t != null; t = t.getCause() == t ? null : t.getCause()) {
            if (t.getClass().getName().startsWith("com.fasterxml.jackson")) {
                return new FhirFailure(Type.INVALID, t.getClass().getSimpleName());
            }
            if (t instanceof ConnectException || t instanceof UnknownHostException || t instanceof SSLException
                    || t instanceof TimeoutException || t instanceof InterruptedIOException
                    || t.getClass().getSimpleName().contains("Timeout")) {
                return new FhirFailure(Type.UNAVAILABLE, t.getClass().getSimpleName());
            }
        }
        // Any other failure while sending the request or reading the answer is a transport problem.
        if (failure instanceof ProcessingException) {
            return new FhirFailure(Type.UNAVAILABLE, failure.getClass().getSimpleName());
        }
        return failure;
    }
}
