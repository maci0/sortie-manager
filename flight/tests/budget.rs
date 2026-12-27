//! The gate on the interaction budget, at the fleet cap. `cargo test --test budget -- --nocapture`
//! prints the table. The deck's Speed panel measures the same cases in the browser.

use std::hint::black_box;
use std::time::Instant;

use sortie_flight::core::{MAX, Op};
use sortie_flight::data::{Item, Machine, Run, SPANS};
use sortie_flight::lab::{BUDGET_NS, CASES, full_fleet, time};
use sortie_flight::scene::Scene;

#[test]
#[allow(clippy::print_stdout, reason = "the table is what a reader runs this for")]
fn every_interaction_commits_within_its_budget() {
    let start = Instant::now();
    let now = || start.elapsed().as_secs_f64() * 1e3;
    let mut core = full_fleet();
    let mut over = Vec::new();
    for case in CASES {
        // About 20 ms per case: enough batches that one of them runs undisturbed.
        let ns = time(case, &mut core, now, 40, 1 << 14);
        println!("{ns:>6.1} ns  {}", case.name);
        if ns >= BUDGET_NS {
            over.push((case.name, ns));
        }
    }
    assert!(over.is_empty(), "over {BUDGET_NS} ns: {over:?}");
}

#[test]
#[allow(clippy::print_stdout, reason = "prints scene step timing at 512 machines")]
fn resting_scene_step_is_sub_microsecond_at_fleet_cap() {
    let trend: Vec<Option<f64>> = (0..SPANS).map(|i| Some((i * 25 + 100) as f64)).collect();
    let fleet: Vec<Machine> = (0..MAX)
        .map(|i| Machine {
            item: Item { id: format!("20261101-{i:06}"), machine: "running".into(), profile: "gauntlet".into(), backend: "grok".into(), ..Item::default() },
            name: format!("m-{i}"),
            hub: "grok".into(),
            run: Some(Run { trend: trend.clone(), tok_per_s: Some((i * 17 + 50) as f64), in_flight: 2.0, ..Run::default() }),
            ..Machine::default()
        })
        .collect();
    let mut core = full_fleet();
    core.apply(Op::Scrub(1.0));
    let mut scene = Scene::default();
    scene.ingest(&fleet);
    let free = [300.0, 48.0, 1280.0, 800.0];
    scene.fit(&mut core, [1280.0, 800.0], free);
    // Settle completely.
    while scene.step(&core, free, 0.016, false) {}
    assert!(!scene.step(&core, free, 0.016, true));

    let batches = 40;
    let size = 1 << 14;
    let mut best_ns = f64::INFINITY;
    for _ in 0..batches {
        let t0 = Instant::now();
        for _ in 0..size {
            black_box(scene.step(black_box(&core), black_box(free), 0.016, true));
        }
        best_ns = best_ns.min(t0.elapsed().as_nanos() as f64 / size as f64);
    }
    println!("{best_ns:>6.1} ns  Resting Scene::step (512 machines)");
    assert!(best_ns < 100.0, "resting Scene::step took {best_ns:.1} ns (>= 100 ns)");
}
