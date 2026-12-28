---
name: Fleet cockpit
description: Dark navy workspace for watching sortie machines beside their terminals
colors:
  night: "#0b0e16"
  panel: "#121621"
  panel-raised: "#1d2331"
  selection: "#24294a"
  seam: "#282e3e"
  track: "#282e3e"
  faint: "#6b758b"
  hair: "#7c879f"
  grid: "#808ba4"
  rule: "#929db5"
  text: "#f2f5ff"
  dim: "#a6b0c6"
  cyan: "#70ccff"
  route: "#9eabff"
  route-hover: "#bbc5ff"
  green: "#48dfac"
  amber: "#f8c46a"
  red: "#ff8896"
  idle: "#9ca8c2"
  gridline: "#343a48"
  ruleFaint: "#5c6475"
  trace3: "#b1e1ff"
  mark-on-light: "#5655d9"
typography:
  step-2: { fontFamily: '"B612", system-ui, sans-serif', fontSize: "1.75rem", fontWeight: 700, lineHeight: 1.2, letterSpacing: "-0.03em" }
  title: { fontFamily: '"B612", system-ui, sans-serif', fontSize: "1.5rem", fontWeight: 700, lineHeight: 1.3, letterSpacing: "-0.02em" }
  figure: { fontFamily: '"B612", system-ui, sans-serif', fontSize: "1.375rem", fontWeight: 700, lineHeight: 1.2 }
  step-1: { fontFamily: '"B612", system-ui, sans-serif', fontSize: "1.125rem", fontWeight: 700, letterSpacing: "-0.02em" }
  step-0: { fontFamily: '"B612", system-ui, sans-serif', fontSize: "0.9375rem", fontWeight: 400, lineHeight: 1.45 }
  step--1: { fontFamily: '"B612", system-ui, sans-serif', fontSize: "0.8125rem", fontWeight: 400 }
  step--2: { fontFamily: '"B612", system-ui, sans-serif', fontSize: "0.75rem", fontWeight: 400 }
  mono: { fontFamily: '"B612 Mono", ui-monospace, monospace', fontSize: "0.8125rem", fontWeight: 400 }
rounded:
  label: "0.25rem"
  radius: "0.5rem"
  card: "0.75rem"
  pane: "0.875rem"
  dialog: "1rem"
spacing:
  gap: "1rem"
  row: "3.25rem"
components:
  button: { backgroundColor: "{colors.panel-raised}", textColor: "{colors.text}", typography: "{typography.step--1}", rounded: "{rounded.radius}", padding: "0.3125rem 0.75rem" }
  button-primary: { backgroundColor: "{colors.route}", textColor: "{colors.night}", rounded: "{rounded.radius}", padding: "0.3125rem 0.75rem" }
  button-primary-hover: { backgroundColor: "{colors.route-hover}", textColor: "{colors.night}" }
  button-danger: { backgroundColor: "transparent", textColor: "{colors.red}", rounded: "{rounded.radius}", padding: "0.3125rem 0.75rem" }
  button-danger-hover: { backgroundColor: "{colors.red}", textColor: "{colors.night}" }
  button-disabled: { backgroundColor: "{colors.night}", textColor: "{colors.dim}" }
  alarm: { backgroundColor: "{colors.red}", textColor: "{colors.night}", rounded: "{rounded.radius}" }
  input: { backgroundColor: "{colors.night}", textColor: "{colors.text}", rounded: "{rounded.radius}", padding: "0.5rem 0.625rem" }
  machine-row-hover: { backgroundColor: "{colors.panel-raised}" }
  machine-row-selected: { backgroundColor: "{colors.selection}" }
  lamp: { size: "0.5rem" }
  card: { backgroundColor: "{colors.panel}", rounded: "{rounded.card}", padding: "0.875rem 1.25rem 1.125rem" }
  dialog: { backgroundColor: "{colors.panel}", textColor: "{colors.text}", rounded: "{rounded.dialog}", padding: "1.25rem 1.5rem", width: "min(44rem, 94vw)" }
  toast: { backgroundColor: "{colors.panel-raised}", textColor: "{colors.text}", rounded: "{rounded.card}" }
---

# Fleet cockpit

## Overview

Dark navy workspace for long low-light watches beside terminals; no light theme (print defines its own ink colors).

Three visual rules:

1. **The sweep:** Every slanted edge rises 14:11 (`--sweep`, `skewX(-38.157deg)`): list-to-header seam, active page/tab plates, and bar segment joints.
2. **Quiet until wrong:** Running machines stay calm; failed machines are the only filled red on the page.
3. **One color, one meaning:** `cyan` = measured value, `route` (periwinkle) = action/selection, four state colors = states. Names—never colors—distinguish profiles, sessions, agents, and machines.

Token names match custom properties in `web/style.css`, plus `gridline`, `ruleFaint`, and `trace3` in `web/viz/model.ts`.

## The mark

Two wings on one sweep on a 32-unit grid with horizontal edges at 4, 8, 18, 20, and 28; render at 16, 32, or 64 px for pixel alignment. Uses `route` on dark ground and `mark-on-light` on light ground (5.68:1 on white, used only in tab icons). Canonical path: `MARK` in `src/loginpage.ts`, mirrored in `web/index.html`, tab icons, and `docs/assets/brand/` (checked by `tests/viz.test.ts`).

The sign-in page is a single palette-only drawing (no external fonts): a route running to the mark, waiting at a stop, or breaking off above a status sentence.

## Colors

`web/style.css`, `web/viz/model.ts` (`COLORS`, shared by both renderers and terminals), and `src/loginpage.ts` (inline hex, no stylesheet) share one palette (verified by `tests/viz.test.ts`).

- **Act & select:** `route` fills primary buttons (`night` text, 8.93:1) and colors the mark, selection, active page, heading icons, links, and hover borders. `selection` fills selected backgrounds.
- **Measure:** `cyan`. Missing values show `n/a` in `dim` (never zero, never cyan). IDs and names stay `text`/`dim`.
- **States:** `green` = running, `amber` = finished/unknown, `red` = failed, `idle` = stopped. Readings adopt state colors only at alert thresholds (`pct.ts`: red at 90% disk, amber at 10% memory pressure labeled beside the bar); high CPU and memory usage stay `cyan`. Counts of failed reviews are `red` and of timed-out reviews `amber`. `red` also marks irreversible actions and invalid inputs.
- **Focus:** `amber` on every control, dotted black (light over black and blue) in the Windows 2000 theme. The ring keeps clear of the words it surrounds. The ring of a scrolled region is drawn over its sticky headings.
- **Surfaces:** `night` (page, inputs, charts), `panel` (header, list, cards, dialogs), `panel-raised` (buttons, toasts, hovered rows).
- **Lines:** `seam` (1.33:1 on `panel`, decorative), `hair` (input/dialog borders), `rule` (toast borders, link underlines, table headers), `faint` (scrollbars/handles, >=3:1 everywhere).
- **Series:** Primary `cyan`, secondary `text`; multi-part breakdowns step `cyan`, `trace3`, `text`, `idle`, `dim` with inline labels.
- **Tints:** `--wash` (32% cyan over `panel`) fills measured bars with a 3 px cyan leading edge (omitted when missing so it never reads as zero); `--calm` (55% green over `panel`) fills running bar segments; failed rows use 12% red.

`tests/a11y.test.ts` enforces >=4.5:1 text contrast and >=3:1 meaningful-line contrast on `night`, `panel`, `panel-raised`, and `selection`. `prefers-contrast: more` steps up line contrast; forced colors preserve shapes and delegate colors to the system.

## Typography

B612 (400/700, tabular digits) for UI/figures; B612 Mono (400) for code, commits, logs, and 13 px terminals.

- **Hero figure:** `min(3.5rem, 20cqi)`, 700, `cyan` (one per page).
- **`step-2`:** Machine token rate and workload-table totals.
- **`title`:** Machine name and start-page heading. **`figure`:** Other totals.
- **`step-1`:** Section/dialog headings and product name.
- **`step-0`:** Body, machine names, navigation, card headings (700).
- **`step--1`:** Buttons, labels, hints, tables. **`step--2`:** Row subtitles, axis labels.

Small headings use sentence case, regular weight, `dim`, no all-caps or tracking. Units sit beside figures, smaller and `dim`; `%` touches its number. A column of figures has one count of decimals; so have the shares in **Fleet mix** and the percentages of **History**, except those of a process group, which have three significant digits. Texts of a heading row share one baseline.

**Line height:** set the ratio in `--lh`. The rule for `*` and pseudo-elements in `web/style.css` rounds it to whole pixels, so equal rows stay equal and lines sharp. `line-height` itself takes only a fixed length or `inherit`.

**Times** (`when` in `web/time.ts`): time-of-day today, date+time on other days, year in other years. Seconds appear for sub-minute cadences (operations, history, last refresh). Timezone appears only around DST-ambiguous hours. Time-axis ticks show hour, and date at midnight.

## Layout

Left list is `clamp(20rem, 25vw, 25rem)`; map and detail pane share the rest with resizable dividers. The list's right seam continues through the header at the sweep angle so the brand aligns over the list. The subtitle shows fleet count, sortie version and manager version, and leaves out from the end what does not fit whole. Header, map and machine page end on one line: the scroll bar of the page stands in its margin (`--bar`, measured by `web/panes.ts`).

Terminals dock under map+detail (preserving list height and the active machine row). Toasts sit in-flow between detail and terminals without covering content.

At <=60 rem wide or <=42 rem tall, panes stack and scroll; toasts stick under the header and terminals move last. At <=40 rem, dialogs fill the viewport (except confirmations and **Rename**). At <=33 rem, machine detail precedes the map.

Header navigation hides its icons at 60–83 rem (60–90 rem with **Nomad**; up to 84 and 91 rem in the Windows 2000 theme, whose letters are wider) and at 33–48 rem, and stacks them above the labels at <=33 rem. Text at 200% on a phone (<=19 rem) sets the buttons in three columns, or two at <=11 rem.

Container breakpoints: start page (61.75, 54, 48, 42, 40, 36, 26, 22, 20, 18, 17.5, 12 rem), machine page (82, 58, 40, 30, 28, 22, 12.5 rem; 19 rem in the Windows 2000 theme), instrument (21.5, 13.5 rem), map controls (48, 37, 26, 14 rem), **Resources** (60, 40 rem).

Standard gaps: 0.25, 0.375, 0.5, 0.75, 1 rem. Cards stand `--gap` apart (1 rem, 0.75 rem in stacked layout). Minimum target size: 1.5 rem (2.75 rem on touch in both themes, and 2.75 rem for mouse in stacked layout on header buttons, state chips, start-page rows, tabs, and bulk actions).

Values shared by all list rows appear once in the header; rows show only differences.

## Depth and shape

Flat surfaces (`night`, `panel`, `panel-raised`, 1 px borders, no shadows); dialogs dim backdrop with 78% `night`.

Containers are rounded (`radius` controls, `card` cards/toasts, `pane` map/stacked list, `dialog` dialogs); measurements are square (bars, chart samples, traces). Bar heights: 0.375 rem default, 0.5 rem share/progress/queue, 0.75 rem memory; segments slice at the sweep angle with 2 px gaps.

Icons: 1.125 rem outlines (1.25 rem in headings), 1.75 stroke, round caps.

## The map

`web/viz/flow.ts` (`picture`) produces one scene for both renderers: group hexagon station, airway, per-machine state marks, and token-rate climbs.

- **Angle:** Climbs and airway bends follow `--sweep`.
- **Scale:** Single fleet scale using 1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, or 10 × 10^n, with top and (when space permits) half gridlines, whose ends both lean with the sweep.
- **Colors over `night`:** Climb 46% `cyan`, fastest 80% `cyan`, selected 78% `route`, keyboard focus 50% `route`.
- **Weight:** Airway 2–6 px (1–4 px in 1-line/0-line modes) scaled by remaining throughput.
- **Text:** 3/2/1/0 lines per machine at >=112/84/60/9 px widths. Every machine renders (no folding). Labels are DOM text over canvas; in 0-line mode, the selected machine keeps its name beside its mark unless it would cover a station name, climb, or scale (`covers` in `web/lanes.ts`).
- **One-line maps:** A rate or state word stands beside every name or none, and only where it cuts no name.
- **Reviews in flight:** One dash each on the climb, clear of the airway and the top edge.
- **Note:** The fastest machine is left out where its name does not fit the line.
- **Ages:** As of the last list draw, as on the start page and in the heading, so a machine has one age on the page.
- **Height:** Constant whether a machine is open or not (preventing layout shift). With no token rates, climbs collapse and one full-text row is 14.25 rem. In stacked layout the map is 20 rem high.
- **Depth:** Full adds perspective whose front plane matches Plain pixel-for-pixel. Full and Plain may differ only in depth and motion, never information or interactivity.

## One machine page

Top-to-bottom order (identical in DOM, mobile, and keyboard): identity/state/origin, actions, alerts, run figures, telemetry, run details, processes/facts, two folded cards. At 1440×900, fold falls below the four primary charts. Machines without run figures show telemetry directly below actions.

- **Run figures:** Unframed on `night` in a grid where two columns match one instrument width; token rate and reviews span two columns. Rate appears once on the page beside its up-to-6-hour trend and peak.
- **Actions:** All groups share one side padding (`--pad` in `web/machine.css`), which shrinks from 0.75 to 0.40625 rem while that keeps them on one row; past that they wrap at 0.75 rem. **Release** ends at the right edge. The status of the last action stands on the line under them.
- **No loading shift:** Async figures, here and in **Resources**, reserve height upfront (`…` until first response, `n/a` on failure).
- **Instruments:** 2, 4, or (with GPU) 5 across; narrow instruments stack secondary values; tables wrap without scrolling (Chromium omits canvas behind scrolling panels).

## States

Shape encodes state before color (0.5 rem): filled disc = running, open ring = finished/unknown, diamond = failed, flat bar = stopped—consistent across rows, bars, tabs, queue, map, and history alerts. Queued copy = `hair` ring, starting copy = `route` ring. No blinking.

The queue button badges active copies (ring) and unseen failures (diamond) until opened, mirrored in its accessible name. On a phone the shape stands left of the icon and the count right.

Failures surface in the header (`#alarm`, filled red, filters list), row (tint, diamond, label), and start-page **Needs attention**.

## Components

- **Buttons:** `panel-raised` with `seam` border (`route` on hover); 25% darker when active (unless disabled). One 700-weight primary button per view. Danger buttons use red text/border and fill on hover. Quiet adjacent buttons have no frame. Related buttons join edge-to-edge; **Release** stands apart. Unavailable actions stay focusable, drop fill, and explain why.
- **Fields:** Dialog fields of one line are `--field` high (2.5 rem, 2.75 rem on touch); names, step marks and checkboxes beside them center on it. `night` with `hair` border (list filters borderless at rest), uniform select arrow, 1 rem checkbox inside 1.5 rem hit target.
- **Machine rows:** Height `row`; line 1 = bold name + `cyan` rate (or non-running state); line 2 = `dim` origin + age. Mouse hover swaps lamp for checkbox.
- **Cards:** `panel` with `seam` border, bold heading + chevron toggle. Side padding is 1.25 rem, 1 rem where the card is at most 30 rem wide. The heading keeps its place as the card folds, and a folded card is as high on touch as with a mouse.
- **Dialogs:** Fixed top (`max(1rem, 6dvh)`; prompts `max(1rem, 20dvh)`) so growth never shifts top edge; icon+title+close header, scrolling body, always-visible footer (status left, actions right; on a phone an error stands above the actions). Widths: 44 rem default, 30 rem prompt, 47 rem launch, 66 rem **Profiles**, 76 rem **Resources** and **History**.
- **Command palette:** One field over one list, 42 rem wide, list at most 27 rem high. The field is the heading: it always has the focus, so the line under it is `amber` in place of a ring (Windows 2000: title bar, sunken field and list box). Lines are 2.25 rem (2.75 rem on touch): icon or state mark, name, `dim` detail, and at the right a rate (`cyan`), state, count, or the `route` word for the choice in force. Matched letters are bold `route`; **Release** is `red`. The footer says in one line what Enter does. Opens from the end of the search field, where the button shows its keys, or on touch its icon alone.
- **Launch form:** Checklist steps with marks/questions/fields; rare options folded with summary (beside the name, on a phone under it and at most three lines); footer narrates **Launch** effect. Stays open until accepted; field errors render red under the focused field, general errors in the footer.
- **Empty fleet:** **No machines yet** over three numbered steps; sole primary button stays in the header.
- **Terminal tab:** Lamp, title, close button; active tab uses `night`, sweep cut, and 2 px `route` top rule.
- **Toasts:** Lamp, bold subject, message, **Open** / **Open queue**, close button. Duplicates or batch updates replace in place. Auto-dismiss after 20 s (paused on hover/focus; persistent under `prefers-reduced-motion`).
- **Instrument:** Chart on `night` (live values above, right scale, bottom time axis) over `panel` readings. 2 px square-sample traces (first trace 16% fill) over quarter gridlines; 30/60/150 sample windows, newest right, missing = gap. Plot aligns with heading start. Gauges have quarter ticks; >16 CPU cores render compact; cache renders paler inside memory bar.
- **Rate trend:** 10-minute steps beside hero figure spanning 1, 2, 3, or 6 hours (shortest fitting window); playhead supports pointer, arrow keys, and peak readout.
- **Workload views & Resources:** Table (machine/state/host/ID, workload columns, metrics) with primary `text` + secondary `dim` cells (numbers right-aligned, text left-aligned); collapses to labeled blocks where its columns do not fit (<=61.75 rem, the review queue <=42 rem), so it never scrolls sideways; there values side by side stand on one line, and the seven counts of the review queue in rows of four and three or in one. The band of a hovered row reaches 0.5 rem past its text on both sides.
- **Bars:** Beside a percentage a bar is drawn against the whole, beside a count alone against the largest.
- **History:** One lane per session sharing time axis and scale; playhead reads all lanes simultaneously; shading shows peak, gray marks gaps. The range names the end date when it differs from the start's. Labels of its time axis stay between both ends, as in **Sessions** on the start page.

## Motion

Transitions: 140 ms color, 180 ms dialog open, 200 ms CPU core level, 240 ms map reading, 380 ms selection route sweep. Full graphics animates slice rise for 4.5 s on new figures (1–3× by rate) and pulses the selected route at its network rate; stops when idle or hidden. Plain graphics and `prefers-reduced-motion` disable all motion.

## Full and Plain

`web/viz/gpu.ts` (three.js) and `web/viz/potato.ts` (Canvas 2D) consume `web/viz/flow.ts` (map) and `web/viz/trace.ts` (charts). Every visual change lands in both; Plain shows identical data.

## Print

`web/shell.css` switches to dark ink on white; hides controls, dividers, filters, toasts, terminals, and folded machine cards; retains reading labels on buttons (rows, state counts, map names); inverts map/chart lightness to a white ground while preserving hue. Pages are 42 rem wide; figures and cards do not break across them.

## Stylesheets

`web/style.css` loads upfront within `tests/assets.test.ts` budgets. Lazy stylesheets persist once adopted, so every rule scopes to its area (using `:where(root)` to avoid raising specificity).
