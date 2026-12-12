/** Highest pid the kill endpoint accepts (`POST .../kill`), as a leaf: the session-id shape (`session.ts`) owns identity, this owns the pid bound both the kill route (`server.ts`) and the telemetry `top` walk (`stats.ts`) share — neither imports the other for it. */
export const PID_MAX = 4194304;
