# NIT-369 search: practitioner and patient search for clinicians, a doctor's patients and day. Read only.
# Names are taken from the signed-in accounts, so the tests follow the test data instead of hard-coding it.

GET {{base_url}}/api/search/practitioners?name=a
HTTP 401

GET {{base_url}}/api/auth/me
Authorization: Bearer {{patient_token}}
HTTP 200
[Captures]
patient_family: jsonpath "$.familyName"

GET {{base_url}}/api/patients/me
Authorization: Bearer {{patient_token}}
HTTP 200
[Captures]
patient_id: jsonpath "$.id"

# Patients may not search.
GET {{base_url}}/api/search/practitioners?name=a
Authorization: Bearer {{patient_token}}
HTTP 403

POST {{base_url}}/api/search/patients
Authorization: Bearer {{patient_token}}
{
  "name": "{{patient_family}}"
}
HTTP 403

# --- Doctor ---
GET {{base_url}}/api/auth/me
Authorization: Bearer {{doctor_token}}
HTTP 200
[Captures]
doctor_family: jsonpath "$.familyName"

# Empty query -> 400.
GET {{base_url}}/api/search/practitioners?name=
Authorization: Bearer {{doctor_token}}
HTTP 400
[Asserts]
jsonpath "$.status" == 400

GET {{base_url}}/api/search/practitioners?name={{doctor_family}}
Authorization: Bearer {{doctor_token}}
HTTP 200
[Asserts]
jsonpath "$.items" count >= 1
jsonpath "$.items[0].name" contains "{{doctor_family}}"
jsonpath "$.hasMore" isBoolean

GET {{base_url}}/api/search/practitioners/me/patients
Authorization: Bearer {{doctor_token}}
HTTP 200
[Captures]
practitioner_id: jsonpath "$.practitionerId"
[Asserts]
jsonpath "$.practitionerId" isString
jsonpath "$.items[?(@.id == '{{patient_id}}')]" exists

GET {{base_url}}/api/search/practitioners/me/encounters?date=2026-11-12
Authorization: Bearer {{doctor_token}}
HTTP 200
[Asserts]
jsonpath "$.date" == "2026-11-12"
jsonpath "$.items" isCollection

GET {{base_url}}/api/search/practitioners/me/encounters?date=2026-13-45
Authorization: Bearer {{doctor_token}}
HTTP 400

# --- Staff ---
# No main criterion -> 400; the personnummer travels in the body, never in the URL.
POST {{base_url}}/api/search/patients
Authorization: Bearer {{staff_token}}
{}
HTTP 400

POST {{base_url}}/api/search/patients
Authorization: Bearer {{staff_token}}
{
  "name": "{{patient_family}}"
}
HTTP 200
[Asserts]
jsonpath "$.items[?(@.id == '{{patient_id}}')]" exists
jsonpath "$.items[0].personnummer" matches /^\d{12}$/

# Staff may view any doctor's patients by practitioner id.
GET {{base_url}}/api/search/practitioners/{{practitioner_id}}/patients
Authorization: Bearer {{staff_token}}
HTTP 200
[Asserts]
jsonpath "$.items[?(@.id == '{{patient_id}}')]" exists
