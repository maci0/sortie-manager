//! Flight deck: the experimental egui and fastframe WebAssembly cockpit of sortie-manager. See `docs/flight.md`.

pub mod core;
pub mod data;
#[cfg(target_arch = "wasm32")]
pub mod gpu;
pub mod lab;
#[cfg(target_arch = "wasm32")]
pub mod net;
pub mod scene;
pub mod term;
pub mod theme;
#[cfg(target_arch = "wasm32")]
pub mod app;
#[cfg(target_arch = "wasm32")]
pub mod dialogs;
