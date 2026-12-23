package com.medinexus.medicore.search;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.fail;

class TemporaryFailureTest {
    @Test
    void failsOnPurpose() {
        fail("Proves that a failing test turns the check red (NIT-997)");
    }
}