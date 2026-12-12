/** Server copy: the cap shape and ceiling live once in root `launchlimits.ts`, shared with the
 *  browser twin (`web/presets.ts`); this module only re-exports them by their `src/` paths. */
export { MAX_TTL_SECONDS, type LaunchLimits } from "../launchlimits.ts";
