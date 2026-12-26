//! WebAssembly entry point for the Flight deck.
//!
//! Launches `eframe::WebRunner` on `<canvas id="flight">` with WebGPU preferred and WebGL2 as
//! fallback, then hands off to `app::FlightApp`.

#[cfg(not(target_arch = "wasm32"))]
fn main() {}

#[cfg(target_arch = "wasm32")]
fn main() {
    use wasm_bindgen::JsCast as _;

    wasm_bindgen_futures::spawn_local(async {
        let Some(window) = web_sys::window() else { return };
        let Some(document) = window.document() else { return };
        let Some(el) = document.get_element_by_id("flight") else { return };
        let Ok(canvas) = el.dyn_into::<web_sys::HtmlCanvasElement>() else { return };

        let options = eframe::WebOptions::default();

        let runner = eframe::WebRunner::new();
        let _ = runner
            .start(
                canvas,
                options,
                Box::new(|cc| Ok(Box::new(sortie_flight::app::FlightApp::new(cc)))),
            )
            .await;
    });
}
