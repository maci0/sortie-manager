import { COLORS } from "./viz/model.ts";

/** Categorical series colors for the dashboard ring and history chart, derived from the
 *  semantic palette so no second palette ships: the trace ramp first (trace, trace3,
 *  trace2), then the lamp colors. Route periwinkle is absent on purpose (see COLORS in
 *  viz/model.ts): it marks the selected machine and the primary key, so a categorical
 *  series painted with it would read as a selection. Lazy-chunk only (insights/history),
 *  so the entry bundle never pays for it. */
export const SERIES: readonly string[] = [COLORS.trace, COLORS.trace3, COLORS.trace2, COLORS.green, COLORS.amber, COLORS.red, COLORS.idle, COLORS.dim];
