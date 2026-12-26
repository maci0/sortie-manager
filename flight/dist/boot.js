import init from "/flight/flight.js";

const status = document.getElementById("flight-status");
try {
  await init();
} catch (err) {
  if (status) {
    status.classList.add("error");
    status.setAttribute("role", "alert");
    status.textContent = "Flight deck failed to start: " + (err instanceof Error ? err.message : String(err));
  }
  console.error(err);
}
