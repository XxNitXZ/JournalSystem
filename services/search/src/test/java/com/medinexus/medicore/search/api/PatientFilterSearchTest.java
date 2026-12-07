package com.medinexus.medicore.search.api;

import static com.github.tomakehurst.wiremock.client.WireMock.aResponse;
import static com.github.tomakehurst.wiremock.client.WireMock.absent;
import static com.github.tomakehurst.wiremock.client.WireMock.equalTo;
import static com.github.tomakehurst.wiremock.client.WireMock.get;
import static com.github.tomakehurst.wiremock.client.WireMock.post;
import static com.github.tomakehurst.wiremock.client.WireMock.postRequestedFor;
import static com.github.tomakehurst.wiremock.client.WireMock.urlPathEqualTo;
import static io.restassured.RestAssured.given;
import static org.hamcrest.Matchers.contains;
import static org.hamcrest.Matchers.empty;
import static org.hamcrest.Matchers.is;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import com.github.tomakehurst.wiremock.WireMockServer;
import com.github.tomakehurst.wiremock.verification.LoggedRequest;
import com.medinexus.medicore.search.support.FakeFhirServer;
import com.medinexus.medicore.search.support.TestTokens;

import io.quarkus.test.common.QuarkusTestResource;
import io.quarkus.test.junit.QuarkusTest;
import io.restassured.response.Response;

/** Condition, gender and birth-date filters on POST /api/search/patients (NIT-354). */
@QuarkusTest
@QuarkusTestResource(FakeFhirServer.class)
class PatientFilterSearchTest {

    private static final String FHIR_JSON = "application/fhir+json;charset=UTF-8";
    private static final String C5 = "/clinical/internal/patients/registered-ids";
    private static final String PATIENTS = "/fhir/Patient/_search";
    private static final String CONDITIONS = "/fhir/Condition/_search";
    private static final String EMPTY_BUNDLE = "{\"resourceType\":\"Bundle\",\"type\":\"searchset\"}";

    WireMockServer fake;

    private static Response search(String jsonBody) {
        return given().cookie(TestTokens.COOKIE, TestTokens.user("DOCTOR"))
                .contentType("application/json").body(jsonBody).when().post("/api/search/patients");
    }

    @BeforeEach
    void reset() {
        fake.resetAll();
        fake.stubFor(get(urlPathEqualTo(C5)).willReturn(aResponse().withStatus(200)
                .withHeader("Content-Type", "application/json").withBody("{\"ids\":[\"p-1\",\"p-2\",\"p-3\"]}")));
        patientsAnswer(EMPTY_BUNDLE);
    }

    private void patientsAnswer(String bundle) {
        fake.stubFor(post(urlPathEqualTo(PATIENTS))
                .willReturn(aResponse().withStatus(200).withHeader("Content-Type", FHIR_JSON).withBody(bundle)));
    }

    private void conditionsAnswer(String bundle) {
        fake.stubFor(post(urlPathEqualTo(CONDITIONS))
                .willReturn(aResponse().withStatus(200).withHeader("Content-Type", FHIR_JSON).withBody(bundle)));
    }

    private static String conditionsOf(String... subjects) {
        StringBuilder entries = new StringBuilder();
        for (int i = 0; i < subjects.length; i++) {
            entries.append(i == 0 ? "" : ",").append("{\"resource\":{\"resourceType\":\"Condition\",\"id\":\"c-")
                    .append(i).append("\",\"subject\":{\"reference\":\"").append(subjects[i]).append("\"}}}");
        }
        return "{\"resourceType\":\"Bundle\",\"type\":\"searchset\",\"entry\":[" + entries + "]}";
    }

    private LoggedRequest onlyCall(String path) {
        var calls = fake.findAll(postRequestedFor(urlPathEqualTo(path)));
        assertTrue(calls.size() == 1, path + " calls: " + calls.size());
        return calls.get(0);
    }

    /** NIT-354: "diabetes" returns the patients with that condition, each only once. */
    @Test
    void diabetesFindsEachPatientOnce() {
        // p-2 has three diabetes Conditions (one as a full URL with history), p-3 one, p-1 none.
        conditionsAnswer(conditionsOf("Patient/p-2", "Patient/p-3", "Patient/p-2",
                "https://fhir.example/fhir/Patient/p-2/_history/4"));
        patientsAnswer("""
                {"resourceType":"Bundle","type":"searchset","entry":[
                 {"resource":{"resourceType":"Patient","id":"p-2","name":[{"given":["Ali"],"family":"Khan"}]}},
                 {"resource":{"resourceType":"Patient","id":"p-3","name":[{"given":["Eva"],"family":"Berg"}]}}]}""");

        search("{\"condition\":\"diabetes\"}").then().statusCode(200)
                .body("items.id", contains("p-2", "p-3")).body("items.name", contains("Ali Khan", "Eva Berg"));

        fake.verify(postRequestedFor(urlPathEqualTo(CONDITIONS))
                .withFormParam("code:text", equalTo("diabetes"))
                .withFormParam("subject", equalTo("Patient/p-1,Patient/p-2,Patient/p-3"))
                .withFormParam("_elements", equalTo("subject")));
        // The Patient search gets each matching patient once, and only those.
        fake.verify(postRequestedFor(urlPathEqualTo(PATIENTS)).withFormParam("_id", equalTo("p-2,p-3")));
    }

    /** A diagnosis recorded by mistake or ruled out doesn't count: FHIR is asked to leave those Conditions out. */
    @Test
    void conditionsEnteredInErrorOrRefutedDontCount() {
        conditionsAnswer(EMPTY_BUNDLE);

        search("{\"condition\":\"diabetes\"}").then().statusCode(200);

        String body = onlyCall(CONDITIONS).getBodyAsString();
        assertTrue(body.contains("verification-status:not=entered-in-error")
                && body.contains("verification-status:not=refuted"), body);
    }

    @Test
    void conditionsOfUnregisteredOrNonPatientSubjectsAreIgnored() {
        conditionsAnswer(conditionsOf("Patient/p-9", "Group/p-1", "Patient/p-1"));

        search("{\"condition\":\"diabetes\"}").then().statusCode(200);

        fake.verify(postRequestedFor(urlPathEqualTo(PATIENTS)).withFormParam("_id", equalTo("p-1")));
    }

    @Test
    void noMatchingConditionMeansNoPatientCall() {
        conditionsAnswer(EMPTY_BUNDLE);

        search("{\"condition\":\"diabetes\",\"name\":\"Ali\"}").then().statusCode(200)
                .body("items", empty()).body("hasMore", is(false));

        fake.verify(0, postRequestedFor(urlPathEqualTo(PATIENTS)));
    }

    /** Every page of Conditions is read, so no patient is missed. */
    @Test
    void allConditionPagesAreRead() {
        fake.stubFor(post(urlPathEqualTo(CONDITIONS)).withFormParam("_offset", equalTo("0"))
                .willReturn(aResponse().withStatus(200).withHeader("Content-Type", FHIR_JSON).withBody(
                        conditionsOf("Patient/p-1").replace("\"type\":\"searchset\"",
                                "\"type\":\"searchset\",\"link\":[{\"relation\":\"next\",\"url\":\"x\"}]"))));
        fake.stubFor(post(urlPathEqualTo(CONDITIONS)).withFormParam("_offset", equalTo("1000"))
                .willReturn(aResponse().withStatus(200).withHeader("Content-Type", FHIR_JSON)
                        .withBody(conditionsOf("Patient/p-3"))));

        search("{\"condition\":\"diabetes\"}").then().statusCode(200);

        fake.verify(2, postRequestedFor(urlPathEqualTo(CONDITIONS)));
        fake.verify(postRequestedFor(urlPathEqualTo(PATIENTS)).withFormParam("_id", equalTo("p-1,p-3")));
    }

    /** NIT-354: combined filters narrow the results — every given filter reaches FHIR, so all must hold. */
    @Test
    void combinedFiltersAreAllSentToFhir() {
        conditionsAnswer(conditionsOf("Patient/p-1", "Patient/p-2"));

        search("""
                {"name":"Anna","condition":"hypertoni","gender":"female",
                 "birthdateFrom":"1970-01-01","birthdateTo":"1989-12-31","limit":10}""").then().statusCode(200);

        LoggedRequest call = onlyCall(PATIENTS);
        String body = call.getBodyAsString();
        assertTrue(body.contains("_id=p-1%2Cp-2"), body);
        assertTrue(body.contains("name=Anna"), body);
        assertTrue(body.contains("gender=female"), body);
        assertTrue(body.contains("birthdate=ge1970-01-01") && body.contains("birthdate=le1989-12-31"), body);
        assertTrue(body.contains("_count=10"), body);
    }

    @Test
    void onlyAFromDateSendsOnlyTheLowerBound() {
        search("{\"name\":\"Anna\",\"birthdateFrom\":\"1970-01-01\"}").then().statusCode(200);

        fake.verify(postRequestedFor(urlPathEqualTo(PATIENTS))
                .withFormParam("birthdate", equalTo("ge1970-01-01")).withFormParam("gender", absent()));
        fake.verify(0, postRequestedFor(urlPathEqualTo(CONDITIONS)));
    }

    /** NIT-354: at most 50 per page, and hasMore tells the client there are more. */
    @Test
    void resultsAreCappedAt50WithANoteWhenThereAreMore() {
        patientsAnswer("{\"resourceType\":\"Bundle\",\"type\":\"searchset\",\"link\":[{\"relation\":\"next\",\"url\":\"x\"}]}");

        search("{\"name\":\"Anna\",\"limit\":50}").then().statusCode(200).body("limit", is(50)).body("hasMore", is(true));
        fake.verify(postRequestedFor(urlPathEqualTo(PATIENTS)).withFormParam("_count", equalTo("50")));

        search("{\"name\":\"Anna\",\"limit\":51}").then().statusCode(400);
    }

    /** Filters only narrow a search: without a name, personnummer or condition the request is invalid. */
    @ParameterizedTest
    @ValueSource(strings = {"{\"gender\":\"female\"}", "{\"birthdateFrom\":\"1970-01-01\"}",
            "{\"gender\":\"male\",\"birthdateTo\":\"1990-01-01\"}", "{\"condition\":\"d\"}", "{\"condition\":\" diabetes\"}",
            "{\"condition\":\"diabetes;drop\"}", "{\"condition\":\"a,b\"}", "{\"name\":\"Anna\",\"gender\":\"Female\"}",
            "{\"name\":\"Anna\",\"gender\":\"x\"}", "{\"name\":\"Anna\",\"birthdateFrom\":\"1970-13-01\"}",
            "{\"name\":\"Anna\",\"birthdateFrom\":\"1970-01-01T00:00\"}", "{\"name\":\"Anna\",\"birthdateTo\":\"tomorrow\"}",
            "{\"name\":\"Anna\",\"birthdateFrom\":\"1990-01-02\",\"birthdateTo\":\"1990-01-01\"}"})
    void invalidFilterRequestsGive400AndCallNothing(String body) {
        search(body).then().statusCode(400).body("status", is(400));

        fake.verify(0, postRequestedFor(urlPathEqualTo(CONDITIONS)));
        fake.verify(0, postRequestedFor(urlPathEqualTo(PATIENTS)));
    }

    /** Authentication comes before validation: an invalid body still gets 401/403, never a hint via 400. */
    @Test
    void anInvalidBodyStillGets401Or403First() {
        given().contentType("application/json").body("{\"gender\":\"x\"}").when().post("/api/search/patients")
                .then().statusCode(401);
        given().cookie(TestTokens.COOKIE, TestTokens.user("PATIENT")).contentType("application/json")
                .body("{\"gender\":\"x\"}").when().post("/api/search/patients").then().statusCode(403);
    }

    @ParameterizedTest
    @ValueSource(strings = {"Patient/p-1", "https://fhir.example/fhir/Patient/p-1", "Patient/p-1/_history/3"})
    void patientReferencesInAllFormsCount(String reference) {
        conditionsAnswer(conditionsOf(reference));

        search("{\"condition\":\"diabetes\"}").then().statusCode(200);

        fake.verify(postRequestedFor(urlPathEqualTo(PATIENTS)).withFormParam("_id", equalTo("p-1")));
    }

    @ParameterizedTest
    @ValueSource(strings = {"Group/p-1", "Group/Patient/p-1", "https://x/Patient/p-9/Patient/p-1", "Patient/",
            "urn:uuid:p-1", "Patient/p-1?x=1"})
    void otherReferencesNeverCount(String reference) {
        conditionsAnswer(conditionsOf(reference));

        search("{\"condition\":\"diabetes\"}").then().statusCode(200).body("items", empty());

        fake.verify(0, postRequestedFor(urlPathEqualTo(PATIENTS)));
    }

    @ParameterizedTest
    @ValueSource(strings = {"Type 2 diabetes", "Diabetes mellitus typ 2", "Fetma", "Alzheimer's", "COVID-19"})
    void conditionTextsWithDigitsAndPunctuationAreAccepted(String condition) {
        conditionsAnswer(EMPTY_BUNDLE);

        search("{\"condition\":\"" + condition + "\"}").then().statusCode(200);

        fake.verify(postRequestedFor(urlPathEqualTo(CONDITIONS)).withFormParam("code:text", equalTo(condition)));
    }

    @Test
    void conditionSearchTimeoutGives504() {
        fake.stubFor(post(urlPathEqualTo(CONDITIONS)).willReturn(aResponse().withStatus(200)
                .withHeader("Content-Type", FHIR_JSON).withBody(EMPTY_BUNDLE)
                .withFixedDelay(FakeFhirServer.READ_TIMEOUT_MS + 1000)));

        search("{\"condition\":\"diabetes\"}").then().statusCode(504);
        fake.verify(0, postRequestedFor(urlPathEqualTo(PATIENTS)));
    }

    @Test
    void aBrokenConditionAnswerGives502() {
        conditionsAnswer("{\"resourceType\":\"OperationOutcome\"}");

        search("{\"condition\":\"diabetes\"}").then().statusCode(502);
    }
}
