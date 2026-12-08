package com.medinexus.medicore.search.api;

import static com.github.tomakehurst.wiremock.client.WireMock.aResponse;
import static com.github.tomakehurst.wiremock.client.WireMock.equalTo;
import static com.github.tomakehurst.wiremock.client.WireMock.get;
import static com.github.tomakehurst.wiremock.client.WireMock.getRequestedFor;
import static com.github.tomakehurst.wiremock.client.WireMock.urlPathEqualTo;
import static io.restassured.RestAssured.given;
import static org.hamcrest.Matchers.contains;
import static org.hamcrest.Matchers.empty;
import static org.hamcrest.Matchers.is;
import static org.hamcrest.Matchers.not;
import static org.hamcrest.Matchers.containsString;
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

/** GET /api/search/practitioners against a fake FHIR server (US-05.01, task 2). */
@QuarkusTest
@QuarkusTestResource(FakeFhirServer.class)
class PractitionerSearchTest {

    private static final String FHIR_JSON = "application/fhir+json;charset=UTF-8";

    WireMockServer fhir;

    /** Every search request is sent as a signed-in doctor; authentication itself is tested in AuthenticationTest. */
    private static RequestSpecification asDoctor() {
        return given().cookie(TestTokens.COOKIE, TestTokens.user("DOCTOR"));
    }

    @BeforeEach
    void reset() {
        fhir.resetAll();
    }

    private void fhirAnswers(String bundleJson) {
        fhir.stubFor(get(urlPathEqualTo("/fhir/Practitioner"))
                .willReturn(aResponse().withStatus(200).withHeader("Content-Type", FHIR_JSON).withBody(bundleJson)));
    }

    @Test
    void returnsPractitionersWithDisplayNamesAndPaging() {
        fhirAnswers("""
                {"resourceType":"Bundle","type":"searchset",
                 "link":[{"relation":"self","url":"x"},{"relation":"next","url":"y"}],
                 "entry":[
                  {"resource":{"resourceType":"Practitioner","id":"9237",
                     "name":[{"use":"usual","given":["Annie"],"family":"M"},
                             {"use":"official","given":["Ana","Lucia"],"family":"Martinez"}]},
                   "search":{"mode":"match"}},
                  {"resource":{"resourceType":"Practitioner","id":"9512","name":[{"text":"Dr. Andersson"}]}},
                  {"resource":{"resourceType":"OperationOutcome","id":"x"},"search":{"mode":"outcome"}}
                 ]}""");

        asDoctor().queryParam("name", "an")
                .when().get("/api/search/practitioners")
                .then().statusCode(200)
                .body("items.id", contains("9237", "9512"))
                .body("items.name", contains("Ana Lucia Martinez", "Dr. Andersson"))
                .body("limit", is(20)).body("offset", is(0)).body("hasMore", is(true));

        fhir.verify(getRequestedFor(urlPathEqualTo("/fhir/Practitioner"))
                .withQueryParam("name", equalTo("an"))
                .withQueryParam("_count", equalTo("20"))
                .withQueryParam("_offset", equalTo("0"))
                .withQueryParam("_sort", equalTo("family,given,_id"))
                .withQueryParam("_elements", equalTo("name")));
    }

    @Test
    void aFullNameIsSentAsOneNameParameterPerWord() {
        fhirAnswers("""
                {"resourceType":"Bundle","type":"searchset"}""");

        asDoctor().queryParam("name", "Ana Martinez").when().get("/api/search/practitioners").then().statusCode(200);

        fhir.verify(getRequestedFor(urlPathEqualTo("/fhir/Practitioner"))
                .withQueryParam("name", equalTo("Ana")).withQueryParam("name", equalTo("Martinez")));
    }

    @Test
    void emptyResultIsAnEmptyPage() {
        fhirAnswers("""
                {"resourceType":"Bundle","type":"searchset","total":0,"link":[{"relation":"self","url":"x"}]}""");

        asDoctor().queryParam("name", "Zyxw")
                .when().get("/api/search/practitioners")
                .then().statusCode(200).body("items", empty()).body("hasMore", is(false));
    }

    @Test
    void forwardsLimitAndOffset() {
        fhirAnswers("""
                {"resourceType":"Bundle","type":"searchset"}""");

        asDoctor().queryParam("name", "Ana").queryParam("limit", 5).queryParam("offset", 10)
                .when().get("/api/search/practitioners")
                .then().statusCode(200).body("limit", is(5)).body("offset", is(10));

        fhir.verify(getRequestedFor(urlPathEqualTo("/fhir/Practitioner"))
                .withQueryParam("name", equalTo("Ana"))
                .withQueryParam("_count", equalTo("5"))
                .withQueryParam("_offset", equalTo("10")));
    }

    @ParameterizedTest
    @ValueSource(strings = {"name=a", "name=R2D2", "name=<script>", "limit=5", "name=Ana&limit=0",
            "name=Ana&limit=51", "name=Ana&offset=-1", "name=Ana&limit=abc",
            "name=%20%20", "name=%20a%20", "name=%20Ana", "name=Ana-", "name="})
    void invalidParametersGive400WithoutEchoingThem(String query) {
        asDoctor().when().get("/api/search/practitioners?" + query)
                .then().statusCode(400)
                .body("status", is(400)).body("error", is("Bad Request"))
                .body("message", is("The request is invalid.")).body("code", nullValue())
                .body(not(containsString("R2D2"))).body(not(containsString("script")));

        fhir.verify(0, getRequestedFor(urlPathEqualTo("/fhir/Practitioner")));
    }

    @Test
    void fhirServerErrorGives502() {
        fhir.stubFor(get(urlPathEqualTo("/fhir/Practitioner")).willReturn(aResponse().withStatus(500)));

        asDoctor().queryParam("name", "Ana").when().get("/api/search/practitioners")
                .then().statusCode(502).body("status", is(502))
                .body("message", is("A service MediCore depends on gave an invalid response."));
    }

    @Test
    void fhirClientErrorAlsoGives502NotItsOwnStatus() {
        fhir.stubFor(get(urlPathEqualTo("/fhir/Practitioner")).willReturn(aResponse().withStatus(404)));

        asDoctor().queryParam("name", "Ana").when().get("/api/search/practitioners").then().statusCode(502);
    }

    @Test
    void notASearchResultGives502() {
        fhirAnswers("""
                {"resourceType":"OperationOutcome"}""");

        asDoctor().queryParam("name", "Ana").when().get("/api/search/practitioners").then().statusCode(502);
    }

    @Test
    void brokenJsonGives502() {
        fhirAnswers("{not json");

        asDoctor().queryParam("name", "Ana").when().get("/api/search/practitioners").then().statusCode(502);
    }

    @Test
    void emptyBodyGives502() {
        fhir.stubFor(get(urlPathEqualTo("/fhir/Practitioner"))
                .willReturn(aResponse().withStatus(200).withHeader("Content-Type", FHIR_JSON)));

        asDoctor().queryParam("name", "Ana").when().get("/api/search/practitioners").then().statusCode(502);
    }

    /** FHIR or a proxy in front of it saying 502/503 means FHIR is unavailable. */
    @ParameterizedTest
    @ValueSource(ints = {502, 503})
    void fhirGatewayErrorsGive503(int fhirStatus) {
        fhir.stubFor(get(urlPathEqualTo("/fhir/Practitioner")).willReturn(aResponse().withStatus(fhirStatus)));

        asDoctor().queryParam("name", "Ana").when().get("/api/search/practitioners")
                .then().statusCode(503).body("status", is(503));
    }

    @Test
    void fhirGatewayTimeoutGives504() {
        fhir.stubFor(get(urlPathEqualTo("/fhir/Practitioner")).willReturn(aResponse().withStatus(504)));

        asDoctor().queryParam("name", "Ana").when().get("/api/search/practitioners")
                .then().statusCode(504).body("status", is(504));
    }

    /** NIT-351/352: a FHIR timeout gives 504. */
    @Test
    void fhirTimeoutGives504() {
        fhir.stubFor(get(urlPathEqualTo("/fhir/Practitioner")).willReturn(aResponse().withStatus(200)
                .withHeader("Content-Type", FHIR_JSON).withBody("{\"resourceType\":\"Bundle\",\"type\":\"searchset\"}")
                .withFixedDelay(FakeFhirServer.READ_TIMEOUT_MS + 1000)));

        asDoctor().queryParam("name", "Ana").when().get("/api/search/practitioners")
                .then().statusCode(504).body("status", is(504));
    }

    @Test
    void unknownPathGives404InTheCommonFormat() {
        asDoctor().when().get("/api/search/nothing-here")
                .then().statusCode(404).body("status", is(404)).body("error", is("Not Found"));
    }
}
