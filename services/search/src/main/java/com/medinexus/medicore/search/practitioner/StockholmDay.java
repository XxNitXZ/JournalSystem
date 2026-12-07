package com.medinexus.medicore.search.practitioner;

import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.List;

/**
 * One calendar day in Sweden as an exact time range (NIT-357): from 00:00 Stockholm time up to, not including, 00:00
 * the next day. Computed with the time-zone rules, never by adding 24 hours, so the day of the change to summer time is
 * 23 hours long and the day back is 25 hours.
 *
 * @param date  the calendar day
 * @param start 00:00 that day, Stockholm time (inclusive)
 * @param end   00:00 the next day, Stockholm time (exclusive)
 */
public record StockholmDay(LocalDate date, OffsetDateTime start, OffsetDateTime end) {

    public static final ZoneId STOCKHOLM = ZoneId.of("Europe/Stockholm");

    public static StockholmDay of(LocalDate date) {
        return new StockholmDay(date, date.atStartOfDay(STOCKHOLM).toOffsetDateTime(),
                date.plusDays(1).atStartOfDay(STOCKHOLM).toOffsetDateTime());
    }

    /** True if this instant falls on this day in Stockholm: start ≤ instant < end. */
    public boolean contains(OffsetDateTime instant) {
        return !instant.isBefore(start) && instant.isBefore(end);
    }

    /** FHIR's {@code date} parameters for the range: {@code ge<start>} and {@code lt<end>}, with offsets. */
    public List<String> fhirDateParams() {
        return List.of("ge" + start.format(DateTimeFormatter.ISO_OFFSET_DATE_TIME),
                "lt" + end.format(DateTimeFormatter.ISO_OFFSET_DATE_TIME));
    }

    /** An instant shown in Stockholm time (with the offset valid then, +01:00 or +02:00). */
    public static OffsetDateTime inStockholm(OffsetDateTime instant) {
        return instant.atZoneSameInstant(STOCKHOLM).toOffsetDateTime();
    }
}
