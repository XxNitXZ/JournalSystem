# NIT-369 identity: sign-in, registration validation and the JSON error shape. No data is written.

# No cookie -> 401 with the shared ApiError body.
GET {{base_url}}/api/auth/me
HTTP 401
[Asserts]
jsonpath "$.status" == 401
jsonpath "$.message" == "Sign in to continue."

# A token that is not a valid JWT -> 401.
GET {{base_url}}/api/auth/me
[Cookies]
medicore_token: not.a.jwt
HTTP 401

# Wrong password -> 401, and no cookie is set.
POST {{base_url}}/api/auth/login
{
  "email": "{{doctor_email}}",
  "password": "wrong-password-hurl"
}
HTTP 401
[Asserts]
cookie "medicore_token" not exists

# An empty registration -> 400 before anything is stored.
POST {{base_url}}/api/auth/register
{}
HTTP 400
[Asserts]
jsonpath "$.status" == 400
jsonpath "$.error" == "Bad Request"
