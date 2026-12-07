package com.medinexus.medicore.search.api;

import static com.github.tomakehurst.wiremock.client.WireMock.aResponse;
import static com.github.tomakehurst.wiremock.client.WireMock.equalTo;
import static com.github.tomakehurst.wiremock.client.WireMock.get;
import static com.github.tomakehurst.wiremock.client.WireMock.getRequestedFor;
import static com.github.tomakehurst.wiremock.client.WireMock.post;
import static com.github.tomakehurst.wiremock.client.WireMock.postRequestedFor;
import static com.github.tomakehurst.wiremock.client.WireMock.urlPathEqualTo;
import static io.restassured.RestAssured.given;
import static org.hamcrest.Matchers.contains;
import static org.hamcrest.Matchers.empty;
import static org.hamcrest.Matchers.is;
import static org.hamcrest.Matchers.nullValue;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import com.github.tomakehurst.wiremock.WireMockServer;
import com.medinexus.medicore.search.support.FakeFhirServer;
import com.medinexus.medicore.search.support.TestTokens;

import io.quarkus.test.common.QuarkusTestResource;
import io.quarkus.test.junit.QuarkusTest;
import io.restassured.specification.RequestSpecification;

/** GET /api/search/practitioners/{id}/encounters?date= (NIT-357): a doctor's encounters on one Stockholm day. */
@QuarkusTest
@QuarkusTestResource(FakeFhirServer.class)
class PractitionerEncountersTest {

    private static final String FHIR_JSON = "application/fhir+json;charset=UTF-8";
    private static final String C5 = "/clinical/internal/patients/registered-ids";
    private static final String ENCOUNTERS = "/fhir/Encounter/_search";

    WireMockServer fake;

    private static RequestSpecification asStaff() {
        return given().cookie(TestTokens.COOKIE, TestTokens.user("STAFF"));
    }

    @BeforeEach
    void reset() {
        fake.resetAll();
        fake.stubFor(get(urlPathEqualTo(C5)).willReturn(aResponse().withStatus(200)
                .withHeader("Content-Type", "application/json").withBody("{\"ids\":[\"p-1\",\"p-2\"]}")));
    }

    private void encountersAnswer(String bundle) {
        fake.stubFor(post(urlPathEqualTo(ENCOUNTERS))
                .willReturn(aResponse().withStatus(200).withHeader("Content-Type", FHIR_JSON).withBody(bundle)));
    }

    private static String encounter(String id, String patient, String start, String end, String typeJson) {
        return "{\"resource\":{\"resourceType\":\"Encounter\",\"id\":\"" + id + "\",\"status\":\"finished\","
                + "\"subject\":{\"reference\":\"Patient/" + patient + "\"},"
                + (start == null ? "" : "\"period\":{\"start\":\"" + start + "\"" + (end == null ? "" : ",\"end\":\"" + end + "\"") + "},")
                + "\"type\":[" + typeJson + "]},\"search\":{\"mode\":\"match\"}}";
    }

    private static final String MAJA = "{\"resource\":{\"resourceType\":\"Patient\",\"id\":\"p-1\",\"name\":[{\"given\":[\"Maja\"],"
            + "\"family\":\"Jansson\"}]},\"search\":{\"mode\":\"include\"}}";
    private static final String EBBA = "{\"resource\":{\"resourceType\":\"Patient\",\"id\":\"p-2\",\"name\":[{\"given\":[\"Ebba\"],"
            + "\"family\":\"Skoglund\"}]},\"search\":{\"mode\":\"include\"}}";

    private static String bundle(String... entries) {
        return "{\"resourceType\":\"Bundle\",\"type\":\"searchset\",\"entry\":[" + String.join(",", entries) + "]}";
    }

    /** The day's encounters, sorted by start, shown in Stockholm time, each with its patient and type. */
    @Test
    void theDaysEncountersSortedByStartTime() {
        encountersAnswer(bundle(
                encounter("e-2", "p-2", "2026-11-12T17:44:00+01:00", "2026-11-12T18:00:00+01:00", "{\"text\":\"Consultation\"}"),
                encounter("e-1", "p-1", "2026-11-12T08:15:00Z", null,
                        "{\"coding\":[{\"system\":\"http://snomed.info/sct\",\"display\":\"Follow-up encounter\"}]}"),
                MAJA, EBBA));

        asStaff().when().get("/api/search/practitioners/pr-7/encounters?date=2026-11-12")
                .then().statusCode(200)
                .body("practitionerId", is("pr-7")).body("date", is("2026-11-12"))
                .body("items.id", contains("e-1", "e-2"))
                .body("items[0].start", is("2026-11-12T09:15+01:00"))   // 08:15Z shown in Stockholm time
                .body("items[0].end", nullValue())
                .body("items[0].type", is("Follow-up encounter"))
                .body("items[0].patient.name", is("Maja Jansson"))
                .body("items[1].type", is("Consultation")).body("items[1].status", is("finished"))
                .body("items[1].patient.name", is("Ebba Skoglund"));

        fake.verify(postRequestedFor(urlPathEqualTo(ENCOUNTERS))
                .withFormParam("participant", equalTo("Practitioner/pr-7"))
                .withFormParam("subject", equalTo("Patient/p-1,Patient/p-2"))
                .withFormParam("_include", equalTo("Encounter:subject")));
        String body = fake.findAll(postRequestedFor(urlPathEqualTo(ENCOUNTERS))).get(0).getBodyAsString();
        assertTrue(body.contains("date=ge2026-11-12T00%3A00%3A00%2B01%3A00")
                || body.contains("date=ge2026-11-12T00:00:00%2B01:00"), body);
        assertTrue(body.contains("date=lt2026-11-13T00"), body);
    }

    /**
     * NIT-357: an encounter at 23:30 local time shows on that day and not the next. FHIR's date filter would also return
     * an Encounter from 23:30 to 00:30 for the next day (its period overlaps it); it counts only on its start day.
     */
    @Test
    void twentyThreeThirtyIsThatDayOnly() {
        String late = encounter("e-late", "p-1", "2026-11-12T23:30:00+01:00", "2026-11-13T00:30:00+01:00", "{\"text\":\"Night call\"}");
        String early = encounter("e-early", "p-2", "2026-11-13T00:10:00+01:00", null, "{\"text\":\"Early\"}");
        encountersAnswer(bundle(late, early, MAJA, EBBA));

        asStaff().when().get("/api/search/practitioners/pr-7/encounters?date=2026-11-12")
                .then().statusCode(200).body("items.id", contains("e-late"));
        asStaff().when().get("/api/search/practitioners/pr-7/encounters?date=2026-11-13")
                .then().statusCode(200).body("items.id", contains("e-early"));
    }

    @Test
    void encountersWithoutAStartTimeOrOfUnregisteredPatientsAreLeftOut() {
        encountersAnswer(bundle(
                encounter("e-nostart", "p-1", null, null, "{\"text\":\"x\"}"),
                encounter("e-dateonly", "p-1", "2026-11-12", null, "{\"text\":\"x\"}"),
                encounter("e-other", "p-9", "2026-11-12T10:00:00+01:00", null, "{\"text\":\"x\"}"),
                encounter("e-ok", "p-1", "2026-11-12T10:00:00+01:00", null, "{\"text\":\"x\"}"),
                // A subject that isn't a Patient (a Group) must be ignored, not crash the search.
                encounter("e-group", "p-1", "2026-11-12T11:00:00+01:00", null, "{\"text\":\"x\"}")
                        .replace("Patient/p-1", "Group/g-1"),
                MAJA));

        asStaff().when().get("/api/search/practitioners/pr-7/encounters?date=2026-11-12")
                .then().statusCode(200).body("items.id", contains("e-ok"));
    }

    /** NIT-357: no encounters → empty list. */
    @Test
    void aDayWithoutEncountersIsAnEmptyList() {
        encountersAnswer(bundle());

        asStaff().when().get("/api/search/practitioners/pr-7/encounters?date=2026-11-13")
                .then().statusCode(200).body("items", empty());
    }

    /** NIT-357: missing or invalid date → 400. */
    @ParameterizedTest
    @ValueSource(strings = {"", "?date=", "?date=2026-02-30", "?date=12/11/2026", "?date=2026-11-12T10:00",
            "?date=20261112", "?date=2026-13-01", "?date=yesterday", "?date=1899-12-31", "?date=0050-01-01",
            "?date=10000-01-01"})
    void aMissingOrInvalidDateGives400AndCallsNothing(String query) {
        asStaff().when().get("/api/search/practitioners/pr-7/encounters" + query)
                .then().statusCode(400).body("status", is(400));

        fake.verify(0, getRequestedFor(urlPathEqualTo(C5)));
        fake.verify(0, postRequestedFor(urlPathEqualTo(ENCOUNTERS)));
    }

    @Test
    void meIsTheCallersOwnPractitioner() {
        encountersAnswer(bundle());

        given().cookie(TestTokens.COOKIE, TestTokens.sign(TestTokens.userClaims("DOCTOR").claim("fhirPractitionerId", "pr-own")))
                .when().get("/api/search/practitioners/me/encounters?date=2026-11-12")
                .then().statusCode(200).body("practitionerId", is("pr-own"));

        fake.verify(postRequestedFor(urlPathEqualTo(ENCOUNTERS)).withFormParam("participant", equalTo("Practitioner/pr-own")));
    }

    @Test
    void meWithoutAPractitionerGives400() {
        asStaff().when().get("/api/search/practitioners/me/encounters?date=2026-11-12").then().statusCode(400);
    }

    @Test
    void patientsMayNotSeeADoctorsDay() {
        given().cookie(TestTokens.COOKIE, TestTokens.user("PATIENT"))
                .when().get("/api/search/practitioners/pr-7/encounters?date=2026-11-12").then().statusCode(403);
    }

    @Test
    void fhirTimeoutGives504() {
        fake.stubFor(post(urlPathEqualTo(ENCOUNTERS)).willReturn(aResponse().withStatus(200)
                .withHeader("Content-Type", FHIR_JSON).withBody(bundle())
                .withFixedDelay(FakeFhirServer.READ_TIMEOUT_MS + 1000)));

        asStaff().when().get("/api/search/practitioners/pr-7/encounters?date=2026-11-12").then().statusCode(504);
    }
}
