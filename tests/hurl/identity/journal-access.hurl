# NIT-369 identity: journal access. A patient sees their own status; only clinicians see the request list.
# (Approving and rejecting is a stateful flow, tested in the scenarios, NIT-373.)

GET {{base_url}}/api/journal-access-requests
HTTP 401

GET {{base_url}}/api/journal-access/me
Authorization: Bearer {{patient_token}}
HTTP 200
[Asserts]
jsonpath "$.status" == "APPROVED"

# A patient may not list other people's requests.
GET {{base_url}}/api/journal-access-requests
Authorization: Bearer {{patient_token}}
HTTP 403
[Asserts]
jsonpath "$.status" == 403

GET {{base_url}}/api/journal-access-requests
Authorization: Bearer {{doctor_token}}
HTTP 200
[Asserts]
jsonpath "$" isCollection

GET {{base_url}}/api/journal-access-requests/pending/count
Authorization: Bearer {{doctor_token}}
HTTP 200
[Asserts]
jsonpath "$.pending" isInteger
