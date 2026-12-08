// Who may see which patient's images (NIT-344), the same rule as Clinical's PatientAccessService:
//
// - DOCTOR and STAFF may see the images of any patient (they also open any patient in Clinical);
// - a PATIENT only those of the patient record linked to their account: the `fhirPatientId` claim of their token,
//   which Identity sets when the journal access request is approved. A PATIENT without a linked record sees none.
//
// The decision uses only the signed token and the patient id of the request or of the stored image, never anything
// else the client sends, so changing an id in the URL (IDOR) cannot reach another patient's images.
import type { UserPrincipal } from '../auth/tokens.ts'

export function mayViewPatientImages(user: UserPrincipal, patientId: string): boolean {
  if (user.role === 'DOCTOR' || user.role === 'STAFF') return true
  return user.role === 'PATIENT' && user.fhirPatientId !== null && user.fhirPatientId === patientId
}

/**
 * Only a DOCTOR may annotate an image (NIT-348): STAFF and PATIENT keep read access to the annotated copies (by the
 * rule above, through the copy's patient) but can never create one.
 */
export const ANNOTATING_ROLES = ['DOCTOR'] as const

/** False for a user who may not see any image at all (a PATIENT without a linked record). */
export function mayViewAnyImages(user: UserPrincipal): boolean {
  return user.role !== 'PATIENT' || user.fhirPatientId !== null
}
