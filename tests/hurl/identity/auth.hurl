# NIT-369 identity: tokens, registration validation and the JSON error shape. No data is written.

# No token -> 401 with the shared ApiError body.
GET {{base_url}}/api/auth/me
HTTP 401
[Asserts]
jsonpath "$.status" == 401
jsonpath "$.message" == "Sign in to continue."

# A token that is not a valid JWT -> 401.
GET {{base_url}}/api/auth/me
Authorization: Bearer not.a.jwt
HTTP 401

# A valid token in the cookie of the old login is ignored (NIT-1021) -> 401.
GET {{base_url}}/api/auth/me
[Cookies]
medicore_token: {{doctor_token}}
HTTP 401

# The old login endpoint is gone: right credentials give 401 and no cookie.
POST {{base_url}}/api/auth/login
{
  "email": "{{doctor_email}}",
  "password": "{{doctor_password}}"
}
HTTP 401
[Asserts]
header "Set-Cookie" not exists

# An empty registration -> 400 before anything is stored.
POST {{base_url}}/api/auth/register
{}
HTTP 400
[Asserts]
jsonpath "$.status" == 400
jsonpath "$.error" == "Bad Request"
