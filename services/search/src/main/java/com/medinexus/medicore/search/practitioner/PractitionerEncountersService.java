package com.medinexus.medicore.search.practitioner;

import java.time.OffsetDateTime;
import java.time.format.DateTimeParseException;
import java.util.Comparator;
import java.util.Objects;

import com.medinexus.medicore.search.fhir.FhirBundle;
import com.medinexus.medicore.search.patient.PatientSummary;

import io.smallrye.mutiny.Uni;
import jakarta.enterprise.context.ApplicationScoped;

/**
 * A doctor's encounters on one Swedish calendar day (NIT-357), with registered patients, sorted by start time.
 *
 * <p>FHIR's {@code date} filter matches every Encounter whose <em>period overlaps</em> the day, so one from 23:30 to
 * 00:30 would match two days. The day an Encounter belongs to is the day its <em>start</em> falls on, so the FHIR
 * result is filtered on that here. An Encounter without a start time with offset can't be placed on a day and is left out.
 */
@ApplicationScoped
public class PractitionerEncountersService {

    private final EncounterSearch encounters;

    public PractitionerEncountersService(EncounterSearch encounters) {
        this.encounters = encounters;
    }

    /** @param practitionerId a validated FHIR Practitioner id (SearchResource resolved "me") */
    public Uni<PractitionerEncounters> onDay(String practitionerId, StockholmDay day) {
        return encounters.find(practitionerId, day.fhirDateParams())
                .map(found -> new PractitionerEncounters(practitionerId, day.date().toString(),
                        found.encounters().stream()
                                .map(e -> item(e, found, day))
                                .filter(Objects::nonNull)
                                .sorted(Comparator.comparing((PractitionerEncounters.Item i) -> OffsetDateTime.parse(i.start()))
                                        .thenComparing(PractitionerEncounters.Item::id))
                                .toList()));
    }

    /** The row for an Encounter that starts on this day and has its patient; otherwise null. */
    private static PractitionerEncounters.Item item(FhirBundle.Resource encounter, EncounterSearch.Result found,
                                                    StockholmDay day) {
        OffsetDateTime start = instant(encounter.period() == null ? null : encounter.period().start());
        FhirBundle.Resource patient = found.patients().get(encounter.subject().patientId());
        if (start == null || !day.contains(start) || patient == null) {
            return null;
        }
        OffsetDateTime end = instant(encounter.period().end());
        return new PractitionerEncounters.Item(encounter.id(), StockholmDay.inStockholm(start).toString(),
                end == null ? null : StockholmDay.inStockholm(end).toString(), encounter.typeText(),
                encounter.status(), PatientSummary.of(patient));
    }

    /** A FHIR dateTime with time and offset as an instant; null for a missing or less precise value. */
    static OffsetDateTime instant(String fhirDateTime) {
        if (fhirDateTime == null) {
            return null;
        }
        try {
            return OffsetDateTime.parse(fhirDateTime);
        } catch (DateTimeParseException lessPrecise) {
            return null;
        }
    }
}
