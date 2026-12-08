package com.medinexus.medicore.search.fhir;

import java.util.List;
import java.util.Objects;
import java.util.stream.Collectors;
import java.util.stream.Stream;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;

/**
 * The parts of a FHIR search result (a Bundle of type {@code searchset}) that Search reads. Everything else in the
 * JSON is ignored, so the full HAPI FHIR model (and its blocking client) isn't needed.
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public record FhirBundle(String resourceType, String type, List<Link> link, List<Entry> entry) {

    public List<Link> links() {
        return link == null ? List.of() : link;
    }

    public List<Entry> entries() {
        return entry == null ? List.of() : entry;
    }

    /** A search result Bundle, as FHIR promises for a search. Anything else is an invalid answer. */
    public boolean isSearchSet() {
        return "Bundle".equals(resourceType) && "searchset".equals(type);
    }

    /** FHIR adds a {@code next} link when there are more results after this page. */
    public boolean hasNextPage() {
        return links().stream().anyMatch(l -> "next".equals(l.relation()));
    }

    /** A validated name split into words, for FHIR's repeated {@code name} parameters; null for no name. */
    public static List<String> nameParts(String name) {
        return name == null ? null : List.of(name.strip().split("\\s+"));
    }

    /** The official name if there is one, else the first; "Given Family", or the name's text; null if none. */
    public static String displayName(List<HumanName> names) {
        HumanName chosen = names.stream().filter(n -> "official".equals(n.use())).findFirst()
                .orElse(names.isEmpty() ? null : names.get(0));
        if (chosen == null) {
            return null;
        }
        String built = Stream.concat(chosen.given() == null ? Stream.empty() : chosen.given().stream(),
                        Stream.of(chosen.family()))
                .filter(Objects::nonNull).map(String::strip).filter(s -> !s.isEmpty())
                .collect(Collectors.joining(" "));
        return built.isEmpty() ? chosen.text() : built;
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record Link(String relation, String url) {
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record Entry(Resource resource, Search search) {
    }

    /** FHIR marks real hits with mode {@code match}; {@code include}/{@code outcome} entries are not results. */
    @JsonIgnoreProperties(ignoreUnknown = true)
    public record Search(String mode) {
    }

    /** The fields of a Practitioner, Patient, Condition or Encounter that Search reads. Missing fields are null. */
    @JsonIgnoreProperties(ignoreUnknown = true)
    public record Resource(String resourceType, String id, List<HumanName> name, List<Identifier> identifier,
                           String birthDate, String gender, Reference subject, Period period,
                           List<CodeableConcept> type, String status) {

        /** An Encounter's type as text: the first type's text, else its first coding's display; null if none. */
        public String typeText() {
            if (type == null || type.isEmpty() || type.get(0) == null) {
                return null;
            }
            CodeableConcept first = type.get(0);
            if (first.text() != null && !first.text().isBlank()) {
                return first.text();
            }
            return first.coding() == null ? null : first.coding().stream()
                    .map(Coding::display).filter(d -> d != null && !d.isBlank()).findFirst().orElse(null);
        }

        public List<HumanName> names() {
            return name == null ? List.of() : name;
        }

        public List<Identifier> identifiers() {
            return identifier == null ? List.of() : identifier;
        }
    }

    /** A FHIR period: start and end as FHIR dateTime strings (with offset, or less precise). */
    @JsonIgnoreProperties(ignoreUnknown = true)
    public record Period(String start, String end) {
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record CodeableConcept(String text, List<Coding> coding) {
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record Coding(String system, String code, String display) {
    }

    /** A reference such as {@code Patient/123} (or a full URL ending in it). */
    @JsonIgnoreProperties(ignoreUnknown = true)
    public record Reference(String reference) {

        /** "Patient/{id}", optionally after a base URL and before "/_history/{version}". */
        private static final java.util.regex.Pattern PATIENT =
                java.util.regex.Pattern.compile("^(?:https?://[^\\s]+/)?Patient/([A-Za-z0-9.-]{1,64})(?:/_history/[^/]+)?$");

        /** The Patient id this points to, or null if it isn't exactly a reference to a Patient. */
        public String patientId() {
            if (reference == null) {
                return null;
            }
            // Exactly one "Patient/" segment: "https://x/Patient/9/Patient/1" isn't a reference to patient 1.
            java.util.regex.Matcher m = PATIENT.matcher(reference);
            return m.matches() && reference.indexOf("Patient/") == reference.lastIndexOf("Patient/") ? m.group(1) : null;
        }
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record Identifier(String system, String value) {
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record HumanName(String use, String text, String family, List<String> given) {
    }
}
