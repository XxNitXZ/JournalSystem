# NIT-373 scenario B: a doctor looks up their own practitioner, their patients, and their encounters on a fixed day.
# The expected list is the loaded test data (k8s/load-test-data.sh) for 2026-11-12, a day the other tests never write
# to. If encounters are added to that day by hand, update this list.

# 1. "me" is the doctor's own practitioner.
GET {{base_url}}/api/practitioners
Authorization: Bearer {{doctor_token}}
HTTP 200
[Captures]
practitioner_id: jsonpath "$[?(@.own == true)].id"

# 2. The doctor's patients include the two from the test data. (Not an exact count: every run of
# import-and-journal.hurl gives this doctor an encounter with a new synthetic patient.)
GET {{base_url}}/api/search/practitioners/me/patients
Authorization: Bearer {{doctor_token}}
HTTP 200
[Asserts]
jsonpath "$.practitionerId" == "{{practitioner_id}}"
jsonpath "$.items[?(@.id == '0a48619e-4751-6df5-4304-7f88a6526a33')].name" == "Maja Lovisa Jansson"
jsonpath "$.items[?(@.id == '838e3532-0deb-eb80-3c5e-f5b4c243efaa')].name" == "Ebba Linnéa Skoglund"

# 3. The doctor's encounters on 2026-11-12, in time order: exactly the expected six, all with these two patients.
GET {{base_url}}/api/search/practitioners/me/encounters?date=2026-11-12
Authorization: Bearer {{doctor_token}}
HTTP 200
[Asserts]
jsonpath "$.practitionerId" == "{{practitioner_id}}"
jsonpath "$.date" == "2026-11-12"
jsonpath "$.items" count == 6
jsonpath "$.items[0].id" == "12380"
jsonpath "$.items[0].start" == "2026-11-12T15:02+01:00"
jsonpath "$.items[0].type" == "Encounter for check up"
jsonpath "$.items[0].patient.name" == "Maja Lovisa Jansson"
jsonpath "$.items[1].id" == "12381"
jsonpath "$.items[1].start" == "2026-11-12T17:34+01:00"
jsonpath "$.items[1].type" == "Encounter for check up"
jsonpath "$.items[1].patient.name" == "Maja Lovisa Jansson"
jsonpath "$.items[2].id" == "12383"
jsonpath "$.items[2].start" == "2026-11-12T17:40+01:00"
jsonpath "$.items[2].type" == "Consultation"
jsonpath "$.items[2].patient.name" == "Ebba Linnéa Skoglund"
jsonpath "$.items[3].id" == "12384"
jsonpath "$.items[3].start" == "2026-11-12T17:41+01:00"
jsonpath "$.items[3].type" == "Follow-up encounter"
jsonpath "$.items[3].patient.name" == "Ebba Linnéa Skoglund"
jsonpath "$.items[4].id" == "12386"
jsonpath "$.items[4].start" == "2026-11-12T17:44+01:00"
jsonpath "$.items[4].type" == "Consultation"
jsonpath "$.items[4].patient.name" == "Maja Lovisa Jansson"
jsonpath "$.items[5].id" == "12388"
jsonpath "$.items[5].start" == "2026-11-12T17:49+01:00"
jsonpath "$.items[5].type" == "Telephone encounter"
jsonpath "$.items[5].patient.name" == "Maja Lovisa Jansson"

# The same day by practitioner id gives the same list.
GET {{base_url}}/api/search/practitioners/{{practitioner_id}}/encounters?date=2026-11-12
Authorization: Bearer {{doctor_token}}
HTTP 200
[Asserts]
jsonpath "$.items" count == 6
jsonpath "$.items[0].id" == "12380"
jsonpath "$.items[1].id" == "12381"
jsonpath "$.items[2].id" == "12383"
jsonpath "$.items[3].id" == "12384"
jsonpath "$.items[4].id" == "12386"
jsonpath "$.items[5].id" == "12388"

# The day before has none of them.
GET {{base_url}}/api/search/practitioners/me/encounters?date=2026-11-11
Authorization: Bearer {{doctor_token}}
HTTP 200
[Asserts]
jsonpath "$.items[?(@.id == '12380')]" not exists
