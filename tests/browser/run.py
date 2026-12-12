# /// script
# dependencies = ["playwright==1.61.0"]
# ///
"""Run the manager against local fixtures in headless Chromium."""

from contextlib import suppress
import os
from pathlib import Path
import secrets
import selectors
import subprocess
import tempfile

from playwright.sync_api import Page, expect, sync_playwright


ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent


def exercise(page: Page, base: str, token: str, checkout: Path, output: Path) -> None:
    def capture(name: str) -> None:
        page.screenshot(path=output / f"{name}.png", animations="disabled")

    assert page.request.get(base + "/api/sessions").status == 401
    page.goto(f"{base}/login#{token}")
    expect(page).to_have_url(base + "/")
    expect(page.locator("#fleet .pick")).to_have_count(6)
    expect(page.locator("#dashboard svg")).to_have_count(2)
    capture("01-fleet")
    view = page.locator("#fleet-view")
    page.locator("#fleet input").first.check()
    view.select_option("gauntlet")
    expect(page.get_by_role("table", name="Review queue")).to_be_visible()
    expect(page.locator("#fleet input:checked")).to_have_count(0)
    view.select_option("")
    expect(page.get_by_role("heading", name="Profile mix")).to_be_visible()
    sort = page.locator("#fleet-sort")
    sort.select_option("oldest")
    expect(page.locator("#fleet .repo").first).to_have_text("docs")
    sort.select_option("state")
    for width in (390, 1024, 1440):
        page.set_viewport_size({"width": width, "height": 960})
        assert page.locator("#fleet").evaluate("el => el.scrollWidth <= el.clientWidth")
        assert page.locator(".pick .repo").first.evaluate("el => el.clientWidth > 60")
        expect(page.locator("#bulk-release")).to_be_hidden()
        page.locator("#fleet input").first.check()
        expect(page.locator("#bulk-release")).to_be_enabled()
        assert page.locator(".bulk").evaluate("el => el.scrollWidth <= el.clientWidth")
        page.locator("#fleet input").first.uncheck()
    page.evaluate("window.scrollTo(0, 0)")

    page.locator("#open-resources").click()
    resources = page.get_by_role("dialog", name="Fleet resources")
    expect(resources.get_by_role("status")).to_have_text(
        "Resource probes finished: 6 of 6", timeout=20_000
    )
    expect(resources.locator("tbody tr")).to_have_count(6)
    expect(resources.locator("tbody")).to_contain_text("%")
    names = resources.locator("tbody tr th")
    ascending = names.all_text_contents()
    assert len(ascending) == 6
    resources.get_by_label("Ascending").uncheck()
    expect(names).to_have_text(ascending[::-1])
    page.set_viewport_size({"width": 375, "height": 812})
    assert resources.evaluate("el => el.scrollWidth <= el.clientWidth")
    page.set_viewport_size({"width": 1440, "height": 960})
    capture("02-resources")
    resources.get_by_role("button", name="Close").click()

    page.locator("#fleet-filter").fill("acme/ledger")
    expect(page.locator("#fleet .pick")).to_have_count(1)
    page.locator("#open-resources").click()
    expect(resources.locator("tbody tr")).to_have_count(1)
    resources.get_by_role("button", name="Close").click()
    page.locator("#fleet .pick").click()
    page.locator("#back-to-summary").click()
    expect(page.locator("#fleet [aria-current]")).to_have_count(0)
    page.locator("#fleet .pick").click()
    expect(page.locator("#machine-title")).to_contain_text("ledger")
    expect(page.locator("#v-mem")).to_contain_text("GiB")
    page.get_by_text("Job timeline", exact=True).click()
    expect(page.locator("#job-timeline-results")).to_contain_text("started")

    page.get_by_role("button", name="Artifacts", exact=True).click()
    artifacts = page.get_by_role("dialog", name="Session artifacts")
    expect(artifacts.get_by_label("File")).to_have_value("report.txt")
    artifacts.get_by_role("button", name="Preview text").click()
    expect(page.locator("#artifact-preview")).to_have_text("fixture report ok")
    capture("03-artifact")
    with page.expect_download() as received:
        artifacts.get_by_role("button", name="Download").click()
    download = received.value
    assert download.suggested_filename == "report.txt"
    assert download.path().read_bytes() == b"fixture report ok\n"
    artifacts.get_by_role("button", name="Close").click()

    logs = page.locator("#log-search")
    logs.get_by_text("Manager logs", exact=True).click()
    logs.get_by_label("Text", exact=True).fill("login accepted")
    logs.get_by_role("button", name="Search").click()
    expect(logs.locator("#log-search-results")).to_contain_text("login accepted")

    page.locator("#open-launch").click()
    launch = page.get_by_role("dialog", name="Launch a machine")
    launch.get_by_label("Checkout on this computer").fill(str(checkout))
    launch.locator("#launch-backend").select_option("grok")
    launch.locator("#launch-profile").select_option("shell")
    launch.locator("#launch-count").fill("2")
    expect(page.locator("#launch-attach")).to_be_disabled()
    launch.get_by_role("button", name="Launch", exact=True).click()
    queue = page.get_by_role("dialog", name="Provisioning queue")
    expect(queue.get_by_text("0 queued, 0 running, 2 started, 0 failed, 0 cancelled")).to_be_visible()
    capture("04-provisioning")


def main() -> None:
    scratch = ROOT / ".scratch"
    scratch.mkdir(exist_ok=True)
    output = Path(tempfile.mkdtemp(prefix="browser-e2e-", dir=scratch))
    print(f"Browser artifacts: {output}", flush=True)
    with tempfile.TemporaryDirectory(prefix="fixture-", dir=output) as tmp:
        home = Path(tmp)
        checkout = home / "checkout"
        checkout.mkdir()
        token = secrets.token_urlsafe(32)
        env = {
            "PATH": os.environ["PATH"],
            "HOME": tmp,
            "LC_ALL": "C",
            "TZ": "UTC",
            "DEMO_SEED": "42",
            "DEMO_NOW": "1796996400",
            "DEMO_CWD": str(checkout),
            "BROWSER_TEST_TOKEN": token,
        }
        with (output / "server.log").open("w") as log, subprocess.Popen(
            ["bun", "--no-env-file", str(HERE / "server.ts")],
            cwd=home, env=env, stdout=subprocess.PIPE, stderr=log, text=True,
        ) as server:
            try:
                assert server.stdout is not None
                with selectors.DefaultSelector() as ready:
                    ready.register(server.stdout, selectors.EVENT_READ)
                    if not ready.select(timeout=20):
                        raise RuntimeError("Fixture server did not become ready")
                port = server.stdout.readline().strip()
                if not port.isdecimal():
                    raise RuntimeError("Fixture server did not report a port")
                base = f"http://127.0.0.1:{port}"

                with sync_playwright() as playwright:
                    browser = playwright.chromium.launch(
                        executable_path=os.environ.get("CHROMIUM"),
                        args=["--disable-background-networking"],
                    )
                    try:
                        context = browser.new_context(
                            viewport={"width": 1440, "height": 960},
                            timezone_id="UTC", locale="en-US", service_workers="block",
                        )
                        context.route(
                            "**/*",
                            lambda route: route.continue_()
                            if route.request.url.startswith(base + "/")
                            else route.abort(),
                        )
                        page = context.new_page()
                        page.set_default_timeout(10_000)
                        page.add_init_script("localStorage.setItem('sortie-manager.graphics', 'potato')")
                        errors: list[str] = []
                        page.on("pageerror", lambda error: errors.append(str(error)))
                        try:
                            exercise(page, base, token, checkout, output)
                            assert not errors, "\n".join(errors)
                        except Exception:
                            with suppress(Exception):
                                page.screenshot(path=output / "failure.png", timeout=3_000)
                            raise
                    finally:
                        browser.close()
            finally:
                server.terminate()
                try:
                    server.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    server.kill()
                    server.wait()
    print("Chromium browser scenarios passed")


if __name__ == "__main__":
    main()
