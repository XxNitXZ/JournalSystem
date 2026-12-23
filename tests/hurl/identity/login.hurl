# NIT-1021: the whole login at Keycloak, as MediPortal does it: Keycloak's page, the authorization code with PKCE, the
# token, a renewal and the logout. The other files get their tokens from the runner, which signs in the same way.

# Keycloak's login page.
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

# A wrong password: the page again, with a message and without a code.
POST {{login_form}}
[Form]
username: {{doctor_email}}
password: wrong-password-hurl
HTTP 200
[Captures]
login_form: xpath "string(//form[@id='kc-form-login']/@action)"
[Asserts]
header "Location" not exists
body contains "Invalid username or password"

# The right one: back to MediPortal with a code, which gives the tokens.
POST {{login_form}}
[Form]
username: {{doctor_email}}
password: {{doctor_password}}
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
session_token: jsonpath "$.access_token" redact
session_refresh: jsonpath "$.refresh_token" redact

GET {{base_url}}/api/auth/me
Authorization: Bearer {{session_token}}
HTTP 200
[Asserts]
jsonpath "$.role" == "DOCTOR"
jsonpath "$.id" isInteger

# The session gives new tokens without a password ...
POST {{keycloak_url}}/realms/medicore/protocol/openid-connect/token
[Form]
grant_type: refresh_token
client_id: mediportal
refresh_token: {{session_refresh}}
HTTP 200
[Captures]
session_refresh: jsonpath "$.refresh_token" redact

# ... until the logout.
POST {{keycloak_url}}/realms/medicore/protocol/openid-connect/logout
[Form]
client_id: mediportal
refresh_token: {{session_refresh}}
HTTP 204

POST {{keycloak_url}}/realms/medicore/protocol/openid-connect/token
[Form]
grant_type: refresh_token
client_id: mediportal
refresh_token: {{session_refresh}}
HTTP 400
[Asserts]
jsonpath "$.error" == "invalid_grant"
