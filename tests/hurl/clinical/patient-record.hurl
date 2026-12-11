# NIT-369 clinical: a patient reads their own medical record; other patients' records and clinician lists are 403.

GET {{base_url}}/api/patients/me
HTTP 401

GET {{base_url}}/api/patients/hurl-any-patient/notes
HTTP 401

GET {{base_url}}/api/patients/hurl-any-patient/conditions
HTTP 401

POST {{base_url}}/api/auth/login
{
  "email": "{{patient_email}}",
  "password": "{{patient_password}}"
}
HTTP 200

GET {{base_url}}/api/patients/me
HTTP 200
[Asserts]
jsonpath "$.id" isString
jsonpath "$.email" == "{{patient_email}}"
jsonpath "$.names[0].family" isString
jsonpath "$.birthDate" matches /^\d{4}-\d{2}-\d{2}$/

GET {{base_url}}/api/patients/me/encounters
HTTP 200
[Asserts]
jsonpath "$.encounters" isCollection

GET {{base_url}}/api/patients/me/conditions
HTTP 200
[Asserts]
jsonpath "$" isCollection

GET {{base_url}}/api/patients/me/observations
HTTP 200
[Asserts]
jsonpath "$.observations" isCollection

GET {{base_url}}/api/patients/me/notes
HTTP 200
[Asserts]
jsonpath "$" isCollection

# Another patient's record, by id -> 403 (a patient only reaches /me).
GET {{base_url}}/api/patients/hurl-other-patient
HTTP 403

GET {{base_url}}/api/organizations
HTTP 403
