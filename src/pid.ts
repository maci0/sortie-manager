/** Highest pid the kill endpoint accepts (`POST .../kill`, `server.ts`) and the telemetry `top` list keeps (`stats.ts`). In its own file so that neither imports the other for it. */
export const PID_MAX = 4194304;
