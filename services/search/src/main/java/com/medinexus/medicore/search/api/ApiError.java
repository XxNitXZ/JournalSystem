package com.medinexus.medicore.search.api;

import com.fasterxml.jackson.annotation.JsonInclude;

/**
 * The one error body every MediCore endpoint returns, the same as {@code common}'s ApiError (NIT-328), e.g.
 * {@code {"status":400,"error":"Bad Request","message":"The request is invalid."}}. Search is Quarkus, so it can't use
 * the Spring-based common module; this copy keeps the same fields and texts.
 *
 * <p>{@code message} is a fixed text chosen by status, never an exception message or user input, so an error can't
 * leak personal data. {@code code} is optional, in UPPER_SNAKE_CASE.
 */
@JsonInclude(JsonInclude.Include.NON_NULL)
public record ApiError(int status, String error, String message, String code) {

    public ApiError {
        if (code != null && !code.matches("[A-Z][A-Z0-9_]{0,63}")) {
            throw new IllegalArgumentException("Error codes are UPPER_SNAKE_CASE");
        }
    }

    public static ApiError of(int status) {
        return of(status, null);
    }

    public static ApiError of(int status, String code) {
        return new ApiError(status, reasonFor(status), messageFor(status), code);
    }

    private static String reasonFor(int status) {
        return switch (status) {
            case 400 -> "Bad Request";
            case 401 -> "Unauthorized";
            case 403 -> "Forbidden";
            case 404 -> "Not Found";
            case 405 -> "Method Not Allowed";
            case 406 -> "Not Acceptable";
            case 409 -> "Conflict";
            case 413 -> "Content Too Large";
            case 415 -> "Unsupported Media Type";
            case 422 -> "Unprocessable Content";
            case 428 -> "Precondition Required";
            case 500 -> "Internal Server Error";
            case 502 -> "Bad Gateway";
            case 503 -> "Service Unavailable";
            case 504 -> "Gateway Timeout";
            default -> status >= 500 ? "Internal Server Error" : "Error";
        };
    }

    // The same texts as common's ApiError.
    private static String messageFor(int status) {
        return switch (status) {
            case 400 -> "The request is invalid.";
            case 401 -> "Sign in to continue.";
            case 403 -> "You do not have access to this.";
            case 404 -> "The requested resource was not found.";
            case 405 -> "This method is not allowed here.";
            case 409 -> "The request conflicts with the current state.";
            case 413 -> "The request is too large.";
            case 415 -> "This content type is not supported.";
            case 422 -> "The request could not be processed.";
            case 428 -> "A version is required for this change.";
            case 502 -> "A service MediCore depends on gave an invalid response.";
            case 503 -> "A service MediCore depends on is unavailable or did not answer in time.";
            case 504 -> "A service MediCore depends on did not answer in time.";
            default -> status >= 500 ? "Something went wrong. Please try again later." : "The request failed.";
        };
    }
}
