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

/** GET /api/search/practitioners/{id}/patients (NIT-356): a doctor's registered patients, via Encounter participant. */
@QuarkusTest
@QuarkusTestResource(FakeFhirServer.class)
class PractitionerPatientsTest {

    private static final String FHIR_JSON = "application/fhir+json;charset=UTF-8";
    private static final String C5 = "/clinical/internal/patients/registered-ids";
    private static final String ENCOUNTERS = "/fhir/Encounter/_search";

    WireMockServer fake;

    private static RequestSpecification as(String role, String practitionerId) {
        var claims = TestTokens.userClaims(role);
        if (practitionerId != null) {
            claims.claim("fhirPractitionerId", practitionerId);
        }
        return given().cookie(TestTokens.COOKIE, TestTokens.sign(claims));
    }

    @BeforeEach
    void reset() {
        fake.resetAll();
        fake.stubFor(get(urlPathEqualTo(C5)).willReturn(aResponse().withStatus(200)
                .withHeader("Content-Type", "application/json").withBody("{\"ids\":[\"p-1\",\"p-2\",\"p-3\"]}")));
    }

    private void encountersAnswer(String bundle) {
        fake.stubFor(post(urlPathEqualTo(ENCOUNTERS))
                .willReturn(aResponse().withStatus(200).withHeader("Content-Type", FHIR_JSON).withBody(bundle)));
    }

    private static String encounter(String id, String patient) {
        return "{\"resource\":{\"resourceType\":\"Encounter\",\"id\":\"" + id + "\",\"subject\":{\"reference\":\"Patient/"
                + patient + "\"}},\"search\":{\"mode\":\"match\"}}";
    }

    private static String patient(String id, String given, String family, String birthDate) {
        return "{\"resource\":{\"resourceType\":\"Patient\",\"id\":\"" + id + "\",\"birthDate\":\"" + birthDate
                + "\",\"name\":[{\"use\":\"official\",\"given\":[\"" + given + "\"],\"family\":\"" + family
                + "\"}]},\"search\":{\"mode\":\"include\"}}";
    }

    private static String bundle(String... entries) {
        return "{\"resourceType\":\"Bundle\",\"type\":\"searchset\",\"entry\":[" + String.join(",", entries) + "]}";
    }

    /** NIT-356: a doctor's patients, each once (several Encounters each), sorted by family name, given name, birth date. */
    @Test
    void aDoctorsPatientsEachOnceSortedByName() {
        encountersAnswer(bundle(
                encounter("e-1", "p-2"), encounter("e-2", "p-1"), encounter("e-3", "p-2"), encounter("e-4", "p-3"),
                patient("p-2", "Maja", "Jansson", "1980-05-31"),
                patient("p-1", "Ebba", "Skoglund", "2020-11-20"),
                patient("p-3", "Anna", "Jansson", "1990-01-01"),
                patient("p-2", "Maja", "Jansson", "1980-05-31")));

        as("STAFF", null).when().get("/api/search/practitioners/pr-7/patients")
                .then().statusCode(200)
                .body("practitionerId", is("pr-7"))
                .body("items.id", contains("p-3", "p-2", "p-1"))
                .body("items.name", contains("Anna Jansson", "Maja Jansson", "Ebba Skoglund"));

        fake.verify(postRequestedFor(urlPathEqualTo(ENCOUNTERS))
                .withFormParam("participant", equalTo("Practitioner/pr-7"))
                .withFormParam("subject", equalTo("Patient/p-1,Patient/p-2,Patient/p-3"))
                .withFormParam("_include", equalTo("Encounter:subject")));
    }

    @Test
    void includedPatientsOutsideTheRegistryAreDropped() {
        encountersAnswer(bundle(encounter("e-1", "p-9"), patient("p-9", "Not", "Ours", "1950-01-01"),
                encounter("e-2", "p-1"), patient("p-1", "Ebba", "Skoglund", "2020-11-20")));

        as("DOCTOR", null).when().get("/api/search/practitioners/pr-7/patients")
                .then().statusCode(200).body("items.id", contains("p-1"));
    }

    /** NIT-356: "me" works for a logged-in doctor: it's their fhirPractitionerId claim. */
    @Test
    void meIsTheCallersOwnPractitioner() {
        encountersAnswer(bundle());

        as("DOCTOR", "pr-own").when().get("/api/search/practitioners/me/patients")
                .then().statusCode(200).body("practitionerId", is("pr-own")).body("items", empty());

        fake.verify(postRequestedFor(urlPathEqualTo(ENCOUNTERS)).withFormParam("participant", equalTo("Practitioner/pr-own")));
    }

    @ParameterizedTest
    @ValueSource(strings = {"STAFF", "DOCTOR"})
    void meWithoutALinkedPractitionerGives400(String role) {
        as(role, null).when().get("/api/search/practitioners/me/patients")
                .then().statusCode(400).body("status", is(400)).body("code", nullValue());

        fake.verify(0, getRequestedFor(urlPathEqualTo(C5)));
    }

    @Test
    void aMalformedClaimIsNotUsed() {
        as("DOCTOR", "pr,1").when().get("/api/search/practitioners/me/patients").then().statusCode(400);
    }

    @ParameterizedTest
    @ValueSource(strings = {"pr%2C1", "pr%7C1", "a%20b", "Practitioner%2Fpr-1", "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"})
    void invalidIdsGive400AndCallNothing(String id) {
        as("STAFF", null).when().get("/api/search/practitioners/" + id + "/patients").then().statusCode(400);

        fake.verify(0, getRequestedFor(urlPathEqualTo(C5)));
        fake.verify(0, postRequestedFor(urlPathEqualTo(ENCOUNTERS)));
    }

    @Test
    void anUnknownPractitionerHasNoPatients() {
        encountersAnswer(bundle());

        as("STAFF", null).when().get("/api/search/practitioners/no-such-doctor/patients")
                .then().statusCode(200).body("items", empty());
    }

    @Test
    void noRegisteredPatientsMeansNoFhirCall() {
        fake.stubFor(get(urlPathEqualTo(C5)).willReturn(aResponse().withStatus(200)
                .withHeader("Content-Type", "application/json").withBody("{\"ids\":[]}")));

        as("STAFF", null).when().get("/api/search/practitioners/pr-7/patients")
                .then().statusCode(200).body("items", empty());

        fake.verify(0, postRequestedFor(urlPathEqualTo(ENCOUNTERS)));
    }

    @Test
    void everyPageOfEncountersIsRead() {
        fake.stubFor(post(urlPathEqualTo(ENCOUNTERS)).withFormParam("_offset", equalTo("0"))
                .willReturn(aResponse().withStatus(200).withHeader("Content-Type", FHIR_JSON).withBody(
                        bundle(encounter("e-1", "p-1"), patient("p-1", "Ebba", "Skoglund", "2020-11-20"))
                                .replace("\"type\":\"searchset\"",
                                        "\"type\":\"searchset\",\"link\":[{\"relation\":\"next\",\"url\":\"x\"}]"))));
        fake.stubFor(post(urlPathEqualTo(ENCOUNTERS)).withFormParam("_offset", equalTo("1000"))
                .willReturn(aResponse().withStatus(200).withHeader("Content-Type", FHIR_JSON).withBody(
                        bundle(encounter("e-2", "p-2"), patient("p-2", "Maja", "Jansson", "1980-05-31")))));

        as("STAFF", null).when().get("/api/search/practitioners/pr-7/patients")
                .then().statusCode(200).body("items.id", contains("p-2", "p-1"));

        fake.verify(2, postRequestedFor(urlPathEqualTo(ENCOUNTERS)));
    }

    @Test
    void patientsMayNotLookAtADoctorsPatients() {
        as("PATIENT", null).when().get("/api/search/practitioners/pr-7/patients").then().statusCode(403);
        given().when().get("/api/search/practitioners/pr-7/patients").then().statusCode(401);
    }

    @Test
    void fhirTimeoutGives504() {
        fake.stubFor(post(urlPathEqualTo(ENCOUNTERS)).willReturn(aResponse().withStatus(200)
                .withHeader("Content-Type", FHIR_JSON).withBody(bundle())
                .withFixedDelay(FakeFhirServer.READ_TIMEOUT_MS + 1000)));

        as("STAFF", null).when().get("/api/search/practitioners/pr-7/patients").then().statusCode(504);
    }

    @Test
    void fhirUnavailableGives503() {
        fake.stubFor(post(urlPathEqualTo(ENCOUNTERS)).willReturn(aResponse().withStatus(503)));

        as("STAFF", null).when().get("/api/search/practitioners/pr-7/patients").then().statusCode(503);
    }

    @Test
    void clinicalTimeoutGives504() {
        fake.stubFor(get(urlPathEqualTo(C5)).willReturn(aResponse().withStatus(200)
                .withHeader("Content-Type", "application/json").withBody("{\"ids\":[]}")
                .withFixedDelay(FakeFhirServer.READ_TIMEOUT_MS + 1000)));

        as("STAFF", null).when().get("/api/search/practitioners/pr-7/patients").then().statusCode(504);
    }
}
