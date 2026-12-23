package com.medinexus.medicore.oldlogin;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;

import org.springframework.test.web.servlet.MvcResult;

import com.medinexus.medicore.security.jwt.TestTokens;

import jakarta.servlet.http.Cookie;

/** The monolith's login cookie in tests, signed with the test-only key. */
public final class OldLoginTestTokens {

    private OldLoginTestTokens() {
    }

    /** Signs as of {@code now}. */
    public static OldLoginTokens tokens(Instant now) {
        return new OldLoginTokens(TestTokens.SECRET, false, Clock.fixed(now, ZoneOffset.UTC));
    }

    public static OldLoginTokens tokens() {
        return tokens(Instant.now());
    }

    public static Cookie cookieFor(UserClaims claims) {
        return new Cookie(OldLoginTokens.COOKIE, tokens().userToken(claims));
    }

    /** The token cookie the response set, or null if it set none. */
    public static Cookie tokenCookie(MvcResult result) {
        return result.getResponse().getCookie(OldLoginTokens.COOKIE);
    }
}
