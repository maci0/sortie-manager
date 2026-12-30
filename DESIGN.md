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
rounded: { label: "0.25rem", radius: "0.5rem", card: "0.75rem", pane: "0.875rem", dialog: "1rem" }
spacing: { gap: "1rem", row: "3.25rem" }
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

Dark navy workspace (no light theme; print defines own ink). Three rules: (1) **Sweep** (`--sweep`, `skewX(-38.157deg)`, 14:11) on list-header seam, active plates, bar joints; (2) **Quiet until wrong** (failed = only filled red); (3) **One color, one meaning** (`cyan` = measurement, `route` = action/selection, 4 state colors = states; names distinguish entities). Tokens match `web/style.css` + `gridline`, `ruleFaint`, `trace3` in `web/viz/model.ts` (`ruleFaint: "#5c6475"`).

- **Mark:** Two wings on 32-unit grid (horizontal edges 4, 8, 18, 20, 28; render 16/32/64 px). `route` on dark, `mark-on-light` (5.68:1 on white, tab icons only) on light. Canonical `MARK` in `src/loginpage.ts` mirrored in `web/index.html`, tab icons, `docs/assets/brand/` (`tests/viz.test.ts`). Sign-in page: palette-only drawing, no external fonts.
- **Colors (`web/style.css`, `web/viz/model.ts`, `src/loginpage.ts`):** `route` = primary buttons (`night` text 8.93:1), mark, selection, active page, heading icons, links, hover borders; `selection` = selected bg; `cyan` = measurements (missing = `n/a` in `dim`, never 0/cyan); states = `green` running, `amber` finished/unknown/timed-out reviews/10% mem pressure, `red` failed/failed reviews/90% disk/danger/invalid, `idle` stopped (high CPU/mem stay `cyan`); focus = `amber` (Win2K: dotted black/light), clear of text, above sticky headers; surfaces = `night`/`panel`/`panel-raised`; lines = `seam` (1.33:1 decorative), `hair`, `rule`, `faint` (>=3:1); series = `cyan`, `trace3`, `text`, `idle`, `dim`; tints = `--wash` (32% cyan + 3 px edge, omitted when missing), `--calm` (55% green), failed rows 12% red. `tests/a11y.test.ts` enforces >=4.5:1 text and >=3:1 lines; `prefers-contrast: more` steps lines; forced colors delegate to system.
- **Typography:** B612 (400/700, tabular digits); B612 Mono (400, 13 px terminals). Hero `min(3.5rem, 20cqi)` 700 `cyan` (1/page); `step-2` rate/workload totals; `title` machine/start heading; `figure` other totals; `step-1` section/dialog/brand; `step-0` body/names/nav/card headings (700); `step--1` controls/tables; `step--2` subtitles/axes. Sentence case, no all-caps/tracking; `%` touches number; uniform decimal places per column (process groups = 3 sig figs); shared heading baseline. `--lh` rounded to whole pixels (`line-height` takes fixed length/`inherit` only). Times (`when`, `web/time.ts`): time today, date+time other days, year other years; seconds on sub-minute cadences; TZ around DST; axis ticks show hour + midnight date.
- **Layout:** List `clamp(20rem, 25vw, 25rem)` + resizable map/detail; list seam continues through header; subtitle drops trailing tokens that don't fit whole; right edge aligned via `--bar` (`web/panes.ts`). Terminals dock under map+detail; toasts in-flow between detail and terminals. <=60 rem wide or <=42 rem tall: panes stack, sticky toasts, terminals last; <=40 rem: full-viewport dialogs (except confirms/**Rename**); <=33 rem: detail before map. Header nav hides icons at 60–83 rem (60–90 w/ Nomad; Win2K 84/91) and 33–48 rem, stacks <=33 rem; 200% mobile text (<=19 rem) 3-col / <=11 rem 2-col. Breakpoints: start (61.75, 54, 48, 42, 40, 36, 26, 22, 20, 18, 17.5, 12 rem), machine (82, 58, 40, 30, 28, 22, 12.5 rem; Win2K 19), instrument (21.5, 13.5 rem), map controls (48, 37, 26, 14 rem), Resources (60, 40 rem). Gaps: 0.25–1 rem (cards `--gap` 1 rem / 0.75 stacked). Targets: >=1.5 rem (2.75 rem touch in both themes and stacked mouse key controls). Shared list values show once in header.
- **Depth & shape:** Flat 1 px borders, no shadows; dialog backdrop 78% `night`. Rounded containers (`radius`/`card`/`pane`/`dialog`), square measurements (bars 0.375/0.5/0.75 rem, sweep-sliced with 2 px gaps). Icons 1.125 rem (1.25 headings), 1.75 stroke, round caps.
- **Map (`web/viz/flow.ts`):** Group hex station, airway (2–6 px; 1–4 px in 1/0-line), state marks, sweep climbs (46% `cyan`, fastest 80%, selected 78% `route`, focus 50%). Single fleet scale (`1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, or 10 × 10^n`) with top/half sweep gridlines. 3/2/1/0 text lines at >=112/84/60/9 px (no folding; DOM labels; 0-line selected label kept unless `covers` in `web/lanes.ts`); 1-line rate/state all-or-none without cutting names; in-flight review dashes; fastest note omitted if tight; ages match list draw; constant height (collapsed climbs 14.25 rem, stacked 20 rem). Full adds perspective matching Plain front plane pixel-for-pixel (only depth/motion may differ).
- **Machine page:** Order: identity/state/origin → actions (`--pad` 0.75→0.40625 rem single row, **Release** right) → alerts → run figures (unframed on `night`, rate+6h trend+peak once) → telemetry (2/4/5 instruments; no-scroll tables; `…` → `n/a` reserved height) → details → processes/facts → 2 folded cards.
- **States & components:** Shape before color (0.5 rem): disc = running, ring = finished/unknown, diamond = failed, flat bar = stopped (queued = `hair` ring, starting = `route` ring; no blink). Queue badge = active ring + unseen failure diamond. Failures in `#alarm`, row tint, **Needs attention**. Buttons: `panel-raised`, 1 primary/view, unavailable stays focusable + explains why. Fields: `--field` 2.5 rem (2.75 touch), `night`+`hair`. Cards: `panel`, padding 1.25 rem (1 rem <=30 rem), stable heading when folded. Dialogs: fixed top `max(1rem, 6dvh)` (prompts `20dvh`), widths 44/30/47/66/76 rem. Command palette: 42 rem wide, <=27 rem list, `amber` underline, 2.25/2.75 rem rows, bold `route` matches, `red` **Release**. Launch form: checklist steps, folded rare options w/ summary, stays open until accepted. Toasts: replace duplicates, 20 s auto-dismiss (paused hover/focus, persistent reduced-motion). Instruments: `night` chart (2 px traces, 16% fill, 30/60/150 window, gaps for missing, compact >16 cores, paler cache) over `panel` readings. Rate trend: 10 min steps (1/2/3/6h). Workloads/Resources: primary/secondary cells, collapse to blocks <=61.75 rem (review queue <=42 rem), no horizontal scroll; percentage bars scale to 100%, count bars to max. History: shared axis/scale lanes, peak shading, gray gaps, end-date when crossing midnight.
- **Motion, renderers, print, CSS:** Transitions: 140 ms color, 180 ms dialog open, 200 ms CPU core level, 240 ms map reading, 380 ms selection route sweep; Full animates 4.5 s slice rise (1–3× by rate) + network pulse (stops idle/hidden); Plain + `prefers-reduced-motion` disable motion. `web/viz/{gpu,potato}.ts` consume `flow.ts`/`trace.ts` (changes land in both). Print (`web/shell.css`): dark ink on white, 42 rem pages, no breaks inside cards/figures, hides controls/terminals/folded cards, inverts map/chart lightness to white while preserving hue. `web/style.css` meets `tests/assets.test.ts` budgets; lazy sheets persist and scope via `:where(root)`.
