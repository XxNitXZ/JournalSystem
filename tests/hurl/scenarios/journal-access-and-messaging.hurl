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
POST {{base_url}}/api/patients/import
Authorization: Bearer {{staff_token}}
{
  "fhirPatientId": "{{record_id}}"
}
HTTP 201
[Asserts]
jsonpath "$.id" == "{{record_id}}"

# 3. A new patient account with the same personnummer.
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

# The new patient signs in on Keycloak's page (the flow is explained in identity/login.hurl).
GET {{keycloak_url}}/realms/medicore/protocol/openid-connect/auth
[Query]
client_id: mediportal
redirect_uri: {{base_url}}/login
response_type: code
scope: openid
code_challenge: {{pkce_challenge}}
code_challenge_method: S256
HTTP 200
[Captures]
login_form: xpath "string(//form[@id='kc-form-login']/@action)"

POST {{login_form}}
[Form]
username: {{scenario_email}}
password: {{scenario_password}}
HTTP 302
[Captures]
login_code: header "Location" regex "[?&]code=([^&]+)" redact

POST {{keycloak_url}}/realms/medicore/protocol/openid-connect/token
[Form]
grant_type: authorization_code
client_id: mediportal
redirect_uri: {{base_url}}/login
code: {{login_code}}
code_verifier: {{pkce_verifier}}
HTTP 200
[Captures]
scenario_token: jsonpath "$.access_token" redact
scenario_refresh: jsonpath "$.refresh_token" redact

GET {{base_url}}/api/auth/me
Authorization: Bearer {{scenario_token}}
HTTP 200
[Asserts]
jsonpath "$.role" == "PATIENT"

# Not linked yet: no journal.
GET {{base_url}}/api/journal-access/me
Authorization: Bearer {{scenario_token}}
HTTP 200
[Asserts]
jsonpath "$.status" == "NONE"

GET {{base_url}}/api/patients/me
Authorization: Bearer {{scenario_token}}
HTTP 404
[Asserts]
jsonpath "$.code" == "RECORD_NOT_LINKED"

# 4. The patient asks for access. MediCore holds a record with this personnummer, so a doctor can review it at once.
POST {{base_url}}/api/journal-access/me/request
Authorization: Bearer {{scenario_token}}
HTTP 200
[Asserts]
jsonpath "$.status" == "PENDING"

# 5. The doctor finds the request ...
GET {{base_url}}/api/auth/me
Authorization: Bearer {{doctor_token}}
HTTP 200
[Captures]
doctor_user_id: jsonpath "$.id"

GET {{base_url}}/api/journal-access-requests
Authorization: Bearer {{doctor_token}}
HTTP 200
[Captures]
request_id: jsonpath "$[?(@.email == '{{scenario_email}}')].id"
[Asserts]
jsonpath "$[?(@.email == '{{scenario_email}}')].status" == "PENDING"

# ... staff may not decide it ...
POST {{base_url}}/api/journal-access-requests/{{request_id}}/approve
Authorization: Bearer {{staff_token}}
HTTP 403

# ... the doctor approves it.
POST {{base_url}}/api/journal-access-requests/{{request_id}}/approve
Authorization: Bearer {{doctor_token}}
HTTP 200
[Asserts]
jsonpath "$.status" == "APPROVED"

# 6. The token from before the approval has no link to the journal yet ...
GET {{base_url}}/api/patients/me
Authorization: Bearer {{scenario_token}}
HTTP 404
[Asserts]
jsonpath "$.code" == "RECORD_NOT_LINKED"

# ... but a renewed one has, without a new login (NIT-1020), so the patient reads their own journal.
POST {{keycloak_url}}/realms/medicore/protocol/openid-connect/token
[Form]
grant_type: refresh_token
client_id: mediportal
refresh_token: {{scenario_refresh}}
HTTP 200
[Captures]
scenario_token: jsonpath "$.access_token" redact

GET {{base_url}}/api/journal-access/me
Authorization: Bearer {{scenario_token}}
HTTP 200
[Asserts]
jsonpath "$.status" == "APPROVED"

GET {{base_url}}/api/patients/me
Authorization: Bearer {{scenario_token}}
HTTP 200
[Asserts]
jsonpath "$.id" == "{{record_id}}"
jsonpath "$.birthDate" == "{{scenario_birth_date}}"

GET {{base_url}}/api/patients/me/encounters
Authorization: Bearer {{scenario_token}}
HTTP 200
[Asserts]
jsonpath "$.encounters" isCollection

# 7. The patient messages the doctor ...
POST {{base_url}}/api/messages
Authorization: Bearer {{scenario_token}}
{
  "recipientId": {{doctor_user_id}},
  "content": "Hurl scenario: question for the doctor"
}
HTTP 201
[Captures]
question_id: jsonpath "$.id"

# ... the doctor sees it in the inbox and replies ...
GET {{base_url}}/api/messages/inbox
Authorization: Bearer {{doctor_token}}
HTTP 200
[Asserts]
jsonpath "$[?(@.patientId == {{patient_user_id}})].messageCount" == 1

GET {{base_url}}/api/messages/inbox/{{patient_user_id}}
Authorization: Bearer {{doctor_token}}
HTTP 200
[Asserts]
jsonpath "$" count == 1
jsonpath "$[0].id" == {{question_id}}
jsonpath "$[0].content" == "Hurl scenario: question for the doctor"

POST {{base_url}}/api/messages/inbox/{{patient_user_id}}/reply
Authorization: Bearer {{doctor_token}}
{
  "content": "Hurl scenario: the doctor's answer"
}
HTTP 201
[Captures]
reply_id: jsonpath "$.id"

# ... and the patient sees the reply in the conversation, after the question.
GET {{base_url}}/api/messages/conversations/{{doctor_user_id}}
Authorization: Bearer {{scenario_token}}
HTTP 200
[Asserts]
jsonpath "$" count == 2
jsonpath "$[0].id" == {{question_id}}
jsonpath "$[1].id" == {{reply_id}}
jsonpath "$[1].senderId" == {{doctor_user_id}}
jsonpath "$[1].content" == "Hurl scenario: the doctor's answer"
