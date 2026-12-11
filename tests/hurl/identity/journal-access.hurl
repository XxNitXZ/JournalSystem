# NIT-369 identity: journal access. A patient sees their own status; only clinicians see the request list.
# (Approving and rejecting is a stateful flow, tested in the scenarios, NIT-373.)

GET {{base_url}}/api/journal-access-requests
HTTP 401

POST {{base_url}}/api/auth/login
{
  "email": "{{patient_email}}",
  "password": "{{patient_password}}"
}
HTTP 200

GET {{base_url}}/api/journal-access/me
HTTP 200
[Asserts]
jsonpath "$.status" == "APPROVED"

# A patient may not list other people's requests.
GET {{base_url}}/api/journal-access-requests
HTTP 403
[Asserts]
jsonpath "$.status" == 403

POST {{base_url}}/api/auth/login
{
  "email": "{{doctor_email}}",
  "password": "{{doctor_password}}"
}
HTTP 200

GET {{base_url}}/api/journal-access-requests
HTTP 200
[Asserts]
jsonpath "$" isCollection

GET {{base_url}}/api/journal-access-requests/pending/count
HTTP 200
[Asserts]
jsonpath "$.pending" isInteger
