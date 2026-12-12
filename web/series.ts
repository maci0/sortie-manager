import { COLORS } from "./viz/model.ts";

/** Categorical series colours for the dashboard ring and history chart, derived from the
 *  semantic palette so no second palette ships: trace, selection route, then the lamp
 *  colours. Lazy-chunk only (insights/history), so the entry bundle never pays for it. */
export const SERIES: readonly string[] = [COLORS.trace, COLORS.magenta, COLORS.green, COLORS.amber, COLORS.red, COLORS.idle, COLORS.text, COLORS.dim];
