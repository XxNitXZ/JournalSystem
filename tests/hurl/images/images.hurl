# NIT-369 images: a doctor uploads an image of the demo patient and saves an annotated copy; the patient can view
# them; wrong types, oversized files and the wrong roles are refused. Each run adds two small images to the demo
# patient; k8s/reset.sh --data clears them. Files are relative to tests/hurl (the runner's --file-root).

GET {{base_url}}/api/images?patientId=any
HTTP 401

GET {{base_url}}/api/images/00000000-0000-4000-8000-000000000000
HTTP 401

POST {{base_url}}/api/images
[Multipart]
patientId: any
file: file,images/fixtures/tiny.png; image/png
HTTP 401

GET {{base_url}}/api/patients/me
Authorization: Bearer {{patient_token}}
HTTP 200
[Captures]
patient_id: jsonpath "$.id"

# A patient may not upload.
POST {{base_url}}/api/images
Authorization: Bearer {{patient_token}}
[Multipart]
patientId: {{patient_id}}
file: file,images/fixtures/tiny.png; image/png
HTTP 403

# --- Doctor ---
# Text pretending to be a PNG -> 400 (the bytes are checked, not the name or the declared type).
POST {{base_url}}/api/images
Authorization: Bearer {{doctor_token}}
[Multipart]
patientId: {{patient_id}}
file: file,images/fixtures/not-an-image.png; image/png
HTTP 400
[Asserts]
jsonpath "$.code" == "IMAGE_TYPE_UNSUPPORTED"

# Over the 10 MiB limit -> 413. The runner generates this file (it is not committed).
POST {{base_url}}/api/images
Authorization: Bearer {{doctor_token}}
[Multipart]
patientId: {{patient_id}}
file: file,.generated/too-large.png; image/png
HTTP 413
[Asserts]
jsonpath "$.code" == "FILE_TOO_LARGE"

# No file -> 400.
POST {{base_url}}/api/images
Authorization: Bearer {{doctor_token}}
[Multipart]
patientId: {{patient_id}}
HTTP 400
[Asserts]
jsonpath "$.code" == "FILE_REQUIRED"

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
jsonpath "$.contentType" == "image/png"
# 74 = the byte size of images/fixtures/tiny.png; update it (and "bytes count" below) if the fixture changes.
jsonpath "$.size" == 74

POST {{base_url}}/api/images/{{image_id}}/annotated
Authorization: Bearer {{doctor_token}}
[Multipart]
file: file,images/fixtures/tiny.png; image/png
HTTP 201
[Captures]
annotated_id: jsonpath "$.id"
[Asserts]
jsonpath "$.originalId" == "{{image_id}}"
jsonpath "$.patientId" == "{{patient_id}}"

# An annotated copy is not annotated again.
POST {{base_url}}/api/images/{{annotated_id}}/annotated
Authorization: Bearer {{doctor_token}}
[Multipart]
file: file,images/fixtures/tiny.png; image/png
HTTP 409

GET {{base_url}}/api/images?patientId={{patient_id}}
Authorization: Bearer {{doctor_token}}
HTTP 200
[Asserts]
jsonpath "$.images[?(@.id == '{{image_id}}')]" exists
jsonpath "$.images[?(@.id == '{{annotated_id}}')]" exists

GET {{base_url}}/api/images/not-a-uuid
Authorization: Bearer {{doctor_token}}
HTTP 400
[Asserts]
jsonpath "$.code" == "IMAGE_ID_INVALID"

GET {{base_url}}/api/images/00000000-0000-4000-8000-000000000000
Authorization: Bearer {{doctor_token}}
HTTP 404
[Asserts]
jsonpath "$.code" == "IMAGE_NOT_FOUND"

# --- Staff: may view, may not annotate ---
POST {{base_url}}/api/images/{{image_id}}/annotated
Authorization: Bearer {{staff_token}}
[Multipart]
file: file,images/fixtures/tiny.png; image/png
HTTP 403

GET {{base_url}}/api/images/{{image_id}}
Authorization: Bearer {{staff_token}}
HTTP 200
[Asserts]
header "Content-Type" contains "image/png"

# --- Patient: sees their own images, not anyone else's ---
GET {{base_url}}/api/images?patientId={{patient_id}}
Authorization: Bearer {{patient_token}}
HTTP 200
[Asserts]
jsonpath "$.images[?(@.id == '{{image_id}}')]" exists

GET {{base_url}}/api/images/{{annotated_id}}
Authorization: Bearer {{patient_token}}
HTTP 200
[Asserts]
header "Content-Type" contains "image/png"
bytes count == 74

GET {{base_url}}/api/images?patientId=hurl-other-patient
Authorization: Bearer {{patient_token}}
HTTP 403
