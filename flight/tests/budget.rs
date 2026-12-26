//! The gate on the interaction budget, at the fleet cap. `cargo test --test budget -- --nocapture`
//! prints the table. The deck's Speed panel measures the same cases in the browser.

use std::time::Instant;

use sortie_flight::lab::{BUDGET_NS, CASES, full_fleet, time};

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
