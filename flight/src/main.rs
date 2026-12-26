//! WebAssembly entry point for the Flight deck.
//!
//! Launches `eframe::WebRunner` on `<canvas id="flight">` with WebGPU preferred and WebGL2 as
//! fallback, updates `#flight-status` on success or failure, and hands off to `app::FlightApp`.

#[cfg(not(target_arch = "wasm32"))]
fn main() {}

#[cfg(target_arch = "wasm32")]
fn show_status_error(document: &web_sys::Document, msg: &str) {
    if let Some(status) = document.get_element_by_id("flight-status") {
        let _ = status.set_attribute("class", "error");
        let _ = status.set_attribute("role", "alert");
        status.set_text_content(Some(&format!("Flight deck failed to start: {msg}")));
    }
}

#[cfg(target_arch = "wasm32")]
fn main() {
    use wasm_bindgen::JsCast as _;

    wasm_bindgen_futures::spawn_local(async {
        let Some(window) = web_sys::window() else { return };
        let Some(document) = window.document() else { return };
        let Some(el) = document.get_element_by_id("flight") else {
            show_status_error(&document, "missing #flight canvas");
            return;
        };
        let Ok(canvas) = el.dyn_into::<web_sys::HtmlCanvasElement>() else {
            show_status_error(&document, "#flight is not a canvas");
            return;
        };

        let options = eframe::WebOptions::default();
        let runner = eframe::WebRunner::new();
        match runner
            .start(
                canvas,
                options,
                Box::new(|cc| Ok(Box::new(sortie_flight::app::FlightApp::new(cc)))),
            )
            .await
        {
            Ok(()) => {
                if let Some(status) = document.get_element_by_id("flight-status") {
                    let _ = status.set_attribute("class", "hidden");
                }
            }
            Err(err) => {
                let msg = err
                    .as_string()
                    .or_else(|| err.dyn_ref::<js_sys::Error>().map(|e| String::from(e.to_string())))
                    .unwrap_or_else(|| format!("{err:?}"));
                show_status_error(&document, &msg);
            }
        }
    });
}
