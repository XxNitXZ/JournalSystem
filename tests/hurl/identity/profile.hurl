# NIT-369 identity: the signed-in user's profile. The PATCH sends a field that may not be edited, so it is rejected
# before anything changes (the demo account is never modified).

GET {{base_url}}/api/auth/profile
HTTP 401

POST {{base_url}}/api/auth/login
{
  "email": "{{staff_email}}",
  "password": "{{staff_password}}"
}
HTTP 200

GET {{base_url}}/api/auth/profile
HTTP 200
[Asserts]
jsonpath "$.role" == "STAFF"
jsonpath "$.email" == "{{staff_email}}"
jsonpath "$.givenName" isString
jsonpath "$.familyName" isString

PATCH {{base_url}}/api/auth/profile
{
  "role": "DOCTOR"
}
HTTP 400
[Asserts]
jsonpath "$.code" == "FIELD_NOT_EDITABLE"

# The role is unchanged.
GET {{base_url}}/api/auth/me
HTTP 200
[Asserts]
jsonpath "$.role" == "STAFF"
