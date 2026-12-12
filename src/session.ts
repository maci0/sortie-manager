/** Sortie session IDs: YYYYMMDD-HHMMSS, or legacy MMDD-HHMMSS (session.ValidID). */
export const SESSION_ID: RegExp = /^(\d{8}|\d{4})-\d{6}$/;

/** Refuse any `id` not matching `SESSION_ID`: every remote-script builder splices its `id` into a shell command, so the guard lives beside the shape. */
export function requireSessionId(id: string): void {
  if (!SESSION_ID.test(id)) throw new Error("invalid session id");
}

/** Highest pid the kill endpoint accepts (`POST .../kill`); a telemetry `top` row carrying a pid past it can never be ended from its button, so both bounds live in this leaf. */
export const PID_MAX = 4194304;
