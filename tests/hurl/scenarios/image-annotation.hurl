# NIT-372 scenario: a doctor uploads an image of a patient and saves an annotated copy; the patient views both; another
# patient, with a journal of their own, is denied. Each run adds two small images to the demo patient; k8s/reset.sh
# --data clears them. Files are relative to tests/hurl (the runner's --file-root).

# The patient's FHIR id, read as the patient.
GET {{base_url}}/api/patients/me
Authorization: Bearer {{patient_token}}
HTTP 200
[Captures]
patient_id: jsonpath "$.id"

# 1. The doctor uploads an image.
GET {{base_url}}/api/auth/me
Authorization: Bearer {{doctor_token}}
HTTP 200
[Captures]
doctor_user_id: jsonpath "$.id"

POST {{base_url}}/api/images
Authorization: Bearer {{doctor_token}}
[Multipart]
patientId: {{patient_id}}
file: file,images/fixtures/tiny.png; image/png
HTTP 201
[Captures]
image_id: jsonpath "$.id"
[Asserts]
jsonpath "$.patientId" == "{{patient_id}}"
jsonpath "$.originalId" == null
jsonpath "$.createdBy" == {{doctor_user_id}}

# 2. ... and saves an annotated copy of it.
POST {{base_url}}/api/images/{{image_id}}/annotated
Authorization: Bearer {{doctor_token}}
[Multipart]
file: file,images/fixtures/tiny.png; image/png
HTTP 201
[Captures]
annotated_id: jsonpath "$.id"
[Asserts]
jsonpath "$.id" != "{{image_id}}"
jsonpath "$.originalId" == "{{image_id}}"
jsonpath "$.patientId" == "{{patient_id}}"

# 3. The patient's image list shows both: the original and the copy that points back to it.
GET {{base_url}}/api/images?patientId={{patient_id}}
Authorization: Bearer {{doctor_token}}
HTTP 200
[Asserts]
jsonpath "$.images[?(@.id == '{{image_id}}')].originalId" == null
jsonpath "$.images[?(@.id == '{{annotated_id}}')].originalId" == "{{image_id}}"

# 4. The patient views their own images.
GET {{base_url}}/api/images?patientId={{patient_id}}
Authorization: Bearer {{patient_token}}
HTTP 200
[Asserts]
jsonpath "$.images[?(@.id == '{{image_id}}')]" exists
jsonpath "$.images[?(@.id == '{{annotated_id}}')]" exists

GET {{base_url}}/api/images/{{image_id}}
Authorization: Bearer {{patient_token}}
HTTP 200
[Asserts]
header "Content-Type" contains "image/png"
# 74 = the byte size of images/fixtures/tiny.png.
bytes count == 74

GET {{base_url}}/api/images/{{annotated_id}}
Authorization: Bearer {{patient_token}}
HTTP 200
[Asserts]
header "Content-Type" contains "image/png"
bytes count == 74

# 5. Another patient, signed in with a journal of their own, is denied both images and the list.
GET {{base_url}}/api/auth/me
Authorization: Bearer {{patient2_token}}
HTTP 200
[Asserts]
jsonpath "$.role" == "PATIENT"
jsonpath "$.email" != "{{patient_email}}"

GET {{base_url}}/api/images/{{image_id}}
Authorization: Bearer {{patient2_token}}
HTTP 403
[Asserts]
jsonpath "$.status" == 403

GET {{base_url}}/api/images/{{annotated_id}}
Authorization: Bearer {{patient2_token}}
HTTP 403

GET {{base_url}}/api/images?patientId={{patient_id}}
Authorization: Bearer {{patient2_token}}
HTTP 403

# ... while their own (separate) image list still works.
GET {{base_url}}/api/patients/me
Authorization: Bearer {{patient2_token}}
HTTP 200
[Captures]
other_patient_id: jsonpath "$.id"
[Asserts]
jsonpath "$.id" != "{{patient_id}}"

GET {{base_url}}/api/images?patientId={{other_patient_id}}
Authorization: Bearer {{patient2_token}}
HTTP 200
[Asserts]
jsonpath "$.images[?(@.id == '{{image_id}}')]" not exists
