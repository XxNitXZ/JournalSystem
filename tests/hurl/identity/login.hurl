# NIT-368 smoke test: a doctor signs in through the Ingress, gets the JWT cookie, and /api/auth/me returns the account.
# Proves the runner, the variables file and the credentials from the environment work together.

POST {{base_url}}/api/auth/login
{
  "email": "{{doctor_email}}",
  "password": "{{doctor_password}}"
}
HTTP 200
[Asserts]
cookie "medicore_token" exists
cookie "medicore_token[HttpOnly]" exists
jsonpath "$.role" == "DOCTOR"

# Hurl keeps cookies between the requests of a file, so this call is signed in.
GET {{base_url}}/api/auth/me
HTTP 200
[Asserts]
jsonpath "$.role" == "DOCTOR"
jsonpath "$.id" isInteger

# Logout clears the cookie: the next call is signed out.
POST {{base_url}}/api/auth/logout
HTTP 204

GET {{base_url}}/api/auth/me
HTTP 401
