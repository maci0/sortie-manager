/** Sortie session IDs: YYYYMMDD-HHMMSS, or legacy MMDD-HHMMSS (session.ValidID). */
export const SESSION_ID: RegExp = /^(\d{8}|\d{4})-\d{6}$/;
