package com.medinexus.medicore.search.practitioner;

import java.util.List;

import org.eclipse.microprofile.openapi.annotations.media.Schema;

/** One page of practitioner search results. {@code hasMore}: ask again with {@code offset + limit} for the next. */
@Schema(description = "One page of practitioners")
public record PractitionerPage(List<PractitionerSummary> items, int limit, int offset, boolean hasMore) {
}
