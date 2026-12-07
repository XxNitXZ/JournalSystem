package com.medinexus.medicore.search.fhir;

import java.util.List;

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

    /** The fields of a resource that Search reads; for now a Practitioner's id and names. */
    @JsonIgnoreProperties(ignoreUnknown = true)
    public record Resource(String resourceType, String id, List<HumanName> name) {

        public List<HumanName> names() {
            return name == null ? List.of() : name;
        }
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record HumanName(String use, String text, String family, List<String> given) {
    }
}
