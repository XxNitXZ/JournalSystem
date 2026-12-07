package com.medinexus.medicore.search.api;

import static com.github.tomakehurst.wiremock.client.WireMock.absent;
import static com.github.tomakehurst.wiremock.client.WireMock.aResponse;
import static com.github.tomakehurst.wiremock.client.WireMock.equalTo;
import static com.github.tomakehurst.wiremock.client.WireMock.get;
import static com.github.tomakehurst.wiremock.client.WireMock.getRequestedFor;
import static com.github.tomakehurst.wiremock.client.WireMock.matching;
import static com.github.tomakehurst.wiremock.client.WireMock.post;
import static com.github.tomakehurst.wiremock.client.WireMock.postRequestedFor;
import static com.github.tomakehurst.wiremock.client.WireMock.urlPathEqualTo;
import static io.restassured.RestAssured.given;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.hamcrest.Matchers.contains;
import static org.hamcrest.Matchers.containsString;
import static org.hamcrest.Matchers.empty;
import static org.hamcrest.Matchers.is;
import static org.hamcrest.Matchers.not;
import static org.hamcrest.Matchers.nullValue;

import java.nio.charset.StandardCharsets;
import java.util.Base64;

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
import io.restassured.specification.RequestSpecification;

/** POST /api/search/patients (NIT-353) against fake FHIR and fake Clinical (C5). */
@QuarkusTest
@QuarkusTestResource(FakeFhirServer.class)
class PatientSearchTest {

    private static final String FHIR_JSON = "application/fhir+json;charset=UTF-8";
    private static final String C5 = "/clinical/internal/patients/registered-ids";
    private static final String FHIR_SEARCH = "/fhir/Patient/_search";
    private static final String SYSTEM = "http://electronichealth.se/identifier/personnummer";

    WireMockServer fake;

    private static RequestSpecification asStaff() {
        return given().cookie(TestTokens.COOKIE, TestTokens.user("STAFF"));
    }

    private static io.restassured.response.Response search(RequestSpecification request, String jsonBody) {
        return request.contentType("application/json").body(jsonBody).when().post("/api/search/patients");
    }

    /** The personnummer must never be in a URL: the endpoint is POST only. */
    @Test
    void getIsNotAllowed() {
        asStaff().queryParam("identifier", "199001011234").when().get("/api/search/patients").then().statusCode(405);
        fake.verify(0, getRequestedFor(urlPathEqualTo(C5)));
    }

    @BeforeEach
    void reset() {
        fake.resetAll();
    }

    private void registered(String idsJson) {
        fake.stubFor(get(urlPathEqualTo(C5)).willReturn(aResponse().withStatus(200)
                .withHeader("Content-Type", "application/json").withBody("{\"ids\":" + idsJson + "}")));
    }

    private void fhirAnswers(String bundleJson) {
        fake.stubFor(post(urlPathEqualTo(FHIR_SEARCH))
                .willReturn(aResponse().withStatus(200).withHeader("Content-Type", FHIR_JSON).withBody(bundleJson)));
    }

    private static final String ANDERSSON = """
            {"resourceType":"Bundle","type":"searchset","link":[{"relation":"next","url":"x"}],
             "entry":[
              {"resource":{"resourceType":"Patient","id":"p-1","gender":"female","birthDate":"1978-06-03",
                 "name":[{"use":"official","given":["Anna"],"family":"Andersson"}],
                 "identifier":[{"system":"%1$s","value":"19780603-1234"},{"system":"%1$s","value":"197806031234"},
                               {"system":"urn:other","value":"x"}]}},
              {"resource":{"resourceType":"Patient","id":"p-2","name":[{"family":"Anderberg"}],
                 "identifier":[{"system":"%1$s","value":"199001011234"},{"system":"%1$s","value":"198001011234"}]}}
             ]}""".formatted(SYSTEM);

    @Test
    void partialNameFindsRegisteredPatients() {
        registered("[\"p-1\",\"p-2\",\"p-3\"]");
        fhirAnswers(ANDERSSON);

        search(asStaff(), "{\"name\":\"ander\"}")
                .then().statusCode(200)
                .body("items.id", contains("p-1", "p-2"))
                .body("items.name", contains("Anna Andersson", "Anderberg"))
                .body("items[0].birthDate", is("1978-06-03")).body("items[0].gender", is("female"))
                // both stored spellings are the same number → shown; two different numbers → not shown
                .body("items[0].personnummer", is("197806031234")).body("items[1].personnummer", nullValue())
                .body("hasMore", is(true)).body("limit", is(20)).body("offset", is(0));

        fake.verify(postRequestedFor(urlPathEqualTo(FHIR_SEARCH))
                .withHeader("Content-Type", containing("application/x-www-form-urlencoded"))
                .withFormParam("_id", equalTo("p-1,p-2,p-3"))
                .withFormParam("name", equalTo("ander"))
                .withFormParam("identifier", absent())
                .withFormParam("_count", equalTo("20"))
                .withFormParam("_offset", equalTo("0"))
                .withFormParam("_sort", equalTo("family,given,birthdate,_id")));
    }

    /** "Maja Skog" must find given Maja + family Skog: one FHIR name value per word, all of which must match. */
    @Test
    void aFullNameIsSentAsOneNameParameterPerWord() {
        registered("[\"p-1\"]");
        fhirAnswers("{\"resourceType\":\"Bundle\",\"type\":\"searchset\"}");

        search(asStaff(), "{\"name\":\"Maja  Lovisa Skog\"}").then().statusCode(200);

        LoggedRequest call = fake.findAll(postRequestedFor(urlPathEqualTo(FHIR_SEARCH))).get(0);
        assertTrue(call.getBodyAsString().matches("(^|.*&)name=Maja&name=Lovisa&name=Skog(&.*|$)"), call.getBodyAsString());
    }

    @ParameterizedTest
    @ValueSource(strings = {"19900101-1234", "199001011234"})
    void personnummerSearchesBothStoredSpellings(String typed) {
        registered("[\"p-1\"]");
        fhirAnswers("{\"resourceType\":\"Bundle\",\"type\":\"searchset\"}");

        search(asStaff(), "{\"identifier\":\"" + typed + "\"}").then().statusCode(200);

        fake.verify(postRequestedFor(urlPathEqualTo(FHIR_SEARCH))
                .withFormParam("identifier", equalTo(SYSTEM + "|199001011234," + SYSTEM + "|19900101-1234"))
                .withFormParam("name", absent()));
    }

    @Test
    void nameAndPersonnummerTogetherNarrowTheSearch() {
        registered("[\"p-1\"]");
        fhirAnswers("{\"resourceType\":\"Bundle\",\"type\":\"searchset\"}");

        search(asStaff(), "{\"name\":\"Anna\",\"identifier\":\"199001011234\",\"limit\":5,\"offset\":10}")
                .then().statusCode(200).body("limit", is(5)).body("offset", is(10));

        fake.verify(postRequestedFor(urlPathEqualTo(FHIR_SEARCH))
                .withFormParam("name", equalTo("Anna"))
                .withFormParam("identifier", matching(".+199001011234.*"))
                .withFormParam("_count", equalTo("5")).withFormParam("_offset", equalTo("10")));
    }

    /** NIT-353: an empty query is 400, never every patient. Also bad values, a missing or broken body. */
    @ParameterizedTest
    @ValueSource(strings = {"{}", "{\"offset\":0}", "{\"name\":\"\"}", "{\"identifier\":\"\"}", "{\"name\":\"  \"}",
            "{\"name\":null,\"identifier\":null}", "{\"name\":\"Anna\",\"limit\":51}", "{\"name\":\"Anna\",\"limit\":0}",
            "{\"name\":\"Anna\",\"offset\":-1}", "{\"identifier\":\"19901301-1234\"}", "{\"identifier\":\"1990010112345\"}",
            "{\"identifier\":\"abcdefgh-1234\"}", "{\"identifier\":\"199001011234,1\"}", "{\"name\":\"a\"}",
            "{\"name\":\"R2D2\"}", "{\"limit\":\"abc\",\"name\":\"Anna\"}", "{not json", "", "null"})
    void emptyOrInvalidQueriesGive400AndCallNothing(String body) {
        search(asStaff(), body)
                .then().statusCode(400).body("status", is(400)).body(not(containsString("1990")));

        fake.verify(0, getRequestedFor(urlPathEqualTo(C5)));
        fake.verify(0, postRequestedFor(urlPathEqualTo(FHIR_SEARCH)));
    }

    @Test
    void noRegisteredPatientsMeansNoFhirCall() {
        registered("[]");

        search(asStaff(), "{\"name\":\"ander\"}")
                .then().statusCode(200).body("items", empty()).body("hasMore", is(false));

        fake.verify(0, postRequestedFor(urlPathEqualTo(FHIR_SEARCH)));
    }

    @Test
    void idsFromClinicalThatArentFhirIdsAreDropped() {
        registered("[\"p-1\",\"x,y\",\"a&name=b\",\"p-2\"]");
        fhirAnswers("{\"resourceType\":\"Bundle\",\"type\":\"searchset\"}");

        search(asStaff(), "{\"name\":\"ander\"}").then().statusCode(200);

        fake.verify(postRequestedFor(urlPathEqualTo(FHIR_SEARCH)).withFormParam("_id", equalTo("p-1,p-2")));
    }

    /** Clinical only accepts service tokens on /internal: Search must send one shaped like Spring's. */
    @Test
    void clinicalGetsAServiceToken() {
        registered("[]");

        search(asStaff(), "{\"name\":\"ander\"}").then().statusCode(200);

        LoggedRequest call = fake.findAll(getRequestedFor(urlPathEqualTo(C5))).get(0);
        String header = call.getHeader("Authorization");
        assertTrue(header != null && header.startsWith("Bearer "));
        String payload = new String(Base64.getUrlDecoder().decode(header.substring(7).split("\\.")[1]),
                StandardCharsets.UTF_8);
        for (String claim : new String[] {"\"iss\":\"medicore\"", "\"sub\":\"search\"", "\"typ\":\"service\"",
                "\"role\":\"SERVICE\"", "\"exp\":"}) {
            assertTrue(payload.contains(claim), claim);
        }
    }

    /** A 200 from Clinical without "ids" is a broken contract: 502, not "no results". */
    @ParameterizedTest
    @ValueSource(strings = {"{}", "{\"ids\":null}", "[]"})
    void clinicalAnswerWithoutIdsGives502(String body) {
        fake.stubFor(get(urlPathEqualTo(C5)).willReturn(aResponse().withStatus(200)
                .withHeader("Content-Type", "application/json").withBody(body)));

        search(asStaff(), "{\"name\":\"ander\"}").then().statusCode(502);
        fake.verify(0, postRequestedFor(urlPathEqualTo(FHIR_SEARCH)));
    }

    @Test
    void clinicalDownGives503() {
        fake.stubFor(get(urlPathEqualTo(C5)).willReturn(aResponse().withStatus(503)));

        search(asStaff(), "{\"name\":\"ander\"}").then().statusCode(503);
        fake.verify(0, postRequestedFor(urlPathEqualTo(FHIR_SEARCH)));
    }

    @Test
    void clinicalRefusingTheTokenGives502() {
        fake.stubFor(get(urlPathEqualTo(C5)).willReturn(aResponse().withStatus(403)));

        search(asStaff(), "{\"name\":\"ander\"}").then().statusCode(502);
    }

    @Test
    void clinicalTimeoutGives504() {
        fake.stubFor(get(urlPathEqualTo(C5)).willReturn(aResponse().withStatus(200)
                .withHeader("Content-Type", "application/json").withBody("{\"ids\":[]}")
                .withFixedDelay(FakeFhirServer.READ_TIMEOUT_MS + 1000)));

        search(asStaff(), "{\"name\":\"ander\"}").then().statusCode(504);
    }

    @Test
    void fhirTimeoutGives504() {
        registered("[\"p-1\"]");
        fake.stubFor(post(urlPathEqualTo(FHIR_SEARCH)).willReturn(aResponse().withStatus(200)
                .withHeader("Content-Type", FHIR_JSON).withBody("{\"resourceType\":\"Bundle\",\"type\":\"searchset\"}")
                .withFixedDelay(FakeFhirServer.READ_TIMEOUT_MS + 1000)));

        search(asStaff(), "{\"name\":\"ander\"}").then().statusCode(504);
    }

    @Test
    void fhirErrorGives502() {
        registered("[\"p-1\"]");
        fake.stubFor(post(urlPathEqualTo(FHIR_SEARCH)).willReturn(aResponse().withStatus(400)));

        search(asStaff(), "{\"name\":\"ander\"}").then().statusCode(502);
    }

    @Test
    void patientsMayNotSearchPatients() {
        search(given().cookie(TestTokens.COOKIE, TestTokens.user("PATIENT")), "{\"name\":\"ander\"}")
                .then().statusCode(403);
        fake.verify(0, getRequestedFor(urlPathEqualTo(C5)));
    }

    private static com.github.tomakehurst.wiremock.matching.StringValuePattern containing(String text) {
        return com.github.tomakehurst.wiremock.client.WireMock.containing(text);
    }
}
