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

sortie-manager is one dark navy workspace for long watches in low light, beside terminals. There is no light theme. Print has its own ink colors.

The look follows three rules:

1. **The sweep.** Every slanted edge rises 14 for 11 across, the angle of the mark (`--sweep`, `skewX(-38.157deg)`): the seam that runs from the list through the header, the plate behind the current page and the open terminal tab, the joints between the parts of a bar.
2. **Quiet until something is wrong.** A machine that runs is normal and stays calm. A failed one is the only filled red on the page.
3. **One color, one meaning.** Cyan is a measured value, periwinkle is the way to act or the thing selected, the four state colors are states. No color stands for a profile, a session, an agent or a machine: names do.

Token names follow the custom properties in `web/style.css`, or the keys in `web/viz/model.ts` for `gridline`, `ruleFaint` and `trace3`.

## The mark

The mark is two wings on one sweep, drawn on a 32-unit grid with level edges at 4, 8, 18, 20 and 28. Show it at 16, 32 or 64 pixels, where those edges fall on whole pixels. It is `route` on dark ground and `mark-on-light` on light ground (5.68:1 on white), which the app itself meets only in the tab icon. The path is `MARK` in `src/loginpage.ts`; `web/index.html`, the tab icons and `docs/assets/brand/` repeat it, and `tests/viz.test.ts` compares them.

The sign-in page is one drawing: a route that runs to the mark, waits at a stop, or breaks off, over a sentence that says which. It uses the palette below and loads no font.

## Colors

`web/style.css`, `web/viz/model.ts` (`COLORS`, for both graphics renderers and the terminal theme) and `src/loginpage.ts` (hex values, as it loads no stylesheet) hold one palette. `tests/viz.test.ts` fails when they differ.

- **Act and select:** `route` fills the primary button (text in `night`, 8.93:1), and draws the mark, the selected machine, the current page, heading icons, links and hover borders. `selection` is the fill behind what is selected.
- **Measure:** `cyan`. A missing reading is `n/a` in `dim`, never a zero and never cyan. Ids and names stay in `text` and `dim`.
- **States:** `green` is running, `amber` finished or unknown, `red` failed, `idle` stopped. A reading takes a state color only at the bounds of the alerts (`pct.ts`): a filesystem at 90% is red, and memory is amber when tasks wait for it 10% of the time, which is written beside the bar. A busy processor and memory in use stay `cyan`. Red also marks what cannot be undone and an invalid field.
- **Focus:** `amber`, on every control.
- **Surfaces:** `night` is the ground of the page, of fields and of charts. `panel` is the plate of the header, the list, cards and dialogs. `panel-raised` is for buttons, notices and the row under the pointer.
- **Lines:** `seam` separates (1.33:1 on `panel`, decoration only). `hair` borders fields and dialogs. `rule` borders notices and underlines links and the headings of tables. `faint` is for scrollbars and handles, at least 3:1 everywhere.
- **Series:** the first is `cyan`, the second `text`. The parts of one whole step through `cyan`, `trace3`, `text`, `idle` and `dim`, always with their names beside them.
- **Tints:** `--wash` (32% cyan over `panel`) fills measured bars, which end in a 3px cyan edge; without a reading there is no edge, which would read as zero. `--calm` (55% green over `panel`) fills the running part of a state bar. A failed row has 12% red.

`tests/a11y.test.ts` holds text colors to 4.5:1 and lines that carry meaning to 3:1 on `night`, `panel`, `panel-raised` and `selection`. Under `prefers-contrast: more` the lines step up. Forced colors keep every shape and give the colors to the system.

## Typography

Text and figures are set in B612, which was drawn for cockpit displays and whose digits share one width. Code, commit ids, logs and terminals are in B612 Mono, terminals at 13px. B612 ships in 400 and 700, the mono in 400.

- **Hero figure:** `min(3.5rem, 20cqi)`, 700, `cyan`. One per page.
- **`step-2`:** the token rate of a machine, and the figures over a workload table.
- **`title`:** the machine's name, the heading of the start page. **`figure`:** other totals.
- **`step-1`:** section and dialog headings, the product name.
- **`step-0`:** body text, machine names, navigation, card headings (700).
- **`step--1`:** buttons, labels, hints, tables. **`step--2`:** second lines of rows, axis labels.

Small headings are in sentence case, regular weight and `dim`, without capitals or letter spacing. A unit stands beside its figure, smaller and `dim`.

**Times** come from `when` in `web/time.ts`: the time of day today, the date before it on another day, the year in another year. Seconds stand where readings follow each other within a minute: operations, the metric history, the time of the last refresh. The zone stands only at a time from before or after the clocks were changed, when an hour comes twice. The marks of a time axis give the hour, and the date at midnight.

## Layout

The list stands on the left edge at `clamp(20rem, 25vw, 25rem)`; the map and the detail pane share the rest. Dividers move both. The list's right seam goes on through the header, turned at the sweep, so the brand stands on the list's column. The line under the product name counts the fleet and names the version of sortie, with its name, as the page has a version of its own.

Terminals open under the map and the detail pane, not under the list, which keeps its height and the row of the open machine. Notices stand in the flow between the detail pane and the terminals, where they take room and cover nothing.

Up to 60rem wide or 42rem tall, the panes stack and the page scrolls. Notices then stand under the header and stay at the top of the window, and terminals come last. Up to 40rem, dialogs fill the screen, except the question. Up to 33rem, the open machine comes before the map, and navigation icons stand over their labels.

What stands in a pane goes by the width of the pane: the start page changes at 54, 40 and 18rem, the page of a machine at 82, 58, 40, 30, 28 and 22rem, one instrument at 21.5 and 13.5rem, the controls of the map at 48, 37, 26 and 14rem, **Resources** at 60 and 40rem.

Repeated gaps are 0.25, 0.375, 0.5, 0.75 and 1rem. Controls are at least 1.5rem in both directions, and 2.75rem on touch. Where panes stack, the header's buttons, the state counts, rows of the start page, tabs and the buttons over several machines have 2.75rem with a mouse too.

What all rows of a list share is said once above it; a row says only what differs.

## Depth and shape

Surfaces are flat: `night`, `panel`, `panel-raised` and 1px lines tell what lies on what, and there are no shadows. Dialogs lie over `night` at 78%.

Containers are round: controls take `radius`, cards and notices `card`, the map and the stacked list `pane`, dialogs `dialog`. Measurements are square: bars, chart samples and traces have no round ends. Bars are 0.375rem high, those for the shares of a total, for progress and for the queue 0.5rem, and the one for memory 0.75rem. The parts of a bar are cut at the sweep, 2px apart.

Icons are 1.125rem outlines (1.25rem in headings) at a 1.75 stroke with round ends.

## The map

`web/viz/flow.ts` (`picture`) makes one picture that both renderers paint: a hexagon for the station of a group, an airway past its machines, a state mark for each, and a climb as high as its token rate.

- **Angle:** climbs and the turns of an airway follow the sweep.
- **Scale:** one for the whole map, the next of 1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8 or 10 times a power of ten, with a line at the top and, where it fits, at half.
- **Colors over `night`:** a climb is `cyan` at 46%, the fastest at 80%, the selected one `route` at 78%, one on the way of the keyboard `route` at 50%.
- **Weight:** an airway is 2px plus up to 4px for the throughput it still carries, and 1px plus up to 3px where a machine has one line of text or none.
- **Text:** a machine has three, two, one or no lines under it, and at least 112, 84, 60 or 9px of width. No machine is left out or folded away. Names and figures are page text over the canvas and follow the text size. With no line, the selected machine keeps its name beside its mark.
- **Height:** the map is as high with a machine open as without, so a pick moves nothing. Where no machine reports a rate nothing climbs: rows stand close, and one row at full text takes 14.25rem.
- **Depth:** Full puts the picture into perspective; its front plane matches Plain to the pixel. Full and Plain may differ in depth and motion, never in information or in what can be pressed.

## The page of one machine

It reads from the state to the detail: name, state and origin; actions; what needs attention; the figures of the run; telemetry; the rest of the run; processes and facts; two folded cards. The order is the same in the markup, on a phone and for the keyboard. At 1440 by 900 the first screen ends below the four charts, with their values, scales and times. A machine without figures of a run has telemetry right below its actions.

- **Figures of the run** stand on `night` without a frame, on one grid: two of its columns are as wide as one instrument below. The token rate and the reviews take two columns. The rate stands nowhere else on the page; beside it stand its trend since the start, up to six hours, and its peak.
- **Nothing moves while the page loads.** What an answer will fill has its height before: a figure shows "…" until the first answer and `n/a` when that fails.
- **Instruments** stand two, four or, with a GPU, five in a row. A narrow one has its second value under the first. Its tables break and never scroll: Chromium leaves out the canvas behind a panel that scrolls.

## States

A state has a shape before it has a color, 0.5rem large: a filled disc is running, an open ring finished or unknown, a diamond failed, a flat bar stopped. The same four stand in rows, bars, tabs, the queue, the map and the alert marks of the history. A queued copy is a `hair` ring, a starting one a `route` ring. No lamp blinks.

The button of the queue carries a small count: copies on their way with their ring, and copies that failed with the diamond, until the queue has been opened. Its accessible name says the same in words.

A failed machine is said in the header (`#alarm`, filled red, filters the list on press), in its row (tint, diamond, the word), and in **Needs attention** on the start page.

## Components

- **Buttons** are `panel-raised` with a `seam` border that turns `route` on hover. While pressed, every kind is a quarter darker, unless it is disabled. A view has one primary button, in 700. A dangerous one is red text in a red border, and fills on hover. A quiet button beside a louder one has no frame. Buttons of one purpose join edge to edge, and **Release** stands apart. A button that cannot act now stays reachable, loses its fill, and says why.
- **Fields** are `night` with a `hair` border. The filters over the list have no border at rest. All selects have the same arrow. The check mark is a 1rem box in a 1.5rem target.
- **Machine rows** are `row` tall. The first line has the name in 700 and the rate in `cyan`, the second one origin and age in `dim`. A state other than running takes the place of the rate. With a mouse, the tick box takes the lamp's place on hover.
- **Cards** are `panel` with a `seam` border. Their heading, in 700 with a chevron, folds them.
- **Dialogs** have a head with the icon of the button that opened them and a cross, a body that scrolls, and a foot with the answer at the left and the actions at the right, always in view. The top edge stands at `max(1rem, 6dvh)`, that of a question at `max(1rem, 20dvh)`, and does not move when the content grows. A dialog is 44rem wide, a question 30, the launch form 47, **Profiles** 66, **Resources** and the metric history 76.
- **The launch form** is a checklist: each step has its mark, its question and its field. Parts seldom used are folded and name what they hold. The foot says in words what **Launch** will do. The form stays until the server has taken the launch. A refusal stands in red under the field it is about, which gets the focus and the ring of an open step; one about no field stands in the foot.
- **An empty fleet** has the heading **No machines yet** over three numbered steps on the start page. The one primary button is the one in the header.
- **A terminal tab** holds the lamp, the name and the cross. The open one is `night`, cut at the sweep, under a 2px `route` line.
- **Notices** have the lamp, their subject in 700, what happened, **Open** or **Open queue**, and a cross. The same line again, or the next one about the same batch, replaces the old one. A notice goes after 20 seconds, waits while the pointer or the focus is on it, and stays under `prefers-reduced-motion`.
- **An instrument** is a chart on `night` with its live values over it, its scale at the right and the time under it, and its readings on `panel` below. Traces are 2px wide with square samples, the first one with a fill of 16%, over lines at each quarter. A chart spans 30, 60 or 150 samples with the newest at the right; a missing sample is a gap. The plot starts under the first letter of its heading. A gauge has a mark at each quarter. Cores are columns side by side, more than 16 are small ones. Cache is a paler part of the memory bar.
- **The rate over time** stands beside the hero figure as steps, one for each span of ten minutes. It shows one, two, three or six hours, the shortest that holds every known span, so a young fleet fills it. The playhead takes the pointer, the arrow keys and the place of the peak in the line above.
- **A workload view** is one table: the machine with its state, host and id in small, then what the workload says, then the metrics. A cell is a reading in `text` and one small `dim` line that explains it. Figures end at the right with their heading, words begin at the left. Where the columns do not fit, a machine is a block of named readings, its name at the left or, on a phone, over them. **Resources** follows the same plan.
- **The history** has one lane per session on one time axis and one scale. A playhead carries its time over the lanes and reads all of them at once. The shade is the highest reading, and gray means no reading.

## Motion

A change of color takes 140ms, a dialog 180ms to open, the level of a CPU core 200ms, and a new reading on the map 240ms. A selection is slower: its route lights from the station to the top of the climb in 380ms. In Full graphics the slices rise for 4.5s after new figures, one to three times by the machine's rate, then rest. A pulse runs on the selected route while its machine reports its network rate. Drawing stops when nothing moves or the page is hidden. Plain graphics and `prefers-reduced-motion` have none of this.

## Full and Plain

`web/viz/gpu.ts` (three.js) and `web/viz/potato.ts` (Canvas 2D) paint the same shapes, from `web/viz/flow.ts` for the map and `web/viz/trace.ts` for the charts. Every change lands in both, and Plain shows everything Full shows.

## Print

`web/shell.css` turns the tokens to dark ink on white. Controls, dividers, filters, notices, terminals and the folded sections of a machine are left out. What a button says stays only where it is a reading: rows, state counts, names on the map. The map and the charts turn over in lightness and keep their hue.

## Stylesheets

`web/style.css` is the first load and stays under the limit in `tests/assets.test.ts`. The others load with their area and stay on the page, so each rule names its area, by `:where(root)` where it would otherwise gain weight.
