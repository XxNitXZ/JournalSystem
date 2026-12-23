# Manual browser checklist (US-02.04)

The automated regression (`infrastructure/local/run-http-regression.ps1`, 117 HTTP checks) proves that the API
behaves; it does not show what the user sees. Walk through these steps in a browser before the US-02.04 cut-over.

**Status: NOT MANUALLY VERIFIED.** No step below has been carried out in a browser yet. Tick a box only after doing
the step yourself, and add the date and your initials.

## Set-up

```powershell
.\infrastructure\local\start-services.ps1 -Database test      # medinexus_test, local FHIR server
cd MediPortal; npm run dev                                     # open http://localhost:5173
```

Use synthetic data only (names like "Testsson", e-mail addresses `...@example.test`, invented personnummer). The local
FHIR server offers the practitioner "Syntetisk Behandlare" (`syn-local-prac`), the care unit "Syntetisk vårdcentral"
and an unregistered patient `syn-local-import` for import. A doctor needs a linked practitioner to record visits; link
it with the operator command (`FhirIdentityProvisioning`, docs/architecture.md).

## 1. Registration and login

- [ ] Register: the form validates (e-mail, password, names, personnummer), then Keycloak's page opens with the e-mail
      filled in. After the password the patient dashboard opens.
- [ ] Register with an e-mail or personnummer that is already used: a clear error, nothing created.
- [ ] Sign out, then sign in with a wrong password: an error, no session. Sign in correctly: the dashboard opens.
- [ ] Reload the page while signed in: you stay signed in.
- [ ] Account page: change the phone number and the e-mail address; change the password (on Keycloak's page), then sign in
      with the new password.

## 2. Journal access request, approval and own record

- [ ] As the PATIENT: request access to the medical record; the status card shows that the request waits for a record.
- [ ] As a DOCTOR: register the patient (same personnummer); the pending count and the review list show the request.
- [ ] As the DOCTOR: open the request and approve it.
- [ ] As the PATIENT, without signing out: open "My Medical Record"; the record appears (no "no access" message).
- [ ] Second patient: the doctor rejects; the patient sees the rejection and has no record. Reopen and reject again.

## 3. Patient search, profile and edit

- [ ] As DOCTOR and as STAFF: search by name and by personnummer; the results list the right patient.
- [ ] Open the profile: names, personnummer, gender, birth date and the patient's contact details are shown.
- [ ] Edit the gender and save; reload and check the new value. Only the gender is editable.
- [ ] Import `syn-local-import` by its ID; it then appears in the search.
- [ ] As a PATIENT: no search, profile or edit links are offered.

## 4. Visits, diagnoses, observations and notes

- [ ] Record a visit: the practitioner list shows your own practitioner first; choose the care unit.
- [ ] Add a diagnosis (for example ICD-10 J45), an observation (body weight) and a clinical note linked to the visit.
- [ ] The patient's record lists all four for the clinician, and the PATIENT sees them under "My Medical Record".
- [ ] Invalid input (missing fields, a future date) shows field errors and nothing is saved.

## 5. Messages and replies

- [ ] As the PATIENT: choose the doctor as recipient and send a message.
- [ ] As the DOCTOR: the inbox shows the patient; open the thread and reply.
- [ ] As the PATIENT: the conversation shows the question and the reply.

## 6. Error messages and logout

- [ ] Stop Clinical (or the FHIR server) while a profile page is open and reload: a "temporarily unavailable" message,
      not a blank page or raw error.
- [ ] Wait until the session expires (30 minutes without use), or end it in Keycloak's admin console (Users → Sessions)
      and wait 5 minutes, then act: you are asked to sign in again.
- [ ] As a PATIENT, open a clinician URL directly (for example `/patients/<id>`): access is refused with a clear message.
- [ ] Sign out: you return to the sign-in page, signing in asks for the password again, and the back button does not show protected data.

## Result

| Section | Date | Initials | Result / notes |
|---|---|---|---|
| 1. Registration and login | | | not manually verified |
| 2. Journal access and own record | | | not manually verified |
| 3. Search, profile and edit | | | not manually verified |
| 4. Visits, diagnoses, observations, notes | | | not manually verified |
| 5. Messages and replies | | | not manually verified |
| 6. Error messages and logout | | | not manually verified |
