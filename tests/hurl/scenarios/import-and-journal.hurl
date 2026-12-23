# NIT-371 scenario: a doctor imports a new patient into MediCore, adds an encounter and a diagnosis, and reads them
# back in the patient's journal. Each run creates a fresh synthetic Patient on the KTH HAPI server (a shared test
# server, so nothing is cleaned up there); its MediCore registry entry is removed by k8s/reset.sh --data.

# 1. A synthetic Patient that MediCore has never seen, created directly on the FHIR server.
POST {{fhir_base_url}}/Patient
Content-Type: application/fhir+json
{
  "resourceType": "Patient",
  "name": [{ "use": "official", "family": "Scenario", "given": ["Hurl"] }],
  "gender": "other",
  "birthDate": "1990-01-01"
}
HTTP 201
[Captures]
new_patient_id: jsonpath "$.id"

# 2. The doctor signs in.
GET {{base_url}}/api/auth/me
Authorization: Bearer {{doctor_token}}
HTTP 200
[Asserts]
jsonpath "$.role" == "DOCTOR"

# 3. Not in MediCore yet: the record can't be read, and the import search shows it as not registered.
GET {{base_url}}/api/patients/{{new_patient_id}}
Authorization: Bearer {{doctor_token}}
HTTP 404

POST {{base_url}}/api/patients/import/search
Authorization: Bearer {{doctor_token}}
[Options]
# In case the FHIR server needs a moment before the new Patient is found.
retry: 10
retry-interval: 1000
{
  "mode": "ID",
  "value": "{{new_patient_id}}"
}
HTTP 200
[Asserts]
jsonpath "$..[?(@.id == '{{new_patient_id}}')].registered" == false
jsonpath "$..[?(@.id == '{{new_patient_id}}')].importable" == true

# 4. Import.
POST {{base_url}}/api/patients/import
Authorization: Bearer {{doctor_token}}
{
  "fhirPatientId": "{{new_patient_id}}"
}
HTTP 201
[Asserts]
header "Location" == "/api/patients/{{new_patient_id}}"
jsonpath "$.id" == "{{new_patient_id}}"
jsonpath "$.registered" == true

# A second import of the same patient is refused.
POST {{base_url}}/api/patients/import
Authorization: Bearer {{doctor_token}}
{
  "fhirPatientId": "{{new_patient_id}}"
}
HTTP 409
[Asserts]
jsonpath "$.code" == "ALREADY_REGISTERED"

# Now MediCore knows the patient.
GET {{base_url}}/api/patients/{{new_patient_id}}
Authorization: Bearer {{doctor_token}}
HTTP 200
[Asserts]
jsonpath "$.id" == "{{new_patient_id}}"
jsonpath "$.birthDate" == "1990-01-01"

# 5. An encounter with the doctor's own practitioner, then a diagnosis made at that encounter.
GET {{base_url}}/api/practitioners
Authorization: Bearer {{doctor_token}}
HTTP 200
[Captures]
practitioner_id: jsonpath "$[?(@.own == true)].id"

POST {{base_url}}/api/patients/{{new_patient_id}}/encounters
Authorization: Bearer {{doctor_token}}
{
  "startTime": "2026-12-01T10:30:00+01:00",
  "practitionerId": "{{practitioner_id}}",
  "type": "CHECK_UP"
}
HTTP 201
[Captures]
encounter_id: jsonpath "$.id"

POST {{base_url}}/api/patients/{{new_patient_id}}/conditions
Authorization: Bearer {{doctor_token}}
{
  "diagnosis": "Hurl scenario diagnosis",
  "encounterId": "{{encounter_id}}"
}
HTTP 201
[Captures]
condition_id: jsonpath "$.id"

# 6. The journal shows both, linked to each other.
GET {{base_url}}/api/patients/{{new_patient_id}}/encounters
Authorization: Bearer {{doctor_token}}
[Options]
# HAPI can answer a just-repeated search from its cache for up to ~60 s (see clinical/doctor-record.hurl).
retry: 75
retry-interval: 1000
HTTP 200
[Asserts]
jsonpath "$.encounters" count == 1
jsonpath "$.encounters[0].id" == "{{encounter_id}}"
jsonpath "$.encounters[0].type" == "Encounter for check up"
jsonpath "$.encounters[0].start" == "2026-12-01T10:30:00+01:00"

GET {{base_url}}/api/patients/{{new_patient_id}}/conditions
Authorization: Bearer {{doctor_token}}
[Options]
retry: 75
retry-interval: 1000
HTTP 200
[Asserts]
jsonpath "$" count == 1
jsonpath "$[0].id" == "{{condition_id}}"
jsonpath "$[0].diagnosis" == "Hurl scenario diagnosis"
jsonpath "$[0].encounter.id" == "{{encounter_id}}"
jsonpath "$[0].recorder" isString
