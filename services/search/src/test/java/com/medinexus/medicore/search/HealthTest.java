package com.medinexus.medicore.search;

import static io.restassured.RestAssured.given;
import static org.hamcrest.Matchers.containsString;
import static org.hamcrest.Matchers.equalTo;
import static org.hamcrest.Matchers.not;

import org.junit.jupiter.api.Test;

import io.quarkus.test.junit.QuarkusTest;

/** The service starts and answers the health checks that the Kubernetes probes will call (US-05.01, task 1). */
@QuarkusTest
class HealthTest {

    @Test
    void livenessIsUp() {
        given().when().get("/q/health/live").then().statusCode(200).body("status", equalTo("UP"));
    }

    @Test
    void readinessIsUp() {
        given().when().get("/q/health/ready").then().statusCode(200).body("status", equalTo("UP"));
    }

    @Test
    void openApiDocumentIsServed() {
        given().when().get("/q/openapi?format=json").then().statusCode(200)
                .body("info.title", equalTo("MediCore Search API"));
    }

    /** Swagger UI checks patterns with a JavaScript RegExp without the `u` flag, where \p{L} matches nothing useful. */
    @Test
    void openApiPatternsWorkInTheBrowser() {
        given().when().get("/q/openapi?format=json").then().statusCode(200)
                .body(not(containsString("\\\\p{")));
    }
}
