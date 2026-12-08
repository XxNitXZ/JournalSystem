package com.medinexus.medicore.search.practitioner;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.time.Duration;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.util.List;

import org.junit.jupiter.api.Test;

/** NIT-357: the day-boundary calculation, including the days the clocks change. A plain unit test, no Quarkus. */
class StockholmDayTest {

    private static Duration length(String date) {
        StockholmDay day = StockholmDay.of(LocalDate.parse(date));
        return Duration.between(day.start(), day.end());
    }

    @Test
    void aNormalWinterDayIs24HoursFromMidnightToMidnightAtPlusOne() {
        StockholmDay day = StockholmDay.of(LocalDate.parse("2026-11-12"));
        assertEquals(OffsetDateTime.parse("2026-11-12T00:00+01:00"), day.start());
        assertEquals(OffsetDateTime.parse("2026-11-13T00:00+01:00"), day.end());
        assertEquals(Duration.ofHours(24), length("2026-11-12"));
    }

    @Test
    void aSummerDayUsesPlusTwo() {
        StockholmDay day = StockholmDay.of(LocalDate.parse("2026-07-01"));
        assertEquals(OffsetDateTime.parse("2026-07-01T00:00+02:00"), day.start());
        assertEquals(OffsetDateTime.parse("2026-07-02T00:00+02:00"), day.end());
    }

    /** Sunday 29 March 2026: clocks go from 02:00 to 03:00, so the day is 23 hours. */
    @Test
    void theDayOfTheChangeToSummerTimeIs23Hours() {
        StockholmDay day = StockholmDay.of(LocalDate.parse("2026-03-29"));
        assertEquals(OffsetDateTime.parse("2026-03-29T00:00+01:00"), day.start());
        assertEquals(OffsetDateTime.parse("2026-03-30T00:00+02:00"), day.end());
        assertEquals(Duration.ofHours(23), length("2026-03-29"));
        // 23:30 local summer time is still that day.
        assertTrue(day.contains(OffsetDateTime.parse("2026-03-29T23:30+02:00")));
    }

    /** Sunday 25 October 2026: clocks go from 03:00 back to 02:00, so the day is 25 hours. */
    @Test
    void theDayOfTheChangeBackIs25Hours() {
        StockholmDay day = StockholmDay.of(LocalDate.parse("2026-10-25"));
        assertEquals(OffsetDateTime.parse("2026-10-25T00:00+02:00"), day.start());
        assertEquals(OffsetDateTime.parse("2026-10-26T00:00+01:00"), day.end());
        assertEquals(Duration.ofHours(25), length("2026-10-25"));
        // Both 02:30s exist that night (summer and winter time); both belong to the day.
        assertTrue(day.contains(OffsetDateTime.parse("2026-10-25T02:30+02:00")));
        assertTrue(day.contains(OffsetDateTime.parse("2026-10-25T02:30+01:00")));
        assertTrue(day.contains(OffsetDateTime.parse("2026-10-25T23:30+01:00")));
    }

    /** NIT-357: an encounter at 23:30 local time is on that day and not the next; 00:00 starts the next day. */
    @Test
    void twentyThreeThirtyIsThatDayAndMidnightIsTheNext() {
        StockholmDay day = StockholmDay.of(LocalDate.parse("2026-11-12"));
        StockholmDay next = StockholmDay.of(LocalDate.parse("2026-11-13"));
        OffsetDateTime lateEvening = OffsetDateTime.parse("2026-11-12T23:30+01:00");
        assertTrue(day.contains(lateEvening));
        assertFalse(next.contains(lateEvening));
        OffsetDateTime midnight = OffsetDateTime.parse("2026-11-13T00:00+01:00");
        assertFalse(day.contains(midnight));
        assertTrue(next.contains(midnight));
        // The same instant written in UTC (22:30Z) is still 23:30 in Stockholm, so still that day.
        assertTrue(day.contains(OffsetDateTime.parse("2026-11-12T22:30Z")));
        assertTrue(day.contains(OffsetDateTime.parse("2026-11-12T00:00+01:00")));
        assertFalse(day.contains(OffsetDateTime.parse("2026-11-11T23:59:59+01:00")));
    }

    @Test
    void fhirDateParamsCarryTheOffsets() {
        assertEquals(List.of("ge2026-03-29T00:00:00+01:00", "lt2026-03-30T00:00:00+02:00"),
                StockholmDay.of(LocalDate.parse("2026-03-29")).fhirDateParams());
    }

    @Test
    void instantsAreShownInStockholmTime() {
        assertEquals(OffsetDateTime.parse("2026-11-12T23:30+01:00"),
                StockholmDay.inStockholm(OffsetDateTime.parse("2026-11-12T22:30Z")));
        assertEquals("+02:00", StockholmDay.inStockholm(OffsetDateTime.parse("2026-07-01T10:00Z")).getOffset().toString());
    }
}
