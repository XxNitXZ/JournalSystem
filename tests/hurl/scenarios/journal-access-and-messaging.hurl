# NIT-373 scenario A: a new patient asks for access to their journal, a doctor approves it (staff may not), the patient
# reads their own journal, messages the doctor and sees the doctor's reply.
# Each run needs a patient whose access can still change, so the runner generates a fresh account (scenario_email,
# scenario_password, scenario_personnummer) and this file creates the matching synthetic Patient on the KTH HAPI
# server. Each run leaves that Patient, the account and two messages behind (synthetic test data).

# 1. A FHIR Patient with the new personnummer, created directly on the FHIR server ...
POST {{fhir_base_url}}/Patient
Content-Type: application/fhir+json
{
  "resourceType": "Patient",
  "identifier": [{ "system": "http://electronichealth.se/identifier/personnummer", "value": "{{scenario_personnummer_fhir}}" }],
  "name": [{ "use": "official", "family": "Accesstest", "given": ["Hurl"] }],
  "gender": "other",
  "birthDate": "{{scenario_birth_date}}"
}
HTTP 201
[Captures]
record_id: jsonpath "$.id"

# 2. ... that staff imports into MediCore.
POST {{base_url}}/api/auth/login
{
  "email": "{{staff_email}}",
  "password": "{{staff_password}}"
}
HTTP 200

POST {{base_url}}/api/patients/import
{
  "fhirPatientId": "{{record_id}}"
}
HTTP 201
[Asserts]
jsonpath "$.id" == "{{record_id}}"

# 3. A new patient account with the same personnummer.
POST {{base_url}}/api/auth/logout
HTTP 204

POST {{base_url}}/api/auth/register
{
  "email": "{{scenario_email}}",
  "password": "{{scenario_password}}",
  "role": "PATIENT",
  "givenName": "Hurl",
  "familyName": "Accesstest",
  "personnummer": "{{scenario_personnummer}}"
}
HTTP 201
[Captures]
patient_user_id: jsonpath "$.id"

POST {{base_url}}/api/auth/login
{
  "email": "{{scenario_email}}",
  "password": "{{scenario_password}}"
}
HTTP 200
[Asserts]
jsonpath "$.role" == "PATIENT"

# Not linked yet: no journal.
GET {{base_url}}/api/journal-access/me
HTTP 200
[Asserts]
jsonpath "$.status" == "NONE"

GET {{base_url}}/api/patients/me
HTTP 404
[Asserts]
jsonpath "$.code" == "RECORD_NOT_LINKED"

# 4. The patient asks for access. MediCore holds a record with this personnummer, so a doctor can review it at once.
POST {{base_url}}/api/journal-access/me/request
HTTP 200
[Asserts]
jsonpath "$.status" == "PENDING"

# 5. The doctor finds the request ...
POST {{base_url}}/api/auth/login
{
  "email": "{{doctor_email}}",
  "password": "{{doctor_password}}"
}
HTTP 200
[Captures]
doctor_user_id: jsonpath "$.id"

GET {{base_url}}/api/journal-access-requests
HTTP 200
[Captures]
request_id: jsonpath "$[?(@.email == '{{scenario_email}}')].id"
[Asserts]
jsonpath "$[?(@.email == '{{scenario_email}}')].status" == "PENDING"

# ... staff may not decide it ...
POST {{base_url}}/api/auth/login
{
  "email": "{{staff_email}}",
  "password": "{{staff_password}}"
}
HTTP 200

POST {{base_url}}/api/journal-access-requests/{{request_id}}/approve
HTTP 403

# ... the doctor approves it.
POST {{base_url}}/api/auth/login
{
  "email": "{{doctor_email}}",
  "password": "{{doctor_password}}"
}
HTTP 200

POST {{base_url}}/api/journal-access-requests/{{request_id}}/approve
HTTP 200
[Asserts]
jsonpath "$.status" == "APPROVED"

# 6. The patient now reads their own journal.
POST {{base_url}}/api/auth/login
{
  "email": "{{scenario_email}}",
  "password": "{{scenario_password}}"
}
HTTP 200

GET {{base_url}}/api/journal-access/me
HTTP 200
[Asserts]
jsonpath "$.status" == "APPROVED"

GET {{base_url}}/api/patients/me
HTTP 200
[Asserts]
jsonpath "$.id" == "{{record_id}}"
jsonpath "$.birthDate" == "{{scenario_birth_date}}"

GET {{base_url}}/api/patients/me/encounters
HTTP 200
[Asserts]
jsonpath "$.encounters" isCollection

# 7. The patient messages the doctor ...
POST {{base_url}}/api/messages
{
  "recipientId": {{doctor_user_id}},
  "content": "Hurl scenario: question for the doctor"
}
HTTP 201
[Captures]
question_id: jsonpath "$.id"

# ... the doctor sees it in the inbox and replies ...
POST {{base_url}}/api/auth/login
{
  "email": "{{doctor_email}}",
  "password": "{{doctor_password}}"
}
HTTP 200

GET {{base_url}}/api/messages/inbox
HTTP 200
[Asserts]
jsonpath "$[?(@.patientId == {{patient_user_id}})].messageCount" == 1

GET {{base_url}}/api/messages/inbox/{{patient_user_id}}
HTTP 200
[Asserts]
jsonpath "$" count == 1
jsonpath "$[0].id" == {{question_id}}
jsonpath "$[0].content" == "Hurl scenario: question for the doctor"

POST {{base_url}}/api/messages/inbox/{{patient_user_id}}/reply
{
  "content": "Hurl scenario: the doctor's answer"
}
HTTP 201
[Captures]
reply_id: jsonpath "$.id"

# ... and the patient sees the reply in the conversation, after the question.
POST {{base_url}}/api/auth/login
{
  "email": "{{scenario_email}}",
  "password": "{{scenario_password}}"
}
HTTP 200

GET {{base_url}}/api/messages/conversations/{{doctor_user_id}}
HTTP 200
[Asserts]
jsonpath "$" count == 2
jsonpath "$[0].id" == {{question_id}}
jsonpath "$[1].id" == {{reply_id}}
jsonpath "$[1].senderId" == {{doctor_user_id}}
jsonpath "$[1].content" == "Hurl scenario: the doctor's answer"
