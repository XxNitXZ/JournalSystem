# NIT-369 clinical: a doctor reads a patient's record and adds an encounter, a note, a diagnosis and an observation.
# Writes go to the demo patient (patient_email's record) and are marked "Hurl test"; k8s/reset.sh --data clears them.

# The patient's FHIR id, read as the patient.
GET {{base_url}}/api/patients/me
Authorization: Bearer {{patient_token}}
HTTP 200
[Captures]
patient_id: jsonpath "$.id"

# From here on, the doctor.
GET {{base_url}}/api/patients/{{patient_id}}
Authorization: Bearer {{doctor_token}}
HTTP 200
[Asserts]
jsonpath "$.id" == "{{patient_id}}"
jsonpath "$.email" == "{{patient_email}}"

# An id that is not in FHIR -> 404.
GET {{base_url}}/api/patients/hurl-no-such-patient
Authorization: Bearer {{doctor_token}}
HTTP 404
[Asserts]
jsonpath "$.status" == 404

GET {{base_url}}/api/practitioners
Authorization: Bearer {{doctor_token}}
HTTP 200
[Captures]
practitioner_id: jsonpath "$[?(@.own == true)].id"

GET {{base_url}}/api/organizations
Authorization: Bearer {{doctor_token}}
HTTP 200
[Asserts]
jsonpath "$" isCollection

# --- Encounter ---
POST {{base_url}}/api/patients/{{patient_id}}/encounters
Authorization: Bearer {{doctor_token}}
{}
HTTP 400
[Asserts]
jsonpath "$.code" == "START_TIME_INVALID"

POST {{base_url}}/api/patients/{{patient_id}}/encounters
Authorization: Bearer {{doctor_token}}
{
  "startTime": "2026-12-01T09:00:00+01:00",
  "practitionerId": "{{practitioner_id}}",
  "type": "CONSULTATION"
}
HTTP 201
[Captures]
encounter_id: jsonpath "$.id"
[Asserts]
jsonpath "$.type" == "Consultation"
jsonpath "$.status" == "finished"
jsonpath "$.start" == "2026-12-01T09:00:00+01:00"

GET {{base_url}}/api/patients/{{patient_id}}/encounters
Authorization: Bearer {{doctor_token}}
[Options]
# HAPI FHIR serves a repeated search from its cache for up to ~60 s, so a new resource can take that long to be
# listed (patient-record.hurl runs the same searches in parallel). Retry until it shows up.
retry: 75
retry-interval: 1000
HTTP 200
[Asserts]
jsonpath "$.encounters[?(@.id == '{{encounter_id}}')]" exists

# --- Clinical note ---
POST {{base_url}}/api/patients/{{patient_id}}/notes
Authorization: Bearer {{doctor_token}}
{}
HTTP 400
[Asserts]
jsonpath "$.code" == "ENCOUNTER_REQUIRED"

POST {{base_url}}/api/patients/{{patient_id}}/notes
Authorization: Bearer {{doctor_token}}
{
  "encounterId": "{{encounter_id}}",
  "content": "Hurl test note"
}
HTTP 201
[Captures]
note_id: jsonpath "$.id"
[Asserts]
jsonpath "$.content" == "Hurl test note"
jsonpath "$.encounter.id" == "{{encounter_id}}"

GET {{base_url}}/api/patients/{{patient_id}}/notes
Authorization: Bearer {{doctor_token}}
[Options]
# HAPI FHIR serves a repeated search from its cache for up to ~60 s, so a new resource can take that long to be
# listed (patient-record.hurl runs the same searches in parallel). Retry until it shows up.
retry: 75
retry-interval: 1000
HTTP 200
[Asserts]
jsonpath "$[?(@.id == '{{note_id}}')]" exists

# --- Diagnosis (Condition) ---
POST {{base_url}}/api/patients/{{patient_id}}/conditions
Authorization: Bearer {{doctor_token}}
{}
HTTP 400
[Asserts]
jsonpath "$.code" == "DIAGNOSIS_REQUIRED"

POST {{base_url}}/api/patients/{{patient_id}}/conditions
Authorization: Bearer {{doctor_token}}
{
  "diagnosis": "Hurl test diagnosis",
  "encounterId": "{{encounter_id}}"
}
HTTP 201
[Captures]
condition_id: jsonpath "$.id"
[Asserts]
jsonpath "$.diagnosis" == "Hurl test diagnosis"
jsonpath "$.clinicalStatus" == "active"
jsonpath "$.verificationStatus" == "confirmed"

GET {{base_url}}/api/patients/{{patient_id}}/conditions
Authorization: Bearer {{doctor_token}}
[Options]
# HAPI FHIR serves a repeated search from its cache for up to ~60 s, so a new resource can take that long to be
# listed (patient-record.hurl runs the same searches in parallel). Retry until it shows up.
retry: 75
retry-interval: 1000
HTTP 200
[Asserts]
jsonpath "$[?(@.id == '{{condition_id}}')]" exists

# --- Observation ---
# No value -> 400.
POST {{base_url}}/api/patients/{{patient_id}}/observations
Authorization: Bearer {{doctor_token}}
{
  "status": "FINAL",
  "code": { "text": "Hurl test heart rate" },
  "effectiveDateTime": "2026-12-01T09:00:00+01:00"
}
HTTP 400

POST {{base_url}}/api/patients/{{patient_id}}/observations
Authorization: Bearer {{doctor_token}}
{
  "status": "FINAL",
  "code": { "text": "Hurl test heart rate" },
  "effectiveDateTime": "2026-12-01T09:00:00+01:00",
  "valueQuantity": { "value": 72, "unit": "/min" }
}
HTTP 201
[Captures]
observation_id: jsonpath "$.id"
[Asserts]
jsonpath "$.status" == "final"
jsonpath "$.code.text" == "Hurl test heart rate"
jsonpath "$.value.data.value" == 72

GET {{base_url}}/api/patients/{{patient_id}}/observations
Authorization: Bearer {{doctor_token}}
[Options]
# HAPI FHIR serves a repeated search from its cache for up to ~60 s, so a new resource can take that long to be
# listed (patient-record.hurl runs the same searches in parallel). Retry until it shows up.
retry: 75
retry-interval: 1000
HTTP 200
[Asserts]
jsonpath "$.observations[?(@.id == '{{observation_id}}')]" exists

# A doctor has no own patient record.
GET {{base_url}}/api/patients/me
Authorization: Bearer {{doctor_token}}
HTTP 403
