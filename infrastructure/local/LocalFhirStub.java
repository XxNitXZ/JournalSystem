import java.nio.file.Files;
import java.nio.file.Path;

import org.hl7.fhir.r4.model.DateType;
import org.hl7.fhir.r4.model.Enumerations;
import org.hl7.fhir.r4.model.Organization;
import org.hl7.fhir.r4.model.Patient;
import org.hl7.fhir.r4.model.Practitioner;

import com.medinexus.medicore.fhir.support.LocalFhirServer;
import com.medinexus.medicore.patient.validation.Personnummer;

/**
 * A local, in-memory FHIR server for running the services against the test database (start-services.ps1 -Fhir local),
 * so that synthetic test data never reaches the shared KTH FHIR server. It is Clinical's own test helper
 * (services/clinical/src/test/.../LocalFhirServer), seeded with one synthetic Practitioner, one active Organization and
 * one Patient that is not registered in MediCore (for import). Everything is lost when it stops.
 *
 * <p>Arguments: the file to write the base URL to, and a file whose creation stops the server.
 */
public class LocalFhirStub {

    public static void main(String[] args) throws Exception {
        LocalFhirServer fhir = LocalFhirServer.start();
        Practitioner practitioner = new Practitioner();
        practitioner.setId("syn-local-prac");
        practitioner.setActive(true);
        practitioner.addName().setFamily("Behandlare").addGiven("Syntetisk");
        fhir.seed(practitioner);
        // An active care unit, so that the Organization choice for an Encounter can be tried (NIT-339).
        Organization organization = new Organization();
        organization.setId("syn-local-org");
        organization.setActive(true);
        organization.setName("Syntetisk vårdcentral");
        fhir.seed(organization);
        // A Patient that exists on the FHIR server but is not registered in MediCore, so that import can be tried.
        Patient patient = new Patient();
        patient.setId("syn-local-import");
        patient.addIdentifier().setSystem(Personnummer.SYSTEM).setValue("197001019876");
        patient.addName().setFamily("Importsson").addGiven("Syntetisk");
        patient.setGender(Enumerations.AdministrativeGender.FEMALE);
        patient.setBirthDateElement(new DateType("1970-01-01"));
        fhir.seed(patient);
        Files.writeString(Path.of(args[0]), fhir.baseUrl());
        Path stop = Path.of(args[1]);
        while (!Files.exists(stop)) {
            Thread.sleep(300);
        }
        fhir.close();
    }
}
