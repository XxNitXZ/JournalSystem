# NIT-369 messaging: a patient writes to their doctor, the doctor reads the inbox and replies.
# Messages are marked "Hurl test"; k8s/reset.sh --data clears them.

GET {{base_url}}/api/messages/conversations
HTTP 401

# The doctor's account id (the recipient), read as the doctor.
POST {{base_url}}/api/auth/login
{
  "email": "{{doctor_email}}",
  "password": "{{doctor_password}}"
}
HTTP 200
[Captures]
doctor_user_id: jsonpath "$.id"

# A doctor may not use the patient's recipient list.
GET {{base_url}}/api/messages/recipients
HTTP 403

# --- Patient ---
POST {{base_url}}/api/auth/login
{
  "email": "{{patient_email}}",
  "password": "{{patient_password}}"
}
HTTP 200
[Captures]
patient_user_id: jsonpath "$.id"

GET {{base_url}}/api/messages/recipients
HTTP 200
[Asserts]
jsonpath "$" isCollection
jsonpath "$[0].id" isInteger
jsonpath "$[0].role" matches /^(DOCTOR|STAFF)$/
# Only clinicians can be written to: no patient is listed.
jsonpath "$[?(@.role == 'PATIENT')]" not exists

# An empty message -> 400, nothing stored.
POST {{base_url}}/api/messages
{
  "recipientId": {{doctor_user_id}},
  "content": ""
}
HTTP 400

# A field that does not belong in the body -> 400 (the same body without it succeeds below).
POST {{base_url}}/api/messages
{
  "recipientId": {{doctor_user_id}},
  "content": "Hurl test",
  "senderId": 1
}
HTTP 400

POST {{base_url}}/api/messages
{
  "recipientId": {{doctor_user_id}},
  "content": "Hurl test message"
}
HTTP 201
[Captures]
message_id: jsonpath "$.id"
[Asserts]
jsonpath "$.createdAt" isString

GET {{base_url}}/api/messages/conversations
HTTP 200
[Asserts]
jsonpath "$[?(@.recipientId == {{doctor_user_id}})]" exists

GET {{base_url}}/api/messages/conversations/{{doctor_user_id}}
HTTP 200
[Asserts]
jsonpath "$[?(@.id == {{message_id}})].content" == "Hurl test message"

# A patient has no clinician inbox.
GET {{base_url}}/api/messages/inbox
HTTP 403

# --- Doctor ---
POST {{base_url}}/api/auth/login
{
  "email": "{{doctor_email}}",
  "password": "{{doctor_password}}"
}
HTTP 200

GET {{base_url}}/api/messages/inbox
HTTP 200
[Asserts]
jsonpath "$[?(@.patientId == {{patient_user_id}})]" exists

GET {{base_url}}/api/messages/inbox/{{patient_user_id}}
HTTP 200
[Asserts]
jsonpath "$[?(@.id == {{message_id}})].senderId" == {{patient_user_id}}

POST {{base_url}}/api/messages/inbox/{{patient_user_id}}/reply
{
  "content": ""
}
HTTP 400

POST {{base_url}}/api/messages/inbox/{{patient_user_id}}/reply
{
  "content": "Hurl test reply"
}
HTTP 201
[Captures]
reply_id: jsonpath "$.id"

GET {{base_url}}/api/messages/inbox/{{patient_user_id}}
HTTP 200
[Asserts]
jsonpath "$[?(@.id == {{reply_id}})].recipientId" == {{patient_user_id}}
