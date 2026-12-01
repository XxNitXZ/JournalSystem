package com.medinexus.medicore;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.boot.test.context.SpringBootTest;

@SpringBootTest
// Never against medinexus_db or any other database: only the local test database (NIT-334).
@EnabledIfEnvironmentVariable(named = "DB_URL", matches = "jdbc:postgresql://(localhost|127\\.0\\.0\\.1):5432/medinexus_test")
class MediNexusApplicationTests {

    @Test
    void contextLoads() {
    }

}
