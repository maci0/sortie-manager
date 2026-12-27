//! Times [`Core::apply`]: the same cases for `tests/budget.rs` and for the deck's Speed panel.
//!
//! No clock in a browser resolves one operation (5 µs steps at best), so a case runs a batch and
//! divides. The figure is the fastest of several batches: other work on the machine only ever adds.

use std::hint::black_box;

use crate::core::{Action, Core, Entry, Lamp, MAX, Op, PICK_H, PICK_W, Panel, Query, Slot, Sort, View};

/// Nanoseconds one interaction may take in the core.
pub const BUDGET_NS: f64 = 50.0;

/// One interaction, as a user would name it, and the operation of its `i`th repetition.
pub struct Case {
    pub name: &'static str,
    op: fn(usize) -> Op,
}

const QUERIES: [&str; 8] = ["l", "le", "led", "ledg", "ledge", "ledger", "ledge", "ledg"];
const LONG: [&str; 2] = ["acme/ledger-20261101-090000-main", "ACME/SEARCH-20261101-093000-MAIN"];

fn slot(i: usize) -> Slot {
    // Odd stride: visits every machine, never the same one twice in a row.
    (i.wrapping_mul(197) % MAX) as Slot
}

pub const CASES: &[Case] = &[
    Case { name: "Point at a machine", op: |i| Op::Point((i * 31 % PICK_W) as u16, (i * 17 % PICK_H) as u16) },
    Case { name: "Hover a row", op: |i| Op::Hover(slot(i)) },
    Case { name: "Select a machine", op: |i| Op::Select(slot(i)) },
    Case { name: "Back to the fleet", op: |i| if i & 1 == 0 { Op::Select(slot(i)) } else { Op::Deselect } },
    Case { name: "Arrow through the list", op: |i| Op::Step(if i >> 8 & 1 == 0 { 1 } else { -1 }) },
    Case { name: "Type in the search", op: |i| Op::Query(Query::new(black_box(QUERIES[i & 7]))) },
    Case { name: "Paste a long search", op: |i| Op::Query(Query::new(black_box(LONG[i & 1]))) },
    Case { name: "Filter by state", op: |i| Op::State(Some(Lamp::ALL[i & 3])) },
    Case { name: "Change the order", op: |i| Op::Sort(Sort::ALL[i % 5]) },
    Case { name: "Tick a machine", op: |i| Op::Tick(slot(i)) },
    Case { name: "Tick all shown", op: |i| if i & 1 == 0 { Op::TickShown } else { Op::Untick } },
    Case { name: "Switch the view", op: |i| Op::View(View::ALL[i & 3]) },
    Case { name: "Drag the camera", op: |i| Op::Orbit(if i & 64 == 0 { 0.01 } else { -0.01 }, if i & 32 == 0 { 0.01 } else { -0.01 }) },
    Case { name: "Pan the camera", op: |i| Op::Pan(if i & 64 == 0 { 0.1 } else { -0.1 }, 0.05) },
    Case { name: "Zoom", op: |i| Op::Zoom(if i & 32 == 0 { 0.02 } else { -0.02 }) },
    Case { name: "Scrub through time", op: |i| Op::Scrub((i & 255) as f32 / 255.0) },
    Case { name: "Play or pause", op: |_| Op::Play },
    Case { name: "Open or close a panel", op: |i| Op::Toggle([Panel::Fleet, Panel::Dock, Panel::Speed, Panel::Palette][i & 3]) },
    Case { name: "Open or close a dialog", op: |i| if i & 1 == 0 { Op::Open([Panel::Launch, Panel::Queue, Panel::Doctor, Panel::Resources][i >> 1 & 3]) } else { Op::Close([Panel::Launch, Panel::Queue, Panel::Doctor, Panel::Resources][i >> 1 & 3]) } },
    Case { name: "Ask for an action", op: |i| if i & 1 == 0 { Op::Ask(Action::Release) } else { Op::Dismiss } },
    Case { name: "Ask selected machine", op: |i| if i & 1 == 0 { Op::AskSelected(Action::Release) } else { Op::Dismiss } },
    Case { name: "Confirm an action", op: |i| if i & 1 == 0 { Op::Ask(Action::Release) } else { Op::Confirm } },
    Case { name: "Type in the terminal", op: |i| Op::Key([i as u8; 8], 1 + (i & 3) as u8) },
];

/// A made-up fleet at the cap, so that the figures hold for any real one.
pub fn full_fleet() -> Core {
    let repos = ["ledger", "storefront", "search", "mobile-api", "infra", "docs"];
    let names: Vec<String> = (0..MAX).map(|i| format!("{}-{i}", repos[i % repos.len()])).collect();
    let ids: Vec<String> = (0..MAX).map(|i| format!("20261101-{i:06}")).collect();
    let mut core = Core::default();
    core.ingest(
        (0..MAX)
            .map(|i| Entry {
                id: &ids[i],
                hay: format!("{}\0acme/{}\0gauntlet\0grok\0main\0running\0{}", names[i], repos[i % repos.len()], ids[i]),
                name: &names[i],
                lamp: Lamp::ALL[i * 7 % 4],
                created: Some(i as f64),
                rate: Some((i * 37 % 1500) as f64),
            })
            .collect(),
    );
    for (i, cell) in core.pick.iter_mut().enumerate() {
        *cell = (i % MAX) as Slot;
    }
    let lanes: Vec<f32> = (0..MAX).map(|i| (i as f32 - MAX as f32 * 0.5) * 0.2).collect();
    let presets = [crate::core::Cam { yaw: -0.66, pitch: 0.4, dist: 24.0, fov: 0.56, target: [0.0, 2.0, -7.5] }; 4];
    core.place(&lanes, presets, 14.0);
    core.apply(Op::Tick(3));
    core.apply(Op::Select(5));
    core
}

/// Nanoseconds per operation of `case`: the fastest of `batches` batches of `size` operations.
/// `now` returns milliseconds.
pub fn time(case: &Case, core: &mut Core, now: impl Fn() -> f64, batches: usize, size: usize) -> f64 {
    if size == 0 || batches == 0 {
        return 0.0;
    }
    let mut best = f64::INFINITY;
    for _ in 0..batches {
        let start = now();
        for i in 0..size {
            core.apply(black_box((case.op)(i)));
            // The queues fill in real use only between two frames, which empty them.
            if i & 15 == 15 {
                black_box(&mut *core).drain();
            }
        }
        let took = now() - start;
        if took > 0.0 {
            best = best.min(took * 1e6 / size as f64);
        }
    }
    black_box(core);
    best
}
