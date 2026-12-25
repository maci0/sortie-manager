---
name: Fleet cockpit
description: Dark navy workspace for monitoring sortie machines alongside terminals
colors:
  night: "#0b0e16"
  panel: "#121621"
  panel-raised: "#1d2331"
  selection: "#24294a"
  seam: "#282e3e"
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
  indigo: "#5655d9"
  indigo-hover: "#605fe2"
  indigo-border: "#7676f8"
  gridline: "#343a48"
  ruleFaint: "#5c6475"
  track: "#282e3e"
  trace3: "#b1e1ff"
typography:
  step-2: { fontFamily: '"B612", system-ui, sans-serif', fontSize: "1.75rem", fontWeight: 700, lineHeight: 1.2, letterSpacing: "-0.03em" }
  step-1: { fontFamily: '"B612", system-ui, sans-serif', fontSize: "1.125rem", fontWeight: 700, letterSpacing: "-0.02em" }
  step-0: { fontFamily: '"B612", system-ui, sans-serif', fontSize: "0.9375rem", fontWeight: 400, lineHeight: 1.45 }
  step--1: { fontFamily: '"B612", system-ui, sans-serif', fontSize: "0.8125rem", fontWeight: 400 }
  step--2: { fontFamily: '"B612", system-ui, sans-serif', fontSize: "0.75rem", fontWeight: 400 }
  mono: { fontFamily: '"B612 Mono", ui-monospace, monospace', fontSize: "0.8125rem", fontWeight: 400 }
rounded:
  radius: "0.5rem"
  label: "0.25rem"
  card: "0.75rem"
  panel: "0.875rem"
  dialog: "1rem"
  lamp: "50%"
spacing:
  gap: "1rem"
components:
  button: { backgroundColor: "{colors.panel-raised}", textColor: "{colors.text}", typography: "{typography.step--1}", rounded: "{rounded.radius}", padding: "0.3125rem 0.75rem" }
  button-primary: { backgroundColor: "{colors.indigo}", textColor: "{colors.text}", rounded: "{rounded.radius}", padding: "0.3125rem 0.75rem" }
  button-primary-hover: { backgroundColor: "{colors.indigo-hover}", textColor: "{colors.text}" }
  button-danger: { backgroundColor: "transparent", textColor: "{colors.red}", rounded: "{rounded.radius}", padding: "0.3125rem 0.75rem" }
  button-danger-hover: { backgroundColor: "{colors.red}", textColor: "{colors.night}" }
  button-disabled: { backgroundColor: "{colors.night}", textColor: "{colors.dim}" }
  input: { backgroundColor: "{colors.night}", textColor: "{colors.text}", rounded: "{rounded.radius}", padding: "0.5rem 0.625rem" }
  select-main: { backgroundColor: "{colors.panel-raised}", textColor: "{colors.text}", rounded: "{rounded.radius}", padding: "0.375rem 0.625rem" }
  chip: { backgroundColor: "transparent", textColor: "{colors.dim}", rounded: "{rounded.radius}", padding: "0.3125rem 0.5rem" }
  chip-pressed: { backgroundColor: "{colors.selection}", textColor: "{colors.text}" }
  machine-row-hover: { backgroundColor: "{colors.panel-raised}" }
  machine-row-selected: { backgroundColor: "{colors.selection}" }
  lamp: { size: "0.5rem", rounded: "{rounded.lamp}" }
  card: { backgroundColor: "{colors.panel}", rounded: "{rounded.card}", padding: "1rem 1.25rem" }
  dialog: { backgroundColor: "{colors.panel}", textColor: "{colors.text}", rounded: "{rounded.dialog}", padding: "1.5rem", width: "min(44rem, 94vw)" }
  tab-close: { backgroundColor: "transparent", textColor: "{colors.dim}", rounded: "{rounded.radius}", padding: "0 0.375rem" }
  toast: { backgroundColor: "{colors.panel-raised}", textColor: "{colors.text}", rounded: "{rounded.radius}", padding: "0.5rem 0.75rem" }
  topology-card: { backgroundColor: "{colors.panel}", textColor: "{colors.text}", typography: "{typography.step-0}", rounded: "0.625rem", padding: "0.5rem 0.25rem" }
  topology-card-selected: { backgroundColor: "{colors.selection}" }
---

# Fleet cockpit

## Overview

Use a dark navy workspace for low-light monitoring alongside terminals. There is one dark theme and no light one.

Token names above follow the custom properties in `web/style.css`, or the keys in `web/viz/model.ts` for `gridline`, `ruleFaint` and `trace3`. The indigo values are literals in the primary button rules. Only `radius` and `gap` are properties among the radii and spacing; the other radii are repeated values named here by where they appear.

## Colors

Keep the palette in `web/style.css` and `web/viz/model.ts` synchronized across renderers, terminal and sign-in. Both graphics renderers, `web/viz/gpu.ts` (Full) and `web/viz/potato.ts` (Plain), draw from `COLORS` in the model file, as does the terminal theme in `web/term.ts`. Sign-in (`src/loginpage.ts`) repeats the hex values because it loads no stylesheet. `tests/viz.test.ts` fails when the shared CSS and model values differ.

- **Selection:** use periwinkle (`route`) for the flight mark and selection. The CSS also uses it for hover and input focus borders, heading icons, progress fills and commit ids, which are buttons that open a diff. `selection` is the fill behind a selected item and selected text.
- **Primary actions:** use indigo, with `indigo-border` around it.
- **Measurements:** use `cyan`. Cyan marks a reading; missing readings, ids and names stay in the text greys (`text` and `dim`).
- **States:** pair mint (`green`), amber, coral (`red`) and slate (`idle`) with named states: running, finished or unknown, failed, stopped. Red also marks danger buttons and invalid fields.
- **Focus:** `amber` is the focus outline on every control.
- **Surfaces:** `night` is the page, inputs and chart background. `panel` is the header, machine list, cards and dialogs. `panel-raised` is buttons and row hover.
- **Lines:** `seam` separates panes, rows and cards. `hair` borders inputs and dialogs. `rule` borders checkboxes, close buttons, table headings and unselected connectors.
- **Charts:** telemetry series use `cyan`, then `text`. Dashboard and history series (`web/series.ts`) use `cyan`, `trace3` (midway between `cyan` and `text`), `text`, then the state colors and `dim`. `gridline` and `ruleFaint` are premixed over `night` for chart gridlines and packed-grid connectors. The history chart draws its gridlines with `grid` at 0.35 opacity.

`tests/a11y.test.ts` ("contrast tokens clear 4.5:1 for text and 3:1 for UI (dim/idle/rule)") holds `text`, `dim`, `cyan`, `route`, `green`, `amber` and `red` to 4.5:1 on `night`, `panel`, `panel-raised` and `selection`. Its "a11y round 14" test holds `hair` and `grid` to 3:1 on the same four. Computed from the hex values, `text` is 5.22:1 on `indigo` and 4.56:1 on `indigo-hover`. `seam` is 1.33:1 on `panel`; under `prefers-contrast: more` it takes the `hair` value, and `hair` and `grid` take the `rule` value.

## Typography

Use B612 for interface text and measurements (its digits share one width) and B612 Mono for code, commit ids, logs and terminals. B612 ships in 400 and 700, B612 Mono in 400.

- **`step-2`:** the figures in the fleet totals.
- **`step-1`:** section and dialog headings, and the product name. The machine title is 1.25rem.
- **`step-0`:** body text, machine names, header navigation and dashboard card headings (the last at 700).
- **`step--1`:** buttons, dialog labels, hints and tables.
- **`step--2`:** rates, ages and profile names. Small headings and table headings use it in uppercase `dim` with 0.045em letter spacing.
- **`mono`:** also used for textareas and custom profile names. Terminals use 13px, the same size.

## Layout

Keep the machine list against the left edge, with resizable topology and detail panes to its right. Stack them on narrow screens. Keep filter scope and hidden selections visible beside the list. Switch to compact rows when space runs out.

The list column defaults to `clamp(20rem, 25vw, 25rem)`. `gap` separates panes and cards, and drops to 0.75rem when stacked. Panes stack and the page scrolls at 60rem wide or less, or 42rem tall or less. At 30rem or less, the machine actions form three columns.

There is no spacing scale. The gaps that repeat are 0.25rem, 0.375rem, 0.5rem, 0.75rem and 1rem. Buttons are at least 1.5rem in both directions. Many controls grow to 2.75rem tall on touch pointers or when panes stack.

## Elevation & Depth

Surfaces are flat. Depth comes from `night`, `panel` and `panel-raised`, with 1px borders. No drop shadows are used; the few `box-shadow` rules draw the selected row outline, the current navigation underline, the invalid field edge and a `night` mask around chart cells. Dialogs sit over `rgba(11, 14, 22, 0.78)`, which is `night` at 78%.

## Shapes

Separate panes with subtle seams and visible resize handles. Round controls and status lights while keeping chart marks precise: chart samples and connection markers are square, and traces have mitred joins.

`radius` is for controls, toasts, chart cells and log blocks. `label` is for label chips, the shortcut key and the machine list tick boxes. `card` is for cards, the fact list and the totals strip. `panel` is for the topology pane, and the machine list when stacked. `dialog` is for dialogs and the sign-in panel. Resize handles are 4px by 3rem, in `hair`, turning `route` on hover and focus.

Use outline icons beside actions and on named pane toggles. Icons are 1.125rem with a 1.75 stroke in the current text color, round caps and joins, and no fill.

## Components

Focus is the same everywhere unless noted: a 2px `amber` outline offset by 1px. It moves inside the edge where a scrolling container would clip it. Forced colors replace it with the system `Highlight` color. Borders are 1px solid.

### Buttons
- **Plain:** `seam` border. Hover turns the border `route`. Border, fill and text color change over 140ms, except in Plain graphics mode and under reduced motion.
- **Primary:** `indigo-border` border, 700 weight. Hover uses `indigo-hover` with a `route-hover` border. The header Launch button is at least 2.375rem tall.
- **Danger:** `red` border and text on no fill. Hover fills with `red` and switches the text to `night`.
- **Icon:** pane toggles have no fill or border and `dim` icons; an open pane gives `panel-raised` and `text`. Refresh is the same at rest and takes those colors on hover, then `route` while disabled during a refresh.
- **Header navigation:** no fill, border or radius, in `dim`. Hover gives `panel-raised` and `text`. The current item is `route` with a 2px underline inside its edge. Its focus outline is offset by -3px.
- **Disabled:** all variants take the `night` fill, `dim` text and `seam` border at full opacity. Bulk actions use `aria-disabled` with no fill and a `hair` border.

### Inputs and selects
Fields have a `hair` border that turns `route` on focus, along with the amber outline. Selects in the main view use the `panel-raised` fill and a `seam` border, which turns `hair` on hover. Placeholders are `dim`. Invalid fields get a `red` border with a second 1px line inside it. Disabled dialog fields use `dim` text. Checkboxes draw a 0.875rem mark in a 1.5rem target: `route` when checked, `amber` when mixed.

### Filter chips
State chips pair a lamp, a bold count and a state name. The border is transparent at rest. Hover gives `panel-raised`, `text` and a `route` border. A pressed chip has the `selection` fill and a `route` border.

### Machine rows
Rows are at least 4.375rem tall with 1.125rem side padding, no radius and a `seam` line below. The selected row adds a 1px `route` line inside its edge and keeps its fill on hover. The name is 700 weight, the profile and age are `dim`. A live rate is `cyan`; failed and caution text take their state color.

Lamps use the state colors above. The caution lamp blinks every 3.2s, pauses while its row has keyboard focus, and stays still under reduced motion, forced colors and Plain graphics mode.

### Panels, cards and foldable headings
The topology pane and cards use `panel` with a `seam` border. Cards inside dialogs have no fill and tighter padding (0.5rem 0.75rem, or 0.75rem in the queue). Foldable headings are at least 1.5rem tall with a small `dim` chevron that points down when open and turns `route` on hover. Machine group headings use the same chevron.

### Dialogs
Dialogs have a `hair` border and scroll within `calc(100dvh - 2rem)`. A `seam` line separates the heading and the action row, which is aligned right. The confirm dialog is `min(30rem, 94vw)` wide and has no heading line. Its confirm button is primary or danger to match the action.

### Dock tabs
A tab is a plain button; the selected one has a `route` border. Its close button is separate, with a `rule` border that turns `route` on hover. The dock and terminal use `night`. The amber outline surrounds the whole terminal pane when focus is inside it.

### Toasts
Toasts are buttons that dismiss on click. The border is `red` for failed, `amber` for caution and `rule` otherwise, and turns `route` on hover. At most three show, at the top right, or at the bottom when panes stack. Each lasts 20s, paused by hover or focus; under reduced motion they stay until dismissed.

### Topology
Draw small groups as stacks on a dot grid. Trace the branch to a machine on hover or keyboard focus. Compare reported rates against the fastest visible machine, with the value and unit beside the bar.

- **Cards:** used for one or two groups of up to five machines, seven in total, when the pane is large enough. The first group's color is `route`, the second's `cyan`. The border is 28% of that color over `night`. Hover, focus and selection use the `selection` fill and the full group color as border. The selected card's connection dot also has a 2px `text` outline. Cards are at least 3.75rem tall. A hovered or focused branch is 3px wide instead of 1.75px and draws in over 380ms.
- **Rows:** larger fleets list each group as a row with a state bar and small plain buttons for machines (0.25rem 0.5rem padding). A selected machine has the `selection` fill and a `route` border. Rows are separated by `seam`.
- **Connections view:** each machine is a square in its state color joined to a `cyan` outlined backend square. The selected label, link and marker outline are `route`; the keyboard cursor is an `amber` outline. Both renderers follow these rules, and a visual change must land in both.

## Do's and Don'ts

- **Do** take new colors from the palette and change both palette files together.
- **Do** show a missing reading as `n/a` in `dim`, never as zero.
- **Don't** paint chart series with `route` or unselected links in the connections view with `cyan`; `tests/viz.test.ts` checks both.
- **Don't** fade disabled labels; `tests/a11y.test.ts` rejects the old 0.55 opacity because it dropped text below 4.5:1.
- **Don't** round chart marks or add a glow to traces; `tests/viz.test.ts` checks both renderers.
