/** Sortie session IDs: YYYYMMDD-HHMMSS, or legacy MMDD-HHMMSS (session.ValidID). */
export const SESSION_ID: RegExp = /^(\d{8}|\d{4})-\d{6}$/;

/** Highest pid the kill endpoint accepts (`POST .../kill`); a telemetry `top` row carrying a pid past it can never be ended from its button, so both bounds live in this leaf. */
export const PID_MAX = 4194304;
