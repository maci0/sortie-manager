# /// script
# requires-python = "==3.12.3.*"
# dependencies = [
#     "playwright==1.61.0",
#     "pyee==13.0.1",
#     "greenlet==3.5.6",
#     "typing-extensions==4.16.0",
# ]
# ///
"""Run the manager against local fixtures in headless Chromium."""

import os
import sys

USAGE = """browser-e2e: run the manager against local fixtures in headless Chromium

Usage: PYTHONHASHSEED=0 UV_CACHE_DIR=<checkout>/.scratch/uv-cache PLAYWRIGHT_BROWSERS_PATH=<checkout>/.scratch/ms-playwright uv run --no-project --no-sources --no-config --no-managed-python --python 3.12.3 --default-index=https://pypi.org/simple tests/browser/run.py [OPTIONS]
       make test-browser           (same entry point; needs uv)

Options:
  -h, --help       Print this help to stdout and exit 0
  -V, --version    Print the version to stdout and exit 0

Exit codes: 0 ok/help/version · 1 runtime failure · 2 usage error.
Status goes to stdout; errors go to stderr.
Effects: read-only against the manager; writes screenshots and run
state under .scratch/ only. No arguments needed.
"""

# Parse CLI before importing playwright (`--help`/`--version` work without driver); `os.write` avoids BrokenPipeError exit 120 on closed pipe.
def _cli_write(text: str, err: bool = False) -> None:
    try:
        os.write(2 if err else 1, text.encode())
    except BrokenPipeError:
        pass


_cli_args = sys.argv[1:]
if _cli_args == ["-h"] or _cli_args == ["--help"]:
    _cli_write(USAGE)
    raise SystemExit(0)
if _cli_args == ["-V"] or _cli_args == ["--version"]:
    _cli_write("browser-e2e 1\n")
    raise SystemExit(0)
if _cli_args:
    # In the words of the server and of scripts/sbom.ts: a known flag with
    # something after it is no "unknown argument".
    if _cli_args[0].startswith("--help=") or _cli_args[0].startswith("--version="):
        _cli_write(f"browser-e2e: {_cli_args[0].split('=', 1)[0]} takes no value\n{USAGE}", err=True)
    elif _cli_args[0] in ("-h", "--help", "-V", "--version"):
        _cli_write(f"browser-e2e: {_cli_args[0]} takes no other arguments\n{USAGE}", err=True)
    elif _cli_args[0] == "":
        _cli_write(f"browser-e2e: unknown argument: (empty)\n{USAGE}", err=True)
    else:
        # `--hlep` or `-v` gets the flag it is close to, as there.
        _bad = _cli_args[0]
        _hint = ""
        if _bad.lower() == "-v":
            _hint = " (did you mean -V?)"
        else:
            for _k in ("--help", "--version"):
                _a, _b = _bad.lower(), _k
                _prev = list(range(len(_b) + 1))
                for _i in range(1, len(_a) + 1):
                    _cur = [_i]
                    for _j in range(1, len(_b) + 1):
                        _cur.append(min(_prev[_j] + 1, _cur[_j - 1] + 1, _prev[_j - 1] + (0 if _a[_i - 1] == _b[_j - 1] else 1)))
                    _prev = _cur
                if _prev[len(_b)] <= max(1, len(_k) // 3):
                    _hint = f" (did you mean {_k}?)"
                    break
        _cli_write(f"browser-e2e: unknown argument: {_bad}{_hint}\n{USAGE}", err=True)
    raise SystemExit(2)

from collections.abc import Sized
from contextlib import suppress
import json
import re
from pathlib import Path
import secrets
import selectors
import subprocess
import tempfile
import time

try:
    from playwright.sync_api import APIResponse, Locator, Page, Route, WebSocketRoute, expect, sync_playwright
except ModuleNotFoundError:  # bare `python3 tests/browser/run.py` on a clean clone (no uv resolve)
    _cli_write(
        "browser-e2e: playwright is not installed for this Python; "
        "run `make test-browser` (uv 0.14.0 resolves the pinned driver in tests/browser/run.py), "
        "not `python3 tests/browser/run.py` directly\n",
        err=True,
    )
    raise SystemExit(1)


def _png_pixels(data: bytes) -> tuple[int, int, list[tuple[int, int, int]]]:
    """Decode a non-interlaced 8-bit RGB/RGBA PNG (what Chromium screenshots emit) to RGB rows."""
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "screenshot is not a PNG"
    pos, idat, width, height, channels = 8, b"", 0, 0, 0
    while pos < len(data):
        length = int.from_bytes(data[pos:pos + 4], "big")
        kind, chunk = data[pos + 4:pos + 8], data[pos + 8:pos + 8 + length]
        if kind == b"IHDR":
            width, height, depth, color = (int.from_bytes(chunk[0:4], "big"), int.from_bytes(chunk[4:8], "big"),
                                           chunk[8], chunk[9])
            assert depth == 8 and chunk[12] == 0, "unexpected PNG encoding"
            channels = {2: 3, 6: 4}[color]
        elif kind == b"IDAT":
            idat += chunk
        pos += 12 + length
    import zlib

    raw, stride = zlib.decompress(idat), width * channels
    rows: list[tuple[int, int, int]] = []
    prev = bytearray(stride)
    for y in range(height):
        line = bytearray(raw[y * (stride + 1) + 1:(y + 1) * (stride + 1)])
        filt = raw[y * (stride + 1)]
        for x in range(stride):
            left = line[x - channels] if x >= channels else 0
            up, up_left = prev[x], (prev[x - channels] if x >= channels else 0)
            if filt == 1:
                line[x] = (line[x] + left) & 0xFF
            elif filt == 2:
                line[x] = (line[x] + up) & 0xFF
            elif filt == 3:
                line[x] = (line[x] + (left + up) // 2) & 0xFF
            elif filt == 4:
                p = left + up - up_left
                pa, pb, pc = abs(p - left), abs(p - up), abs(p - up_left)
                line[x] = (line[x] + (left if pa <= pb and pa <= pc else up if pb <= pc else up_left)) & 0xFF
        rows.extend((line[x], line[x + 1], line[x + 2]) for x in range(0, stride, channels))
        prev = line
    return width, height, rows


def presented_pixels(page: Page, host_name: str) -> tuple[int, int, list[tuple[int, int, int]]]:
    """Decoded presented pixels of one host's canvas (the screenshot reads the element's own
    presented bitmap, so this is the window-path evidence, not a readback of an offscreen target)."""
    shot = page.locator(f"#{host_name} canvas").first.screenshot()
    return _png_pixels(shot)


def assert_presented_canvas(page: Page, host_name: str) -> None:
    """The presented canvas itself must hold drawn pixels, not only the backend name and DOM labels.

    A blank (clear-colour-only) canvas passes every label/role assertion, so screenshot the canvas
    element (its own presented pixels, labels excluded) and require lit, varied content.
    """
    shot = page.locator(f"#{host_name} canvas").first.screenshot()
    width, height, pixels = _png_pixels(shot)
    # Channels and cells of a 4x4 grid are counted apart: one that drew nothing
    # would not show in the figures of the whole frame.
    lit = [p for p in pixels if max(p) > 60]
    distinct = len(set(lit))
    ch_lit = [sum(1 for p in pixels if p[c] > 60) for c in range(3)]
    def frac_in_cell(cx: int, cy: int) -> float:
        x0, x1 = int(width*cx/4), int(width*(cx+1)/4)
        y0, y1 = int(height*cy/4), int(height*(cy+1)/4)
        cell=[pixels[y*width+x] for y in range(y0,y1) for x in range(x0,x1)]
        return sum(1 for p in cell if max(p)>60)/max(1,len(cell)) if cell else 0.0
    # The topology always has something in the centre. The scope has rows across the canvas.
    centre = frac_in_cell(1,1) + frac_in_cell(2,1) + frac_in_cell(1,2) + frac_in_cell(2,2)
    # A share of the canvas: 100 pixels alone are next to nothing at a width of 1440.
    min_lit = max(100, int(0.001 * len(pixels))) if pixels else 100
    assert width > 0 and height > 0 and len(lit) >= min_lit and distinct >= 8, (
        f"presented #{host_name} canvas holds {len(lit)} lit pixels in {distinct} colours "
        f"({width}x{height}): the frame is blank or only the clear colour presented"
    )
    # The traces are cyan and white, the lamps of the map cyan and green: both have green and blue. Amber and the
    # route give the map red as well.
    assert ch_lit[1] >= 20 and ch_lit[2] >= 20, f"presented #{host_name} canvas channel lit counts {ch_lit}: G/B drew nothing"
    if host_name == "topology":
        assert ch_lit[0] >= 20, f"presented topology canvas R lit {ch_lit[0]}: route/amber drew nothing"
    assert centre > 0.002, f"presented #{host_name} canvas centre lit fraction {centre:.4f}: picture missing in middle (stale/cropped frame?)"
    if host_name == "topology":
        # Each cell by itself: in half a frame one lit quarter would lift the sum over the limit.
        for cx, cy in ((1, 1), (2, 1), (1, 2), (2, 2)):
            assert frac_in_cell(cx, cy) > 0.0005, (
                f"presented #{host_name} canvas centre cell ({cx},{cy}) lit fraction "
                f"{frac_in_cell(cx, cy):.4f}: picture missing in one quadrant (stale/cropped frame?)"
            )
    print(f"Presented {host_name} canvas: {len(lit)} lit pixels, {distinct} colours ({width}x{height}) ch={ch_lit} centre={centre:.4f}", flush=True)


ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent
# For a step that waits on sortie or a machine: the server gives one SSH answer 60 s, while
# the defaults (5 s to expect, 10 s to act) fit what the page does by itself.
ANSWER_MS = 60_000


def wait_until(page: Page, expression: str, arg: object = None) -> None:
    """Asks the page until `expression` is true. `page.wait_for_function` asks a second time with `eval`, which the page's CSP refuses."""
    until = time.monotonic() + ANSWER_MS / 1000
    while not page.evaluate(expression, arg):
        assert time.monotonic() < until, f"still false after {ANSWER_MS} ms: {expression}"
        page.wait_for_timeout(50)


# Pairs of the elements given that lie on each other.
OVERLAPS = """els => {
    const boxes = els.filter(e => e.checkVisibility()).map(e => [e, e.getBoundingClientRect()]);
    return boxes.flatMap(([a, p], i) => boxes.slice(i + 1).filter(([b, q]) => !a.contains(b) && !b.contains(a)
        && Math.min(p.right, q.right) - Math.max(p.left, q.left) > 1 && Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > 1)
        .map(([b]) => [a, b].map(e => e.id || e.className || e.textContent).join(" on ")));
}"""


def exercise(page: Page, base: str, token: str, checkout: Path, output: Path) -> None:
    def capture(name: str) -> None:
        page.screenshot(path=output / f"{name}.png", animations="disabled")

    assert page.request.get(base + "/api/sessions").status == 401
    with page.expect_response("**/api/sessions", timeout=ANSWER_MS):  # after the first request built the page
        page.goto(f"{base}/login#{token}")
    expect(page).to_have_url(base + "/")
    expect(page.locator("#fleet .pick")).to_have_count(6)
    expect(page.locator("#dashboard .dash-row", has_text="running: ")).to_have_count(6)
    topology = page.get_by_label("Topology view", exact=True)
    tiles = page.locator("#lanes button[data-machine]")
    expect(tiles).to_have_count(6)
    expect(page.locator("#lanes .station strong")).to_have_text(["grok", "build-01"])
    expect(page.locator("#visible-count")).to_have_text("6")
    expect(page.locator("#sync-time")).to_contain_text("Updated")
    rates = page.locator("#lanes .spot .rate b")
    expect(rates).to_have_count(6, timeout=ANSWER_MS)
    # Every rate stands under its machine, so the note names no fastest one; the scale ends at or above it.
    fastest = max(rates.evaluate_all("els => els.map(el => parseFloat(el.textContent) * (el.textContent.endsWith('k') ? 1000 : 1))"))
    expect(page.locator("#map-note")).to_have_text("Height is tok/s")
    assert float(page.locator("#lanes .scale").first.inner_text().replace("k", "e3")) >= fastest
    # The fleet's rate over time reads by keyboard, and a poll that rebuilds the page leaves the playhead where it is.
    chart = page.get_by_role("slider", name=re.compile(r"^Rate in ten-minute steps, last .+, peak .+ tok.s$"))
    chart.focus()
    chart.press("ArrowLeft")
    chart.press("ArrowLeft")
    said = page.locator(".rate-head p").last
    at, read = chart.get_attribute("aria-valuenow"), chart.get_attribute("aria-valuetext")
    assert "tok/s, " in read and said.inner_text() == read, (read, said.inner_text())
    with page.expect_response("**/api/sessions", timeout=ANSWER_MS):
        page.evaluate("document.querySelector('#refresh-fleet').click()")
    expect(page.locator("#refresh-fleet")).to_be_enabled(timeout=ANSWER_MS)
    expect(chart).to_be_focused()
    expect(chart).to_have_attribute("aria-valuenow", at)
    assert said.inner_text() == chart.get_attribute("aria-valuetext"), "the poll took the reading of the playhead"  # its time moves with the clock
    chart.blur()
    expect(said).to_contain_text("Peak ")
    tiles.first.hover()
    expect(page.locator("#topo-tip")).to_contain_text("ledger")
    page.mouse.move(0, 0)
    expect(page.locator("#topo-tip")).to_be_hidden()
    with page.expect_response("**/api/sessions", timeout=ANSWER_MS), page.expect_request("**/api/sessions"):
        page.get_by_role("button", name="Refresh fleet").click()
    expect(page.locator("#refresh-fleet")).to_be_enabled(timeout=ANSWER_MS)
    capture("01-fleet")
    sidebar = page.locator(".fleet")
    machine_toggle = page.get_by_role("button", name=re.compile(r"^(Show|Hide) Machines panel$"))
    machine_toggle.click()
    expect(sidebar).to_be_hidden()
    page.keyboard.press("/")
    expect(page.locator("#fleet-filter")).to_be_focused()
    for name, selector, axis, key in (("Machines", ".fleet", "width", "ArrowRight"),
                                      ("Topology", ".map", "height", "ArrowDown")):
        grip = page.get_by_role("separator", name=name + " panel resize")
        pane = page.locator(selector)
        original = pane.evaluate(f"el => el.getBoundingClientRect().{axis}")
        grip.press(key)
        assert pane.evaluate(f"el => el.getBoundingClientRect().{axis}") > original
        grip.press("Home")
        rect = grip.bounding_box()
        assert rect
        x, y = rect["x"] + rect["width"] / 2, rect["y"] + rect["height"] / 2
        edge = pane.evaluate("el => { const r = el.getBoundingClientRect(); return [r.right, r.bottom] }")
        assert 0 <= (x - edge[0] if axis == "width" else y - edge[1]) <= 16
        page.mouse.move(x, y)
        page.mouse.down()
        page.mouse.move(x + 45, y + 45)
        page.mouse.up()
        assert pane.evaluate(f"el => el.getBoundingClientRect().{axis}") > original
        grip.dblclick()
        assert pane.evaluate(f"el => el.getBoundingClientRect().{axis}") == original
    map_toggle = page.get_by_role("button", name=re.compile(r"^(Show|Hide) Topology panel$"))
    map_toggle.click()
    machine_toggle.click()
    expect(page.locator(".map")).to_be_hidden()
    assert page.locator("#machine").evaluate("el => el.clientWidth > innerWidth * 0.9")
    machine_toggle.click()
    map_toggle.click()
    # The palette: a machine, an action on one not open, a control of the page, and the focus back where it was.
    page.locator("#fleet-filter").focus()
    palette = page.locator("#palette")
    query, chosen = page.locator("#palette-query"), palette.locator("[aria-selected=true]")
    page.keyboard.press("Control+k")
    expect(query).to_be_focused()
    page.keyboard.press("Escape")
    expect(palette).to_be_hidden()
    expect(page.locator("#fleet-filter")).to_be_focused()
    page.locator("#open-palette").click()
    query.press_sequentially("storefr")
    expect(chosen).to_contain_text("storefront")
    query.press("Enter")
    expect(page.locator("#machine-title")).to_contain_text("storefront")
    expect(page.locator("#machine-title")).to_be_focused()
    page.keyboard.press("Control+k")
    query.press_sequentially("release ledger")
    expect(palette.get_by_role("option")).to_have_count(1)
    query.press("Enter")
    expect(page.locator("#machine-title")).to_contain_text("ledger")
    expect(page.locator("#confirm-title")).to_have_text("Release ledger?")
    expect(page.locator("#confirm-cancel")).to_be_focused()
    page.keyboard.press("Control+k")  # a question is open: no second dialog over it
    expect(palette).to_be_hidden()
    page.locator("#confirm-cancel").click()
    page.keyboard.press("Control+k")
    query.press_sequentially("fleet summary")
    query.press("Enter")
    expect(page.locator("#machine-title")).to_have_text("Fleet summary")
    page.locator("#action-status").evaluate("e => { e.textContent = '' }")
    for mode, heading in (("profile", "gauntlet"), ("repo", "docs"), ("state", "Running"), ("backend", "grok")):
        topology.select_option(mode)
        expect(tiles).to_have_count(6)
        expect(page.locator("#lanes .station strong").filter(has_text=heading).first).to_be_visible()
    topology.select_option("links")
    expect(page.locator("#topology canvas").first).to_be_visible()
    if os.environ.get("TEST_FULL_GRAPHICS") != "1":
        # A run that leaves this part out must not read as one that passed it.
        print("SKIP full-graphics connections scenario: TEST_FULL_GRAPHICS is not 1 (set it to require WebGPU/WebGL2; see docs/browser-e2e.md)", flush=True)
    if os.environ.get("TEST_FULL_GRAPHICS") not in (None, "", "1"):
        # ``true``, ``yes`` or `` 1`` was meant to turn it on, and would run
        # neither part. Unset or empty leaves it out, ``1`` runs it.
        raise RuntimeError(
            f"TEST_FULL_GRAPHICS={os.environ.get('TEST_FULL_GRAPHICS')!r} is not 1; "
            "set TEST_FULL_GRAPHICS=1 to require WebGPU/WebGL2, or unset it "
            "for the default Plain walkthrough (see docs/browser-e2e.md)"
        )
    if os.environ.get("TEST_FULL_GRAPHICS") == "1":
        # Full must change the pixels, not only the name of the renderer. The Plain frame comes
        # first and is checked as well. Both draw the same shapes, colors and layout, and Full adds depth.
        page.get_by_role("radio", name="Plain").check()
        expect(page.locator("#renderer")).to_have_text("Canvas 2D")
        plain_width, plain_height, plain_pixels = presented_pixels(page, "topology")
        assert_presented_canvas(page, "topology")
        page.get_by_role("radio", name="Full").check()
        expect(page.locator("#renderer")).to_have_text(re.compile(r"^(WebGL2|WebGPU)$"), timeout=15000)
        print("Full renderer:", page.locator("#renderer").inner_text(), flush=True)
        # The name of the renderer and those over the canvas are there after a failed frame too.
        expect(tiles).to_have_count(6)
        page.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")
        assert_presented_canvas(page, "topology")
        full_width, full_height, full_pixels = presented_pixels(page, "topology")
        assert (full_width, full_height) == (plain_width, plain_height), (
            f"topology canvas size changed across the Plain->Full switch "
            f"{(plain_width, plain_height)} -> {(full_width, full_height)}"
        )
        differing = sum(1 for a, b in zip(plain_pixels, full_pixels) if a != b)
        assert differing > 0.001 * len(full_pixels), (
            f"Full presented {differing} pixels different from Plain of {len(full_pixels)}: "
            "turning Full on changed no pixels (silent fallback or one path drew both frames)"
        )
        print(f"Full-vs-Plain topology pixels differ in {differing} of {len(full_pixels)}", flush=True)
        host = page.locator("#topology")
        grip = page.get_by_role("separator", name="Topology panel resize")
        for _ in range(5):
            grip.press("ArrowDown")
        expect(tiles.filter(has_text="ledger")).to_be_visible()
        expect(host.locator(".station").filter(has_text="4/4\u00a0running")).to_be_visible()
        assert host.locator(".station > *").evaluate_all("els => els.every(el => el.scrollWidth <= el.clientWidth)")
        storefront = tiles.filter(has_text="storefront")
        label = storefront.locator("strong").bounding_box()
        assert label and label["width"] > 0 and label["height"] > 0
        # A double click picks the machine once: its second click must not take the pick back.
        page.mouse.dblclick(label["x"] + 12, label["y"] + label["height"] / 2)
        expect(page.locator("#machine-title")).to_contain_text("storefront")
        expect(storefront).to_have_attribute("aria-pressed", "true")
        page.locator("#back-to-summary").click()
        tiles.last.focus()
        page.keyboard.press("Home")
        expect(page.locator("#topo-live")).to_have_text("1 of 6")
        expect(tiles.first).to_be_focused()
        page.keyboard.press("Enter")
        expect(page.locator("#machine-title")).to_contain_text("ledger")
        expect(page.locator("#v-mem")).to_contain_text("GiB", timeout=ANSWER_MS)
        assert_presented_canvas(page, "scope")
        page.locator("#back-to-summary").click()
        expect(tiles.first).to_be_focused()
        page.evaluate("window.scrollTo(0, 0)")
        page.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")
        capture("08-connections")
        grip.press("Home")
        assert_presented_canvas(page, "topology")
        # Resize and restore must match pixel-for-pixel (under reduced motion so nothing animates).
        page.emulate_media(reduced_motion="reduce")
        for _ in range(3):
            shown = page.locator("#lanes").inner_text()
            grip.press("Home")
            full_width, full_height, full_pixels = presented_pixels(page, "topology")
            for _ in range(5):
                grip.press("ArrowDown")
            expect(page.locator("#topology canvas").first).not_to_have_js_property("clientHeight", full_height)
            grip.press("Home")
            resized_width, resized_height, resized_pixels = presented_pixels(page, "topology")
            if page.locator("#lanes").inner_text() == shown:
                break  # else new figures came in between
        page.emulate_media(reduced_motion="no-preference")
        assert (resized_width, resized_height) == (full_width, full_height), (
            f"topology canvas size changed across resize {(full_width, full_height)} -> {(resized_width, resized_height)}"
        )
        assert resized_pixels == full_pixels, (
            "resizing away and back did not restore the same presented topology pixels: "
            "a stretched GPU target of the old size, or a restore that is half drawn"
        )
        # A lost graphics device says so once, and picking Full again clears the line.
        if page.locator("#renderer").inner_text() == "WebGL2":
            page.locator("#topology canvas, #scope canvas").evaluate_all(
                "els => els.forEach(c => c.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext())")
            line = page.locator("#action-status")
            expect(line).to_have_text("GPU lost. Using plain graphics.")
            expect(page.locator("#renderer")).to_have_text("Canvas 2D")
            expect(page.locator("#toasts")).not_to_contain_text("GPU lost")
            page.get_by_role("radio", name="Full").check()
            expect(line).to_have_text("")
            expect(page.locator("#renderer")).to_have_text("WebGL2", timeout=15000)
        page.get_by_role("radio", name="Plain").check()
        expect(page.locator("#renderer")).to_have_text("Canvas 2D")
        expect(host.locator("canvas")).to_have_count(1)
        expect(tiles).to_have_count(6)
    topology.select_option("auto")
    expect(tiles.first).to_be_visible()
    tiles.first.press("Enter")
    expect(page.locator("#machine-title")).to_be_focused()
    page.locator("#back-to-summary").press("Enter")
    expect(tiles.first).to_be_focused()
    view = page.locator("#fleet-view")
    page.locator("#fleet input").first.check()
    view.select_option("gauntlet")
    expect(page.get_by_role("table", name="Review queue")).to_be_visible()
    expect(page.locator("#fleet input:checked")).to_have_count(0)
    view.select_option("")
    expect(page.get_by_role("heading", name="Fleet mix")).to_be_visible()
    page.locator("#fleet input").first.check()
    page.locator("#fleet-filter").fill("storefront")
    expect(page.locator("#visible-count")).to_have_text("1")
    expect(page.locator("#bulk-count")).to_have_text("0 of 1 visible selected, plus 1 hidden")
    page.locator('[data-lamp="running"]').click()
    expect(page.locator("#filter-count")).to_have_text("1 of 6 · running")
    page.locator("#fleet-filter").fill("no-such-repository")
    expect(page.locator("#lanes")).to_contain_text("Clear the filters")
    page.locator("#clear-filters").click()
    expect(page.locator("#fleet-filter")).to_be_focused()
    expect(page.locator("#fleet .pick")).to_have_count(6)
    expect(page.locator("#fleet-scope")).to_be_hidden()
    page.locator("#fleet input").first.uncheck()
    sort = page.locator("#fleet-sort")
    sort.select_option("oldest")
    expect(page.locator("#fleet .repo").first).to_have_text("docs")
    sort.select_option("state")
    for width in (320, 390, 1024, 1440):
        page.set_viewport_size({"width": width, "height": 960})
        # Labels, not scrollWidth: the plate of the current one leans over its button's edges.
        assert page.locator(".bar-actions button:visible").evaluate_all(
            "buttons => buttons.every(b => { const r = document.createRange(); r.selectNodeContents(b); const [t, o] = [r, b].map(x => x.getBoundingClientRect()); return t.left >= o.left && t.right <= o.right; })"), width
        assert page.locator(".bar-actions").evaluate("nav => nav.scrollWidth <= nav.clientWidth"), width
        assert page.locator(".time-axis").evaluate_all(f"axes => axes.flatMap(axis => ({OVERLAPS})([...axis.children]))") == [], width
        expect(page.locator("#totals")).to_be_visible()
        assert page.locator("#totals").evaluate("el => el.scrollWidth <= el.clientWidth")
        assert page.locator("#lanes").evaluate("el => el.scrollWidth <= el.clientWidth")
        assert page.locator("#fleet").evaluate("el => el.scrollWidth <= el.clientWidth")
        # Through the list: a refresh replaces its rows, and a removed one is 0 wide.
        assert page.locator("#fleet").evaluate("el => el.querySelector('.pick .repo').clientWidth > 60")
        expect(page.locator("#bulk-release")).to_be_hidden()
        page.locator("#fleet input").first.check()
        expect(page.locator("#bulk-release")).to_be_enabled()
        assert page.locator(".bulk").evaluate("el => el.scrollWidth <= el.clientWidth")
        page.locator("#fleet input").first.uncheck()
    page.evaluate("window.scrollTo(0, 0)")

    page.locator("#open-resources").click()
    resources = page.get_by_role("dialog", name="Fleet resources")
    expect(resources.get_by_role("status")).to_have_text(
        "Sampled 6 of 6 machines", timeout=20_000
    )
    expect(resources.locator("tbody tr")).to_have_count(6)
    expect(resources.locator("tbody")).to_contain_text("%")
    assert resources.locator("tbody td").evaluate_all(
        "cells => cells.every(c => c.textContent.endsWith('%') === !!c.querySelector('.bar-meter'))")
    names = resources.locator("tbody tr th")
    ascending = names.all_text_contents()
    assert len(ascending) == 6
    resources.get_by_role("button", name="Machine", exact=True).click()
    expect(names).to_have_text(ascending[::-1])
    # Every reading is in view at every width: no column scrolls out at the side.
    for width in (320, 375, 768, 1024, 1440):
        page.set_viewport_size({"width": width, "height": 812})
        assert resources.locator(".dialog-body").evaluate("el => el.scrollWidth <= el.clientWidth"), width
        assert resources.locator("tbody tr").first.locator("td:visible").count() == 7, width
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
    expect(page.locator("#fleet .pick")).to_be_focused()
    expect(page.locator("#fleet-filter")).to_have_value("acme/ledger")
    page.set_viewport_size({"width": 390, "height": 844})
    page.locator("#fleet .pick").press("Enter")
    expect(page.locator("#machine-title")).to_be_focused()
    expect(page.locator("#machine-title")).to_be_in_viewport()
    expect(page.locator("#v-mem")).to_contain_text("GiB", timeout=ANSWER_MS)
    page.locator("#machine").evaluate("el => el.scrollIntoView({behavior: 'instant', block: 'start'})")
    capture("09-mobile-detail")
    expect(page.locator("#run-card .figure")).to_have_count(6)
    # The figures of the run stand above the charts on a phone too, on one grid.
    tops = [box["y"] for box in (page.locator(part).first.bounding_box() for part in ("#run-card", "#telemetry-title", ".instrument", "#run-agents")) if box]
    assert len(tops) == 4 and tops == sorted(tops), tops
    assert len(set(page.locator("#run-card .figure").evaluate_all("els => els.map(e => e.getBoundingClientRect().left)"))) == 2
    expect(page.locator("#run-traces .trace b")).to_have_text(["1", "2", "1"])
    # The rate may change between two answers, and the page asks once a minute: they agree in the end.
    shown = page.locator("#run-card .figure-value").first
    until = time.monotonic() + 2 * ANSWER_MS / 1000
    while True:
        run = page.request.get(base + "/api/gauntlet?ids=20261101-090000", timeout=ANSWER_MS).json()["machines"]["20261101-090000"]
        rate = run["live"] if run["live"] is not None else run["tokPerS"]
        want = str(int(rate + 0.5)) if rate < 1000 else f"{rate / 1000:.1f}k"
        if shown.inner_text() == want:
            break
        assert time.monotonic() < until, (shown.inner_text(), want)
        page.wait_for_timeout(1000)
    page.locator("#run-card").screenshot(path=output / "10-mobile-metrics.png")
    for width in (320, 390):
        page.set_viewport_size({"width": width, "height": 844})
        for panel in ("#run-card", "#run-agents", "#run-traces", "#machine-actions"):
            assert page.locator(panel).evaluate("el => el.scrollWidth <= el.clientWidth"), (panel, width)
        assert page.locator("#machine-actions button:visible").evaluate_all(
            "buttons => buttons.every(b => b.offsetHeight >= 44 && b.scrollWidth <= b.clientWidth)")
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), width
    # Twice the usual text size on a phone, from the browser's own setting: nothing is cut and nothing scrolls sideways.
    sizes = page.context.new_cdp_session(page)
    sizes.send("Page.setFontSizes", {"fontSizes": {"standard": 32, "fixed": 26}})
    for width in (360, 390):
        page.set_viewport_size({"width": width, "height": 844})
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), f"the page scrolls sideways at {width}px with large text"
        cut = page.evaluate("""() => [...document.querySelectorAll("#open-launch, .bar-actions button, #clear-filters, #fleet .rate, #fleet .age, .activity-newest")]
            .filter((e) => {
                const r = e.getBoundingClientRect();
                if (!r.width && !r.height) return false;
                if (r.right > innerWidth || r.left < 0) return true;
                if (getComputedStyle(e).display === "inline") return false;
                if (e.hasAttribute("aria-current")) {
                    const c = document.createRange();
                    c.selectNodeContents(e);
                    const cr = c.getBoundingClientRect();
                    return cr.right > r.right + 1 || cr.left < r.left - 1;
                }
                return e.scrollWidth > e.clientWidth + 1;
            }).map((e) => e.id || e.className || e.textContent)""")
        assert not cut, f"cut at {width}px with large text: {cut}"
    sizes.send("Page.setFontSizes", {"fontSizes": {"standard": 16, "fixed": 13}})
    page.locator("#back-to-summary").click()
    expect(page.locator("#fleet .pick")).to_be_in_viewport()
    sizes.send("Page.setFontSizes", {"fontSizes": {"standard": 32, "fixed": 26}})
    page.set_viewport_size({"width": 360, "height": 844})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), "the start page scrolls sideways at 360px with large text"
    sizes.send("Page.setFontSizes", {"fontSizes": {"standard": 16, "fixed": 13}})
    sizes.detach()
    page.set_viewport_size({"width": 390, "height": 844})
    page.locator("#fleet .pick").press("Enter")
    machine_toggle.click()
    page.locator("#back-to-summary").click()
    expect(page.locator("#machine-title")).to_be_focused()
    machine_toggle.click()
    page.set_viewport_size({"width": 1440, "height": 960})
    page.locator("#fleet .pick").click()
    expect(page.locator("#machine-title")).to_contain_text("ledger")
    expect(page.locator("#v-mem")).to_contain_text("GiB", timeout=ANSWER_MS)
    page.locator("#jump-telemetry").click()
    expect(page.locator("#telemetry-title")).to_be_focused()
    expect(page.locator("#telemetry-title")).to_be_in_viewport()
    page.locator("#overview").click()
    expect(page.locator("#machine-body")).to_be_hidden()
    expect(page.locator("#fleet-filter")).to_have_value("acme/ledger")
    page.locator("#fleet .pick").click()
    # The logo leads to the start page: no machine open, the whole fleet listed, and no reload, which would close terminals.
    page.evaluate("window.notReloaded = true")
    page.get_by_role("link", name="sortie manager").click()
    expect(page.locator("#machine-body")).to_be_hidden()
    expect(page.locator("#machine-title")).to_have_text("Fleet summary")
    expect(page.locator("#machine-title")).to_be_focused()
    expect(page.locator("#fleet-filter")).to_have_value("")
    assert page.locator("#fleet .pick").count() > 1
    assert page.evaluate("window.notReloaded && location.pathname + location.hash") == "/"
    view.select_option("gauntlet")
    expect(page.locator("#machine-title")).to_have_text("gauntlet overview")
    page.get_by_role("link", name="sortie manager").press("Enter")
    expect(page.locator("#machine-title")).to_have_text("Fleet summary")
    expect(view).to_have_value("")
    page.locator("#fleet-filter").fill("acme/ledger")
    expect(page.locator("#fleet .pick")).to_have_count(1)
    page.locator("#fleet .pick").click()
    page.get_by_text("Job timeline", exact=True).click()
    expect(page.locator("#job-timeline-results")).to_contain_text("started", timeout=ANSWER_MS)

    page.get_by_role("button", name="Open artifacts for ledger", exact=True).click()
    artifacts = page.get_by_role("dialog", name="Session artifacts")
    expect(artifacts.get_by_label("File")).to_have_value("report.txt", timeout=ANSWER_MS)
    artifacts.get_by_role("button", name="Preview text").click()
    expect(page.locator("#artifact-preview")).to_have_text("fixture report ok", timeout=ANSWER_MS)
    capture("03-artifact")
    with page.expect_download(timeout=ANSWER_MS) as received:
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
    # A refused launch says why, at the field it is about, and the form stays. The browser hides the server's answer to a refused socket.
    launch.get_by_label("Checkout").fill(str(checkout / "missing"))
    launch.locator("#launch-backend").select_option("grok")
    launch.locator("#launch-profile").select_option("shell")
    launch.get_by_role("button", name="Launch", exact=True).click()
    expect(launch.get_by_label("Checkout")).to_have_accessible_description(re.compile("^Checkout does not exist: .*missing"), timeout=ANSWER_MS)
    expect(launch.get_by_label("Checkout")).to_be_focused()
    expect(launch.locator("#launch-status")).to_have_text("Nothing was launched. Correct the marked field.")
    expect(page.get_by_role("tab")).to_have_count(0)
    launch.get_by_label("Checkout").fill(str(checkout))
    expect(launch.locator("#launch-refusal")).to_have_count(0)
    launch.locator("#launch-backend").select_option("grok")
    launch.locator("#launch-profile").select_option("shell")
    launch.locator("#launch-count").fill("2")
    expect(page.locator("#launch-attach")).to_be_disabled()
    launch.get_by_role("button", name="Launch", exact=True).click()
    queue = page.get_by_role("dialog", name="Provisioning queue")
    expect(queue.get_by_text(f"2 of 2 machines from {checkout.name} started")).to_be_visible(timeout=ANSWER_MS)
    capture("04-provisioning")

    sessions = page.request.get(base + "/api/sessions", timeout=ANSWER_MS).json()
    for n, item in enumerate(sessions["items"], 1):
        item.update(profile="blender", name=f"render-{n:02}", machine="running")
        started, total = [(0, 25), (8, 10), (12, 25), (16, 25), (24, 40), (0, 0)][n - 1]
        label = f"frame {started} of 1 to {total}" if started else "waiting for the first frame"
        cards = [] if not total else [dict(kind="progress", title="Render", done=started,
                                          total=total, label=label)]
        page.route(f"**/sessions/{item['id']}/probe?profile=blender",
                   lambda route, *, rows=cards: route.fulfill(json={"cards": rows}))
    page.route("**/api/sessions", lambda route: route.fulfill(json=sessions))
    page.goto(base + "/")
    view.select_option("blender")
    farm = page.get_by_role("table", name="Render farm")
    expect(farm.locator("tbody tr")).to_have_count(6)
    expect(page.get_by_text("60 / 125", exact=True)).to_be_visible(timeout=30000)
    expect(farm.get_by_text("no frame range")).to_have_count(1)
    workers = page.get_by_label("Render workers", exact=True)
    workers.select_option("Waiting for first frame", timeout=30000)  # disabled until the first scan ends
    expect(farm.locator("tbody tr:visible")).to_have_count(1)
    expect(farm.locator("tbody tr:visible")).to_contain_text("render-01")
    workers.select_option("No frame range")
    expect(farm.locator("tbody tr:visible")).to_contain_text("render-06")
    workers.select_option("Probe unavailable")
    expect(farm.locator("tbody tr:visible")).to_have_count(0)
    workers.select_option("")
    farm.get_by_role("button", name="Sort by Frame progress", exact=True).click()
    expect(farm.locator("tbody tr").first).to_contain_text("render-02")
    expect(farm.locator("tbody tr").last).to_contain_text("render-06")
    farm.get_by_role("button", name="Sort by Frame progress, descending", exact=True).click()
    expect(farm.locator("tbody tr").first).to_contain_text("render-01")
    farm.get_by_role("button", name="Sort by Frame progress, ascending", exact=True).click()
    capture("05-render-farm")
    render_toggle = page.locator("summary").filter(has_text="Render farm")
    render_toggle.press("Enter")
    expect(farm).to_be_hidden()
    page.locator("#fleet-sort").select_option("oldest")
    expect(farm).to_be_hidden()
    render_toggle.press("Space")
    expect(farm).to_be_visible()
    expect(render_toggle).to_be_focused()
    assert page.get_by_text("60 / 125", exact=True).is_visible()
    expect(farm.locator("tbody tr").first).to_contain_text("render-06")
    timeline = page.locator("#dashboard summary").filter(has_text="Sessions")
    starts = page.locator("#dashboard .dash-row", has_text="running: ")
    expect(starts).to_have_count(6)
    timeline.click()
    expect(starts.first).to_be_hidden()
    capture("05-folded-charts")
    timeline.click()
    cpu = farm.get_by_role("button", name="Sort by CPU", exact=True)
    cpu.click()
    expect(farm.locator("th[aria-sort=descending]")).to_contain_text("CPU")
    farm.get_by_role("button", name="Sort by CPU, descending", exact=True).click()
    expect(farm.locator("th[aria-sort=ascending]")).to_contain_text("CPU")
    farm.get_by_role("button", name="Sort by CPU, ascending", exact=True).click()
    expect(farm.locator("tbody tr").first).to_contain_text("render-06")
    page.get_by_role("button", name="Refresh readings").click(timeout=30000)  # disabled while a scan runs
    expect(page.locator('svg[aria-label^="CPU averages by scan"]')).to_be_visible(timeout=30000)
    expect(page.locator('svg[aria-label^="GPU averages by scan"]')).to_have_count(0)
    map_toggle.click()
    page.locator("#machine").evaluate("el => el.scrollTop = 0")
    capture("05-trends")
    map_toggle.click()
    machine_toggle.click()
    worker_button = farm.locator("tbody button").last
    worker_button.press("Enter")
    expect(page.locator("#machine-title")).to_be_focused()
    page.locator("#back-to-summary").click()
    expect(worker_button).to_be_focused()
    expect(view).to_have_value("blender")
    machine_toggle.click()
    view.select_option("")
    expect(farm).to_have_count(0)

    for item in sessions["items"]:
        item.update(profile="k0s", name=None)
    worker = dict(kind="kv", title="Worker", rows=[["Kubelet health", "ok"]])
    for n, item in enumerate(sessions["items"]):
        rows = [[f"peer-{j}", "peer relay lab"] for j in range(4)]
        paths = ["Peer relay"] * 4
        if n == 0:
            rows.append(["worker-z", "DERP sin"])
            paths.append("DERP")
        peers = dict(kind="kv", title="Tailscale paths", rows=rows, paths=paths)
        page.route(f"**/sessions/{item['id']}/probe?profile=k0s",
                   lambda route, *, card=peers: route.fulfill(json={"cards": [worker, card]}))
    page.goto(base + "/")
    view.select_option("k0s")
    cluster = page.get_by_role("table", name="Kubernetes workers")
    expect(cluster.get_by_role("cell", name="ok", exact=True)).to_have_count(6, timeout=30000)
    # The plan of the lab is drawn twice, and the width of the card picks one.
    relay = page.get_by_text("EC2 peer relay")
    expect(relay.filter(visible=True)).to_have_count(1)
    # Paths appear once every machine is sampled: two rounds of 2 s telemetry frames.
    expect(page.get_by_text("Peer paths: 24 peer relay, 1 DERP")).to_be_visible(timeout=30000)
    path_filter = page.get_by_label("Workers by peer path")
    path_filter.select_option("DERP")
    expect(cluster.locator("tbody tr:visible")).to_have_count(1)
    expect(cluster.get_by_text("worker-z: DERP sin")).to_be_visible()
    map_toggle.click()
    capture("06-cluster")
    map_toggle.click()
    path_filter.select_option("Peer relay")
    expect(cluster.locator("tbody tr:visible")).to_have_count(6)
    page.set_viewport_size({"width": 390, "height": 844})
    expect(relay.filter(visible=True)).to_have_count(1)
    plan = page.locator(".plan:visible")
    assert plan.evaluate("""(plan) => {
        const card = plan.closest(".card").getBoundingClientRect();
        return [...plan.querySelectorAll("rect, text")].every((e) => { const r = e.getBoundingClientRect(); return r.left >= card.left && r.right <= card.right; });
    }"""), "the plan of the lab is cut off on a phone"
    assert plan.evaluate("(p) => Math.min(...[...p.querySelectorAll('text')].map((t) => parseFloat(t.getAttribute('font-size')) * p.getScreenCTM().a))") >= 11
    page.set_viewport_size({"width": 1440, "height": 960})

    seed = sessions["items"][0]
    sessions["items"] = []
    page.goto(base + "/")
    expect(page.locator("#lanes")).to_contain_text("Machines you launch appear here.")
    # One heading and one place that says what to do.
    expect(page.locator("#machine-title")).to_have_text("No machines yet")
    expect(page.get_by_role("button", name=re.compile("^Launch"))).to_have_count(2)  # the header's and the second step's
    expect(page.locator("#dashboard button.primary, .fleet-tools:visible")).to_have_count(0)
    sessions["items"] = [
        dict(seed, id=f"20261101-09{n // 60:02}{n % 60:02}", name=f"worker-{n:02}",
             profile="shell" if n < 32 else "custom" if n < 61 else "ghrunner",
             machine="failed" if n == 51 else "running")
        for n in range(69)
    ]
    page.goto(base + "/")
    expect(tiles).to_have_count(69)
    # Every machine is on the map, inside it, with none behind a fold.
    expect(page.locator("#lanes button[data-machine]:visible")).to_have_count(69)
    assert page.locator("#lanes").evaluate("el => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth")
    capture("07-large-fleet")
    topology.select_option("state")
    expect(page.locator("#lanes strong").first).to_have_text("Failed")
    sidebar_grip = page.get_by_role("separator", name="Machines panel resize")
    sidebar_grip.press("ArrowRight")
    resized = sidebar.evaluate("el => el.clientWidth")
    page.reload()
    expect(sidebar_grip).to_be_visible()
    assert sidebar.evaluate("el => el.clientWidth") == resized

    # Exercise every profile without opening remote collectors.
    profiles = ("shell devcontainer code-server jupyter gauntlet paseo docker buildkit playwright "
                "postgres redis ollama vllm ray ghrunner blender nomad k0s bench geekbench custom").split()
    sessions["items"] = [
        dict(seed, id=f"20261102-0910{n:02}", profile=name, name=f"{name}-01", machine="running",
             repo="acme/worker", branch="feature/long-running-jobs")
        for n, name in enumerate(profiles)
    ]
    sample = dict(cpuPct=42, memUsedKiB=45, memTotalKiB=100, gpuPct=72, gpuMemoryUsedMiB=8,
                  gpuMemoryTotalMiB=16, gpuTemperatureC=65, diskReadBps=1048576, diskWriteBps=524288,
                  netRxBps=4096, netTxBps=2048, fs=[dict(mount="/", sizeKiB=100, usedKiB=67)])
    page.route_web_socket("**/ws/stats?*", lambda ws: ws.send(json.dumps(dict(t="m", m=sample))))
    page.route("**/sessions/*/paseo", lambda route: route.fulfill(json=dict(
        version="1.0", localPort=4030, agents=dict(total=5, running=3))))
    for name in profiles:
        sections = [dict(kind="kv", title="Profile", rows=[["Exit status", "still running"]])]
        if name == "nomad":
            sections.append(dict(kind="kv", title="Nomad client", rows=[
                ["Node", "worker-a"], ["Datacenter", "west"], ["Node class", "compute"],
                ["Known servers", "server-1"], ["Allocations", "3"], ["Last heartbeat", "2s"]]))
        elif name in ("bench", "geekbench", "custom"):
            sections.append(dict(kind="kv", title="Result", rows=[["Score", "4350"]]))
        elif name == "blender":
            sections.append(dict(kind="progress", title="Render", done=4, total=10, label="frame 4 of 1 to 10"))
        elif name == "k0s":
            sections.append(worker)
        page.route(f"**/probe?profile={name}",
                   lambda route, *, cards=sections: route.fulfill(json={"cards": cards}))
    # Withhold a workload response until its independent system metrics are visible.
    waiting: list[Route] = []
    page.route("**/probe?profile=custom", lambda route: waiting.append(route))
    page.goto(base + "/")
    expect(tiles).to_have_count(len(profiles))
    map_toggle.click()
    for name in profiles:
        view.select_option(name)
        board = page.locator("#dashboard > details").first
        expect(board.locator("tbody tr")).to_have_count(1)
        expect(board.locator("tbody")).to_contain_text(name + "-01")
        if name == "custom":
            expect(board.locator("tbody")).to_contain_text("42%")
            assert len(waiting) == 1
            waiting.pop().fulfill(json={"cards": [dict(kind="kv", title="Result", rows=[["Score", "4350"]])]})
            expect(board.locator("tbody")).to_contain_text("4350")
        if name != "gauntlet":
            expect(board.get_by_text("1 / 1 reporting").first).to_be_visible()
        for width in (390, 900, 1024, 1250, 1366, 1440):
            page.set_viewport_size({"width": width, "height": 960})
            assert board.evaluate("el => el.scrollWidth <= el.clientWidth"), (name, width)
            assert board.locator(".board").evaluate("el => el.scrollWidth <= el.clientWidth"), (name, width)
            # The cells of a row are of one kind: a rule for another part of the page once took the first one out of the table.
            assert board.locator(".board tbody tr:not([hidden])").evaluate_all("rows => rows.every(row => new Set([...row.cells].map(cell => getComputedStyle(cell).display)).size < 2)"), (name, width)
            # Values side by side stand on one line, also where the name over one of them wraps.
            assert board.locator(".board tbody tr:not([hidden])").evaluate_all("""rows => rows.every(row => {
                const lines = new Map();
                return [...row.querySelectorAll("td[data-name]")].filter(cell => cell.checkVisibility() && cell.firstChild).every(cell => {
                    const value = document.createRange(), at = Math.round(cell.getBoundingClientRect().top);
                    value.selectNode(cell.firstChild);
                    const { top } = value.getBoundingClientRect();
                    if (!lines.has(at)) lines.set(at, top);
                    return Math.abs(lines.get(at) - top) < 3;
                });
            })"""), (name, width)
            # Where a machine is, and its ID, stand right under its name.
            assert board.locator(".who:visible").evaluate_all("cells => cells.every(({ children: [name, where] }) => where.getBoundingClientRect().top - name.getBoundingClientRect().bottom < 3)"), (name, width)
            assert board.evaluate("el => el.clientWidth > 280"), (name, width)
            assert board.locator(".run-card").count() == 0 or board.locator(".run-card").evaluate(
                "el => el.scrollWidth <= el.clientWidth"), (name, width)
            if width == 390 and name == "shell":
                board.screenshot(path=output / "mobile.png")
        board.screenshot(path=output / f"profile-{name}.png", animations="disabled")


def races(page: Page, base: str) -> None:
    """Answers that land after the pick moved, retries, and focus, on a two-machine fleet."""
    fleet = [dict(id=f"20261103-0900{n:02}", name=name, backend="grok", machine="running", repo="acme/worker",
                  profile="shell", created="2026-11-03T09:00:00Z") for n, name in enumerate(("alpha", "bravo"))]
    warnings: list[str] = []
    held: list[Route] = []
    launches: list[WebSocketRoute] = []
    page.unroute_all()
    page.route("**/api/sessions", lambda route: route.fulfill(json=dict(items=fleet) | (dict(warnings=warnings) if warnings else {})))
    reads: list[Route] = []
    page.route("**/api/sessions/*", lambda route: reads.append(route))
    page.route("**/release", lambda route: held.append(route))
    page.route_web_socket("**/ws/launch?*", lambda ws: launches.append(ws))
    page.route_web_socket("**/ws/term?*", lambda ws: None)
    page.route_web_socket("**/ws/stats?*", lambda ws: None)  # the profile pass sends a partial sample
    page.set_viewport_size({"width": 1440, "height": 960})
    page.goto(base + "/")
    title, status = page.locator("#machine-title"), page.locator("#action-status")
    pick = page.locator("#fleet .pick")
    release = page.locator('[data-act="release"]')

    # A poll rebuilds the dashboard: focus stays on the wall's button.
    wall = page.locator("[data-focus-key=wall-toggle]")
    wall.focus()
    with page.expect_response("**/api/sessions"):
        page.locator("#refresh-fleet").dispatch_event("click")
    expect(page.locator("#refresh-fleet")).to_be_enabled()  # disabled until the new list is on the page
    expect(wall).to_be_focused()

    # Enter on the text of a destructive confirm does nothing; a declined force returns focus.
    pick.filter(has_text="alpha").click()
    release.press("Enter")
    page.locator("#confirm-text").click()
    page.keyboard.press("Enter")
    expect(page.locator("#confirm")).to_be_visible()
    page.locator("#confirm-ok").click()
    expect(status).to_contain_text("Releasing alpha")
    # The status read that the pick started fails only now: it is told without taking the release's line.
    run_now = "running"
    page.route("**/api/sessions/*", lambda route: route.fulfill(json=dict(run=run_now, machine="running", machine_error=None)))
    for route in reads:
        route.fulfill(status=502, json=dict(error=dict(kind="remote", message="ssh timed out")))
    expect(page.locator("#toasts")).to_contain_text("Could not read this machine's status: ssh timed out")
    expect(status).to_contain_text("Releasing alpha")
    run_now = "exited 143"
    held.pop().fulfill(status=502, json=dict(error=dict(kind="internal", message="machine unreachable")))
    expect(page.locator("#confirm-title")).to_have_text("Could not release alpha. Force it?")
    expect(page.locator("#facts .fact", has=page.get_by_text("Run", exact=True))).to_contain_text("exited 143")  # sortie ends the run before it refuses
    run_now = "running"
    page.keyboard.press("Escape")
    expect(release).to_be_focused()

    # Only sortie's refusal asks for force: after a time limit nobody has looked for unpushed work.
    release.click()
    page.locator("#confirm-ok").click()
    expect(status).to_contain_text("Releasing alpha")
    held.pop().fulfill(status=502, json=dict(error=dict(kind="error", message="sortie rm timed out after 600000 ms")))
    expect(status).to_contain_text("Could not release alpha: sortie rm timed out after 600000 ms. Press Release to try again.")
    expect(page.locator("#confirm")).to_be_hidden()

    # A release that ends after the pick moved names its machine and keeps the new pick.
    release.click()
    page.locator("#confirm-ok").click()
    expect(status).to_contain_text("Releasing alpha")
    pick.filter(has_text="bravo").click()
    fleet.pop(0)
    held.pop().fulfill(json=dict(ok=True))
    expect(status).to_have_text("Released alpha")
    expect(title).to_contain_text("bravo")

    def arrived(requests: Sized, count: int) -> None:
        for _ in range(200):
            if len(requests) >= count:
                return
            page.wait_for_timeout(50)
        raise AssertionError(f"{len(requests)} of {count} requests arrived")

    def wake() -> None:
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")  # a returning tab reads everything again

    search = page.locator("#fleet-filter")

    # Text that a program colors like its background is readable, and inverse text stays dark on light.
    terminals: list[WebSocketRoute] = []
    page.route_web_socket("**/ws/term?*", lambda ws: terminals.append(ws))
    page.locator('[data-act="shell"]').click()
    arrived(terminals, 1)
    terminals[0].send(b"\x1b[44;36mcyan on blue\x1b[0m \x1b[7minverse\x1b[0m \x1b[38;2;20;20;30;7mdark inverse\x1b[0m\r\n")
    for text, least in (("cyan on blue", 4.4), ("inverse", 15), ("dark inverse", 4.4)):
        cell = page.locator(".xterm-rows span").get_by_text(text, exact=True)
        ratio = cell.evaluate("""e => {
            const light = c => { const [r, g, b] = c.match(/[\\d.]+/g).map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05; };
            const s = getComputedStyle(e), [a, b] = [light(s.color), light(s.backgroundColor)];
            return Math.max(a, b) / Math.min(a, b);
        }""")
        assert ratio >= least, f"{text}: contrast {ratio:.2f}"
    page.route_web_socket("**/ws/term?*", lambda ws: None)
    page.locator("#tabs .close").click()

    # On a low window the dock is below the page: a tab that opens takes the keyboard, so it comes into view.
    size = page.viewport_size
    page.set_viewport_size({"width": 1366, "height": 650})
    page.locator('[data-act="shell"]').click()
    expect(page.locator(".pane .xterm")).to_be_in_viewport(ratio=0.9)
    expect(page.get_by_role("tab", name=re.compile("^shell"))).to_be_in_viewport()
    page.locator("#tabs .close").click()
    page.set_viewport_size(size)

    # A refresh that answers while a row, a tick box or a dashboard row is pressed does not take the click.
    page.locator("#back-to-summary").click()

    def over_refresh(target: Locator, key: str | None = None) -> None:
        box = target.bounding_box()
        assert box
        if key:
            target.focus()
            page.keyboard.down(key)
        else:
            page.mouse.move(box["x"] + min(20, box["width"] / 2), box["y"] + box["height"] / 2)
            page.mouse.down()
        with page.expect_response("**/api/sessions"):
            page.locator("#refresh-fleet").dispatch_event("click")
        page.wait_for_timeout(150)  # a page that does not wait has drawn the new list by now
        if key:
            page.keyboard.up(key)
        else:
            page.mouse.up()

    tick = page.locator("#fleet input")
    for key in (None, "Space"):
        over_refresh(tick, key)
        expect(tick).to_be_checked()
        expect(page.locator("#refresh-fleet")).to_be_enabled()
        tick.uncheck()
        over_refresh(pick, key)
        expect(title).to_contain_text("bravo")
        expect(page.locator("#refresh-fleet")).to_be_enabled()
        page.locator("#back-to-summary").click()
    over_refresh(page.locator("#dashboard").get_by_role("button", name="filter the fleet to grok"))
    expect(search).to_have_value("grok")
    page.locator("#clear-filters").click()

    # A bookmark of another machine opens it in the same tab, and a skip link leaves the address of the open one.
    fleet.append(dict(fleet[0], id="20261103-090002", name="echo"))
    page.locator("#refresh-fleet").click()
    pick.filter(has_text="bravo").click()
    page.evaluate("location.hash = '#20261103-090002'")
    expect(title).to_contain_text("echo")
    page.locator(".skip-link", has_text="machine detail").press("Enter")
    expect(page).to_have_url(base + "/#20261103-090002")
    fleet.pop()
    # Its row pressed while the part that draws a machine still loads: opened once, not opened and closed again.
    late: list[tuple[Route, APIResponse]] = []

    def slow(route: Route) -> None:
        answer = route.fetch()
        if "Session and host" in answer.text():
            late.append((route, answer))
        else:
            route.fulfill(response=answer)

    page.route("**/chunk-*.js", slow)
    page.goto(base + "/#" + fleet[0]["id"])
    page.reload()
    pick.filter(has_text="bravo").click()
    arrived(late, 1)
    page.unroute("**/chunk-*.js", slow)
    for route, answer in late:
        route.fulfill(response=answer)
    expect(title).to_contain_text("bravo")

    # The browser stops a launch with an invalid field, a saved preset keeps focus, and a closed form comes back whole.
    checkout, backend = page.locator("#launch [name=dir]"), page.locator("#launch-backend")
    page.locator("#open-launch").click()
    checkout.fill("")
    page.locator("#launch-go").click()
    expect(checkout).to_be_focused()
    checkout.fill("/tmp/worker")
    backend.select_option("ssh")
    page.locator("#launch [name=host]").fill("me@box")
    page.locator("#launch-profile").select_option("shell")
    page.locator("#preset-save").click()
    page.locator("#preset-name").fill("box")
    page.keyboard.press("Enter")
    expect(page.locator("#preset-save")).to_be_focused()
    page.locator("#preset-delete").press("Enter")
    page.locator("#confirm-ok").click()
    told = page.locator("#preset-status")
    expect(told).to_have_text("Deleted preset box")
    expect(page.locator("#launch-preset")).to_be_focused()
    # The answer of a preset button is beside it, not under the form.
    page.locator("#preset-export").click()
    expect(told).to_contain_text("No presets to export.")
    expect(told).to_be_in_viewport()
    assert told.bounding_box()["y"] - page.locator("#preset-export").bounding_box()["y"] < 80, "the answer of Export is far from it"
    page.keyboard.press("Escape")
    page.locator("#open-launch").click()
    expect(backend).to_have_value("ssh")
    expect(page.locator("#launch-profile")).to_have_value("shell")
    backend.select_option("grok")
    page.keyboard.press("Escape")

    # A failed profile read is told, and the closed form still knows its custom profile.
    mine = dict(custom=[dict(name="mine", path="/tmp/mine.sh", script="true")])
    page.route("**/api/profiles", lambda route: route.fulfill(json=mine))
    page.locator("#open-launch").click()
    page.locator("#launch-profile").select_option("custom:mine")
    page.keyboard.press("Escape")
    page.route("**/api/profiles", lambda route: route.fulfill(status=500, json=dict(error=dict(kind="internal", message="down"))))
    page.locator("#open-launch").click()
    expect(page.locator("#launch-status")).to_contain_text("Could not read your profiles: down")
    page.keyboard.press("Escape")
    page.unroute("**/api/profiles")
    page.route("**/api/profiles", lambda route: route.fulfill(json=mine))
    page.locator("#open-launch").click()
    expect(page.locator("#launch-profile")).to_be_visible()  # filled before it shows
    expect(page.locator("#launch-profile")).to_have_value("custom:mine")
    page.keyboard.press("Escape")

    # Once the script is deleted, the form says that another profile is selected in its place.
    page.unroute("**/api/profiles")
    page.locator("#open-launch").click()
    expect(page.locator("#launch-status")).to_have_text("No longer offered: profile mine. Check what is selected instead before you launch.")
    page.locator("#launch-profile").select_option("shell")
    page.keyboard.press("Escape")
    wait_until(page, "JSON.parse(localStorage.getItem('sortie-manager.launch-draft')).profile === 'shell'")  # stored a moment after the key

    # A field that was emptied stays empty: the env file of the last launch belongs to another project.
    stored = page.evaluate("[localStorage.getItem('sortie-manager.launch'), localStorage.getItem('sortie-manager.launch-draft')]")
    page.evaluate("""() => {
        localStorage.setItem("sortie-manager.launch", JSON.stringify({ backend: "grok", profile: "gauntlet", envFile: "/home/you/other.env" }));
        localStorage.setItem("sortie-manager.launch-draft", JSON.stringify({ backend: "grok", profile: "gauntlet", dir: "/tmp/worker", envFile: "" }));
    }""")
    page.locator("#open-launch").click()
    # What is optional is folded, and its line says what there is to set, or what it holds.
    environment = page.locator("#launch summary", has_text="Environment")
    expect(environment).to_contain_text("Env file")
    environment.click()
    expect(page.locator("#launch [name=envFile]")).to_be_visible()
    expect(page.locator("#launch [name=envFile]")).to_have_value("")
    page.keyboard.press("Escape")
    page.evaluate("""([last, draft]) => {
        for (const [key, value] of [["sortie-manager.launch", last], ["sortie-manager.launch-draft", draft]])
            value === null ? localStorage.removeItem(key) : localStorage.setItem(key, value);
    }""", stored)

    # Keep the VM comes back with the rest of the form after a page reload.
    keep = page.locator("#launch [name=keep]")
    # The form is stored on the dialog's close event, a moment after the key: a reload in between keeps the old draft.
    def close_launch(kept: bool) -> None:
        page.keyboard.press("Escape")
        for _ in range(100):
            if ('"keep"' in page.evaluate("localStorage.getItem('sortie-manager.launch-draft') ?? ''")) == kept:
                return
            page.wait_for_timeout(20)
        raise AssertionError(f"the closed launch form was not stored with keep={kept}")

    page.locator("#open-launch").click()
    keep.check()
    close_launch(True)
    page.reload()
    page.locator("#open-launch").click()
    expect(checkout).to_have_value("/tmp/worker")
    expect(keep).to_be_checked()
    keep.uncheck()
    close_launch(False)
    page.reload()
    page.locator("#open-launch").click()
    expect(checkout).to_have_value("/tmp/worker")  # the form is open: a hidden box is never ticked
    expect(keep).not_to_be_checked()
    page.keyboard.press("Escape")

    # A preset names the choice this sortie no longer offers, where the backend uses it.
    form = dict.fromkeys(("host", "provider", "envFile", "image", "message", "args"), "") | dict(dir="/tmp/worker", profile="shell", keep=False)
    page.evaluate("p => localStorage.setItem('sortie-manager.presets', JSON.stringify(p))", [
        dict(name="cloud", form=form | dict(backend="grok", rendezvous="carrier")),
        dict(name="host", form=form | dict(backend="ssh", rendezvous="carrier"))])
    page.locator("#open-launch").click()
    page.locator("#launch-preset").select_option("host")
    expect(told).to_have_text("")
    page.locator("#launch-preset").select_option("cloud")
    expect(told).to_have_text("Preset cloud: rendezvous carrier no longer offered")
    page.keyboard.press("Escape")

    # A held Enter opens the form and presses nothing in it.
    page.locator("#open-launch").focus()
    for _ in range(3):
        page.keyboard.down("Enter")
        page.wait_for_timeout(100)
    expect(page.locator("#launch")).to_be_visible()
    page.keyboard.up("Enter")
    page.keyboard.press("Escape")
    assert not launches, "a held Enter launched a machine"

    # A launch lost while it runs names the machine that came since. One that has no answer yet keeps the form, and the server refuses the same launch again.
    outcome, said = page.locator("#fleet-action-status"), page.locator("#launch-status")
    started = json.dumps(dict(t="started"))
    page.locator("#open-launch").click()
    checkout.fill("/tmp/worker")
    page.locator("#launch-go").click()
    arrived(launches, 1)
    expect(checkout).to_be_visible()
    expect(said).to_have_text("Still waiting for the server. You can close this form: the page says how the launch went.")
    launches[-1].send(started)
    expect(checkout).to_be_hidden()
    expect(page.locator(".pane:visible .xterm-helper-textarea")).to_be_focused()
    page.keyboard.press("Control+k")  # the shell's, not the page's
    expect(page.locator("#palette")).to_be_hidden()
    fleet.append(dict(fleet[0], id="20261103-090007", name="lost"))
    launches[-1].close(code=1001)
    expect(outcome).to_contain_text("Launch outcome unknown: the terminal closed without reporting. New in the fleet since: lost (20261103-090007).")
    page.locator("#open-launch").click()
    for tries, (code, told) in enumerate(((1001, "No answer about the launch from worker, which may be running."),
                                          (1008, "Nothing new was launched: the same launch is still running or has just finished.")), 2):
        page.locator("#launch-go").click()
        arrived(launches, tries)
        launches[-1].close(code=code)
        expect(said).to_contain_text(told)
        expect(said).to_be_focused()
        expect(page.get_by_role("tab", name="launch worker")).to_have_count(1)
    page.keyboard.press("Escape")
    assert len({re.search(r"idem=([^&]+)", ws.url)[1] for ws in launches}) == 1, "a lost launch changed its key"
    launches.clear()
    fleet.pop()
    page.locator("#refresh-fleet").click()
    expect(pick.filter(has_text="lost")).to_have_count(0)

    # A double click on a row opens the machine. When a focused row leaves, the heading takes the focus.
    fleet.append(dict(fleet[0], id="20261103-090006", name="delta"))
    page.locator("#refresh-fleet").click()
    pick.filter(has_text="delta").dblclick()
    expect(title).to_contain_text("delta")
    page.locator("#back-to-summary").click()
    pick.filter(has_text="delta").focus()
    fleet.pop()
    wake()
    expect(pick.filter(has_text="delta")).to_have_count(0)
    expect(title).to_be_focused()

    # A refused launch retries under a new key; a launched machine picked early stays picked.
    for tries, code in enumerate((1, 130, 0), 1):
        page.locator("#open-launch").click()
        checkout.fill("/tmp/worker")
        page.locator("#launch-go").click()
        arrived(launches, tries)
        if code == 0:
            fleet.append(dict(fleet[0], id="20261103-090009", name="charlie"))
            page.locator("#refresh-fleet").dispatch_event("click")
            page.keyboard.press("Escape")  # closed while the launch waits for its answer: the page tells it, and the terminal takes no focus
            expect(outcome).to_have_text("Launching worker. The server has not answered yet.")
            pick.filter(has_text="charlie").click()
        launches[-1].send(started)
        if code == 130:  # the rollback did not finish
            fleet.append(dict(fleet[0], id="20261103-090008", name="left"))
        launches[-1].send(json.dumps(dict(t="exit", code=code)))
        launches[-1].close(code=1000)
        if code:
            expect(page.locator("#fleet-action-status")).to_contain_text("Launch cancelled. New in the fleet since: left (20261103-090008)." if code == 130 else "Launch failed (exit 1)")
        if code == 130:
            fleet.pop()
            page.locator("#refresh-fleet").click()
            expect(pick.filter(has_text="left")).to_have_count(0)
    expect(page.get_by_role("tab", name=re.compile("^attach charlie"))).to_be_visible()
    expect(title).to_contain_text("charlie")
    expect(page.locator("#fleet-action-status")).to_have_text("")
    keys = [re.search(r"idem=([^&]+)", ws.url) for ws in launches]
    assert all(keys) and len({key[1] for key in keys if key}) == 3, "a failed or cancelled launch reused its key"

    # A launched machine is picked even when another poll starts while the launch reads the list.
    lists: list[Route] = []

    def hold(route: Route) -> None:
        lists.append(route)

    page.locator("#open-launch").click()
    page.locator("#launch-go").click()
    arrived(launches, 4)
    page.route("**/api/sessions", hold)
    launches[-1].send(started)
    launches[-1].send(json.dumps(dict(t="exit", code=0)))
    launches[-1].close(code=1000)
    arrived(lists, 1)
    wake()
    arrived(lists, 2)
    fleet.append(dict(fleet[0], id="20261103-090010", name="delta"))
    page.unroute("**/api/sessions", hold)
    for route in lists:
        route.fulfill(json=dict(items=fleet))
    expect(title).to_contain_text("delta")
    expect(page.get_by_role("tab", name=re.compile("^attach delta"))).to_be_visible()

    # A launch from a form that was closed runs behind the terminal in use, and its machine does not take the keyboard.
    keys_in = page.locator(".pane:visible .xterm-helper-textarea")
    page.locator("#open-launch").click()
    page.locator("#launch-go").click()
    arrived(launches, 5)
    page.keyboard.press("Escape")
    keys_in.focus()
    launches[-1].send(started)
    launches[-1].send(b"made behind\r\n")
    expect(page.get_by_role("tab", name="launch worker").last).to_have_attribute("aria-selected", "false")
    fleet.append(dict(fleet[0], id="20261103-090011", name="golf"))
    launches[-1].send(json.dumps(dict(t="exit", code=0)))
    launches[-1].close(code=1000)
    expect(outcome).to_have_text("Launched golf. Open it to attach.")
    expect(title).to_contain_text("delta")
    expect(page.get_by_role("tab", name=re.compile("^attach delta"))).to_have_attribute("aria-selected", "true")
    expect(keys_in).to_be_focused()
    page.get_by_role("tab", name="launch worker").last.click()
    expect(page.locator(".pane:visible .xterm-rows")).to_contain_text("made behind")
    fleet.pop()

    # The same launch is still in the queue and takes this one: the page does not say that a machine was added, and keeps the form to submit again.
    taken = dict(id="job", joined=True)
    copies = [dict(state="running")] * 3
    page.route("**/api/provisioning", lambda route: route.fulfill(status=202, json=taken)
               if route.request.method == "POST" else route.fulfill(json=dict(jobs=[] if "joined" in taken else [dict(id="job", copies=copies, **{"from": "worker"})])))
    page.locator("#open-launch").click()
    count = page.locator("#launch-count")
    count.fill("2")
    page.locator("#launch-go").click()
    expect(said).to_contain_text("Nothing was added: the same launch is still in progress.")
    expect(count).to_have_value("2")
    # Without an answer, the copies may be starting: the form is to be sent unchanged, or a new key launches them twice.
    lost = lambda route: route.abort() if route.request.method == "POST" else route.fallback()
    page.route("**/api/provisioning", lost)
    page.locator("#launch-go").click()
    expect(said).to_contain_text("No answer about the launch from worker, which may be running")
    page.unroute("**/api/provisioning", lost)

    # The queue takes it: the form closes and the queue opens. Closed, it still tells of a copy that fails, until it has shown it.
    taken.pop("joined")
    count.fill("3")
    page.locator("#launch-go").click()
    queue = page.get_by_role("dialog", name="Provisioning queue")
    expect(queue).to_contain_text("0 of 3 machines from worker started")
    expect(count).to_be_hidden()
    page.keyboard.press("Escape")
    expect(outcome).to_have_text("Submitted 3 machines from worker to the queue")
    expect(page.locator("#open-provisioning")).to_have_accessible_name("Provisioning queue, 3 machines on the way")
    copies[:] = [dict(state="started"), dict(state="failed", message="quota used up"), dict(state="started")]
    failed = page.locator("#toasts .toast", has_text="worker: 1 of 3 machines did not start: quota used up")
    expect(failed).to_be_visible(timeout=10_000)
    expect(outcome).to_have_text("1 of 3 machines from worker did not start. The queue says why.")
    expect(page.locator("#open-provisioning")).to_have_accessible_name("Provisioning queue, 1 machine did not start")
    expect(page.locator("#open-provisioning .lamp.failed")).to_be_visible()

    # With a terminal open and a notice up, no control lies under the notice, and the list keeps its height and the open machine's row.
    def covered() -> list[str]:
        return page.evaluate("""() => {
            const visible = (e) => {
                let { left, right, top, bottom } = e.getBoundingClientRect();
                for (let p = e.parentElement; p; p = p.parentElement) {
                    const s = getComputedStyle(p);
                    if (/auto|scroll|hidden|clip/.test(s.overflowX + " " + s.overflowY)) {
                        const r = p.getBoundingClientRect();
                        left = Math.max(left, r.left); right = Math.min(right, r.right);
                        top = Math.max(top, r.top); bottom = Math.min(bottom, r.bottom);
                    }
                }
                return { left, right, top, bottom };
            };
            const toasts = [...document.querySelectorAll(".toast")].map((e) => e.getBoundingClientRect());
            return [...document.querySelectorAll("button, select, input, summary, [role=separator], .xterm")].filter((e) => !e.closest(".toast") && e.checkVisibility())
                .map((e) => [e, visible(e)])
                .filter(([, r]) => r.right - r.left > 1 && r.bottom - r.top > 1)
                .filter(([, r]) => toasts.some((t) => r.left < t.right - 1 && r.right > t.left + 1 && r.top < t.bottom - 1 && r.bottom > t.top + 1))
                .filter(([e, r]) => { const at = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2); return at && !e.contains(at) && !at.contains(e); })
                .map(([e]) => e.id || e.textContent);
        }""")

    expect(page.locator(".dock.open:not(.folded)")).to_be_visible()
    for width, height in ((1440, 900), (1024, 768), (2560, 1300), (1440, 600), (390, 844)):
        page.set_viewport_size({"width": width, "height": height})
        page.evaluate("scrollTo(0, 0)")
        wait_until(page, "(w) => innerWidth === w", width)
        expect(failed).to_be_in_viewport()
        assert not (under := covered()), f"{width}x{height}: under a notice: {under}"
    page.set_viewport_size({"width": 1440, "height": 900})
    tall = page.locator("#fleet").bounding_box()["height"]
    assert tall > 500, f"a terminal leaves the machine list {tall}px"
    expect(page.locator("#fleet [aria-current=true]")).to_be_in_viewport(ratio=1)
    failed.get_by_role("button", name="Open queue").click()
    expect(queue).to_contain_text("quota used up")
    page.keyboard.press("Escape")
    expect(page.locator("#open-provisioning")).to_have_accessible_name("Provisioning queue")
    page.set_viewport_size({"width": 1440, "height": 960})
    page.unroute("**/api/provisioning")

    # A probe keeps the place in a scrolled card, and leaves focus that moved on where it went.
    probes: list[Route] = []
    page.route("**/probe?*", lambda route: probes.append(route))
    output = page.locator("#profile-cards pre")
    for n, focused in enumerate((search, output, search)):
        wake()
        arrived(probes, 1)
        search.focus()
        focused.focus()
        for route in probes:
            route.fulfill(json=dict(cards=[dict(kind="lines", title="Output", lines=[f"answer {n}"] * 80)]))
        probes.clear()
        expect(output).to_contain_text(f"answer {n}")
        expect(focused).to_be_focused()
        if n:
            assert output.evaluate("e => e.scrollTop") == 400, "a probe scrolled its card"
        output.evaluate("e => { e.scrollTop = 400; }")
        output.focus()

    # The next machine of the same profile keeps the room of these cards until its own arrive, so that the telemetry below stays in place.
    taken = page.locator("#profile-cards").evaluate("e => e.offsetHeight")
    for name in ("bravo", "delta"):
        pick.filter(has_text=name).click()
        expect(page.locator("#profile-cards")).to_have_text("Asking shell on this machine…")
        assert page.locator("#profile-cards").evaluate("e => e.offsetHeight") == taken > 100, name

    # An activity entry keeps focus when another change arrives, and leaves the machine open that it names.
    fleet[-1]["machine"] = "failed"
    page.locator("#refresh-fleet").click()
    expect(page.locator(".activity-newest")).to_contain_text("running to failed")
    page.locator("#activity-toggle").click()
    entry = page.locator("#activity-list button", has_text="running to failed")
    expect(page.locator(".activity-newest")).to_be_hidden()  # the open list starts with it
    entry.focus()
    fleet[0]["machine"] = "stopped"
    page.locator("#refresh-fleet").dispatch_event("click")
    expect(page.locator("#activity-list button", has_text="running to stopped")).to_be_visible()
    expect(entry).to_be_focused()
    page.keyboard.press("Enter")
    expect(title).to_contain_text("delta")
    expect(page.locator("#machine-body")).to_be_visible()

    # The error of a failed status read goes once the read after a state change works.
    def refuse(route: Route) -> None:
        route.fulfill(status=502, json=dict(error=dict(kind="remote", message="ssh timed out")))

    page.route("**/api/sessions/*", refuse)
    pick.filter(has_text="bravo").click()
    expect(status).to_contain_text("Could not read this machine's status")
    page.unroute("**/api/sessions/*", refuse)
    fleet[0]["machine"] = "running"
    page.locator("#refresh-fleet").click()
    expect(status).to_have_text("")

    # A state change drops the run that was read before it, also while the new one cannot be read.
    run = page.locator("#facts .fact", has=page.get_by_text("Run", exact=True))
    expect(run).to_contain_text("running")
    page.route("**/api/sessions/*", refuse)
    fleet[0]["machine"] = "stopped"
    page.locator("#refresh-fleet").click()
    expect(run).to_contain_text("n/a")
    page.unroute("**/api/sessions/*", refuse)
    fleet[0]["machine"] = "running"
    page.locator("#refresh-fleet").click()
    expect(run).to_contain_text("running")

    # A machine whose session file sortie cannot read has no row: the list says why, for as long as it holds.
    warnings.append("session 20261103-090009 is corrupt: bad rendezvous")
    page.locator("#refresh-fleet").click()
    expect(page.locator("#fleet-warnings")).to_have_text(warnings[0])
    warnings.clear()
    page.locator("#refresh-fleet").click()
    expect(page.locator("#fleet-warnings")).to_be_hidden()

    # sortie shows every script as "custom": Clone asks which one, and does not take a saved script of that name.
    fleet[0].update(profile="custom", dir="")  # and an imported session has no checkout
    same = dict(custom=[dict(name="custom", path="/tmp/custom.sh", script="true")])
    page.route("**/api/profiles", lambda route: route.fulfill(json=same))
    page.locator("#refresh-fleet").click()
    expect(page.locator("#fleet-view option", has_text="custom")).to_be_attached()
    expect(page.locator("#facts .fact", has_text="Checkout")).to_have_text("Checkoutn/a")
    page.locator('[data-act="clone"]').click()
    expect(page.locator("#launch-status")).to_contain_text("sortie does not say which script bravo runs")
    expect(page.locator("#launch-profile")).to_have_value("")
    page.keyboard.press("Escape")

    # A script that Compose started goes by its profile_name. It has a view of its own, and Clone takes a saved
    # script of that name, but says that it is a guess.
    fleet[0].update(profile="queue-worker")
    page.locator("#refresh-fleet").click()
    expect(page.locator("#fleet-view option", has_text="queue-worker")).to_be_attached()
    page.locator('[data-act="clone"]').click()
    expect(page.locator("#launch-status")).to_contain_text("No profile or saved script is called queue-worker; pick a profile")
    expect(page.locator("#launch-profile")).to_have_value("")
    page.keyboard.press("Escape")
    same["custom"].append(dict(name="queue-worker", path="/tmp/queue-worker.sh", script="true"))
    page.locator('[data-act="clone"]').click()
    expect(page.locator("#launch-status")).to_contain_text("Cloning bravo with your script queue-worker. sortie lists only the name")
    expect(page.locator("#launch-profile")).to_have_value("custom:queue-worker")
    page.keyboard.press("Escape")
    page.unroute("**/api/profiles")
    fleet[0]["profile"] = "shell"
    page.locator("#refresh-fleet").click()

    # The name that the arrow keys show on the map stands on the map, not on its heading.
    page.locator("#map-view").select_option("links")
    page.locator('#lanes [data-machine][tabindex="0"]').press("ArrowRight")
    tip, area = page.locator("#topo-tip").bounding_box(), page.locator("#topology").bounding_box()
    assert tip and area and tip["y"] >= area["y"], (tip, area)
    page.locator("#map-view").select_option(index=0)

    # A machine that leaves the fleet takes the focused button with it: focus goes to the title, not to the top of the page.
    release.focus()
    gone = fleet.pop(0)
    wake()
    expect(title).to_have_text("Fleet summary")
    expect(title).to_be_focused()
    fleet.insert(0, gone)
    page.locator("#refresh-fleet").click()
    pick.filter(has_text="bravo").click()

    # A long message with a path in it neither covers the machine list nor makes the page scroll sideways.
    denied = "open /home/you/src/customer_checkout_service_integration_tests/.sortie/state.json: permission denied"
    page.route("**/api/prune", lambda route: route.fulfill(status=502, json=dict(error=dict(kind="internal", message=denied))))
    page.locator("#prune").click()
    page.locator("#confirm-ok").click()
    note = page.locator("#fleet-action-status")
    expect(note).to_contain_text("permission denied")
    for width, height in ((1200, 700), (1440, 960), (320, 640)):
        page.set_viewport_size({"width": width, "height": height})
        assert note.evaluate("el => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth"), (width, height)
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), width
    # One session that cannot be checked does not hide that others were pruned.
    page.route("**/api/prune", lambda route: route.fulfill(json=dict(removed=["a", "b"], failed="session c: not signed in")))
    page.locator("#prune").click()
    page.locator("#confirm-ok").click()
    expect(note).to_have_text("Pruned 2 sessions. Others could not be checked or pruned: session c: not signed in")

    # Terminal tabs that do not fit scroll in their own row, and a long name breaks in the title of a confirm.
    fleet[0]["name"] = "customer_checkout_service_integration_tests_worker_0"
    page.locator("#refresh-fleet").click()
    expect(title).to_contain_text(fleet[0]["name"])
    page.locator('[data-act="logs"]').click()
    expect(page.locator('#tabs [aria-selected="true"]')).to_contain_text(fleet[0]["name"])
    page.set_viewport_size({"width": 1200, "height": 700})
    assert page.locator("#tabs").evaluate("el => el.scrollWidth > el.clientWidth")
    assert page.evaluate("document.body.scrollWidth <= innerWidth"), "the terminal tabs widen the page"
    release.click()
    page.set_viewport_size({"width": 320, "height": 640})
    expect(page.locator("#confirm-title")).to_contain_text(fleet[0]["name"])
    assert page.locator("#confirm").evaluate("el => el.scrollWidth <= el.clientWidth"), "the title widens the dialog"
    page.keyboard.press("Escape")
    fleet[0]["name"] = "bravo"
    page.set_viewport_size({"width": 1440, "height": 960})
    page.reload()
    expect(title).to_contain_text("bravo")

    # A long fleet error leaves the header as it is: the cause is above the list, where it scrolls. A long name in a card breaks.
    digest = "sha256:" + "0123456789abcdef" * 8
    page.route("**/probe?*", lambda route: route.fulfill(json=dict(cards=[dict(kind="kv", title="Images", rows=[[digest, digest]])])))
    page.reload()
    expect(page.locator("#profile-cards dt")).to_have_text(digest)
    count_line, cause = page.locator("#fleet-count"), page.locator("#fleet-warnings")
    long_error = "sortie ls: exit status 1: open /home/you/src/customer_checkout_service_integration_tests/.sortie/state.json: permission denied; " * 6
    unread = lambda route: route.fulfill(status=502, json=dict(error=dict(kind="remote", message=long_error)))
    page.route("**/api/sessions", unread)
    page.locator("#refresh-fleet").click()
    expect(cause).to_contain_text("permission denied")
    for width in (320, 768, 1000, 1366):
        page.set_viewport_size({"width": width, "height": 960})
        expect(count_line).to_contain_text("Not updated since")
        assert page.locator(".brand .mark").evaluate("el => el.getBoundingClientRect().height < 40"), width
        assert cause.evaluate("el => { el.focus(); el.scrollTop = 1e4; return el === document.activeElement && el.scrollTop > 0 && el.scrollWidth <= el.clientWidth; }"), width
        assert page.locator("#open-launch").evaluate("el => el.scrollWidth <= el.clientWidth"), width
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), width
        assert page.locator("#machine").evaluate("el => el.scrollWidth <= el.clientWidth"), width
    page.unroute("**/api/sessions", unread)

    # A list longer than its box on a phone: a row whose second line breaks grows, it never runs into the next one.
    usual = len(fleet)
    fleet += [dict(fleet[0], id=f"20261103-1000{n:02}", name=f"long{n}", backend="ssh", host="build-01.internal.example.net",
                   repo="acme/customer-checkout-service") for n in range(30)]
    page.set_viewport_size({"width": 320, "height": 700})
    page.reload()
    expect(pick).to_have_count(usual + 30)
    assert pick.evaluate_all("els => els.every(e => e.offsetHeight <= e.parentElement.offsetHeight) && els.some(e => e.offsetHeight > 60)")
    # A machine opened from the map brings its row into view in the list, and moves nothing else.
    page.set_viewport_size({"width": 1440, "height": 900})
    last = page.locator("#fleet .row", has_text="long29")
    expect(last).not_to_be_in_viewport()
    page.locator("#lanes button[data-machine]", has_text="long29").dispatch_event("click")
    expect(title).to_contain_text("long29")
    expect(last).to_be_in_viewport(ratio=1)
    assert page.evaluate("scrollY") == 0
    # The result of an action stands in a line that is kept for it.
    shown = page.locator("#machine-body > :visible").first
    below = shown.bounding_box()["y"]
    page.locator('[data-act="release"]').click()
    page.locator("#confirm-cancel").click()
    expect(page.locator("#action-status")).to_contain_text("Release cancelled")
    assert shown.bounding_box()["y"] == below, "the result of an action moved the page"
    # A pressed button looks pressed, of each kind, and a disabled one does not.
    for control in ("#open-launch", "#open-resources", "#refresh-fleet", "#prune", '[data-act="release"]', '[data-act="logs"]', "#fleet .pick", ".render-mode label", "#prune:disabled"):
        if control.endswith(":disabled"):
            page.locator("#prune").evaluate("e => { e.disabled = true; }")
        button = page.locator(control).first
        button.hover()
        assert button.evaluate("e => getComputedStyle(e).filter") == "none", control
        page.mouse.down()
        assert (button.evaluate("e => getComputedStyle(e).filter") == "none") == control.endswith(":disabled"), control
        page.mouse.move(700, 0)
        page.mouse.up()
    page.locator("#prune").evaluate("e => { e.disabled = false; }")
    pick.filter(has_text="bravo").click()
    expect(title).to_contain_text("bravo")
    del fleet[usual:]

    # Paper does not scroll: every machine of a long list is on it, and nothing of the frame that could be pressed.
    page.emulate_media(media="print")
    assert page.evaluate("""() => [...document.querySelectorAll("button, select, input, summary, [role=separator]")]
        .filter((e) => e.checkVisibility() && !e.closest("#machine, .pick, #lanes, #state-chips, .activity")).map((e) => e.id || e.className)""") == ["alarm"]
    expect(page.locator("#fleet .pick .lamp").last).to_be_visible()
    for width in (720, 1050):
        page.set_viewport_size({"width": width, "height": 700})
        assert page.locator(".fleet-list").evaluate("el => getComputedStyle(el).overflowY === 'visible' && getComputedStyle(el).maxHeight === 'none'"), width
        assert page.evaluate("document.body.scrollHeight > innerHeight && getComputedStyle(document.body).overflowY === 'visible'"), width
    page.emulate_media(media="null")
    page.set_viewport_size({"width": 1440, "height": 960})

    page.reload()
    expect(title).to_contain_text("bravo")

    # A folded group stays out of "Select all visible"; Escape in the filter tells the count that a state chip leaves.
    fleet[1]["repo"] = "acme/site"
    page.locator("#fleet-group").select_option("repo")
    page.locator("#refresh-fleet").click()
    page.locator("#fleet .group-head", has_text="acme/site").click()
    page.locator("#check-all").check()
    expect(page.locator("#bulk-count")).to_have_text("2 of 2 visible selected")
    page.locator("#check-all").uncheck()
    page.locator("#fleet-group").select_option("none")
    page.locator("#state-chips [data-lamp=failed]").click()
    search.fill("delta")
    page.keyboard.press("Escape")
    expect(page.locator("#fleet-live")).to_have_text("Filter cleared. Showing 1 of 3 machines")

    # Telemetry that never came is not a lost stream. When the process of a focused End button has ended, focus goes to the next one.
    streams: list[WebSocketRoute] = []
    page.route_web_socket("**/ws/stats?*", lambda ws: streams.append(ws))
    page.locator("#clear-filters").click()
    page.locator("#back-to-summary").click()
    pick.filter(has_text="bravo").click()
    arrived(streams, 1)
    streams[0].send(json.dumps(dict(t="down", message="ssh: connect: timed out", retryMs=4000)))
    expect(page.locator("#telemetry-state")).to_have_text("No telemetry, retrying in 4s: ssh: connect: timed out")
    expect(page.locator("#toasts")).not_to_contain_text("telemetry disconnected")
    rates = ("procsRunning procsTotal gpuPct gpuMemoryUsedMiB gpuMemoryTotalMiB gpuTemperatureC oomKills tcpInUse cpuPct iowaitPct stealPct ctxtPerS memTotalKiB "
             "memUsedKiB memCachedKiB swapUsedKiB netRxBps netTxBps diskReadBps diskWriteBps diskBusyPct netBadPerS tcpRetransPerS")

    def sample(at: int, *names: str) -> None:
        top = [dict(pid=40 + n, started=1, comm=name, cpu=1, mem=1, elapsedS=60) for n, name in enumerate(("hog", "cc1", "ld")) if name in names]
        streams[0].send(json.dumps(dict(t="m", m=dict.fromkeys(rates.split()) | dict(uptimeS=at, load=[0, 0, 0], psi={}, fs=[], corePct=[], ifaces=[], top=top))))

    sample(100, "hog", "cc1", "ld")
    page.get_by_role("button", name="End cc1, pid 41").focus()
    sample(102, "hog", "ld")
    expect(page.get_by_role("button", name="End ld, pid 42")).to_be_focused()
    sample(104, "hog")
    expect(page.get_by_role("button", name="End hog, pid 40")).to_be_focused()
    sample(106)
    expect(title).to_be_focused()
    streams[0].send(json.dumps(dict(t="down", message="reset", retryMs=4000)))
    expect(page.locator("#telemetry-state")).to_have_text("Stream lost, retrying in 4s: reset")
    expect(page.locator("#toasts")).to_contain_text("bravo: telemetry disconnected")

    # The page of a gauntlet machine keeps its place from the first frame on: neither the first sample nor the answer about the run moves a chart.
    # At 1440 by 900 all four charts stand on the first screen, with their values, scale and time.
    fleet[0]["profile"] = fleet[1]["profile"] = "gauntlet"
    answers: list[Route] = []
    page.route("**/api/gauntlet?*", lambda route: answers.append(route))
    figures = page.locator("#run-card .figure-value")
    places = """() => ["#machine-now", "#run-card", ".section-head", ".instrument", ".scope-name", ".scope-axis span", ".under"].flatMap(part =>
        [...document.querySelectorAll(`#machine ${part}`)].filter(e => e.checkVisibility()).map(e => e.getBoundingClientRect()).map(r => [part, r.left, r.top]))
        .filter(([part, , top]) => part !== ".section-head" || top < innerHeight)"""
    wide = {"width": 1440, "height": 900}
    page.set_viewport_size(wide)
    page.reload()
    arrived(streams, 2)
    arrived(answers, 1)
    expect(page.locator("#scope .scope-axis:visible")).to_have_count(4)
    expect(figures).to_have_text(["…"] * 6)
    first = page.evaluate(places)
    interfaces = [dict(name=name, rxBps=1023 * 1024, txBps=1023 * 1024 ** 2) for name in ("ens4", "br-1a2b3c4d5e6f")]
    disks = [dict(mount=mount, type="fuse.overlayfs", sizeKiB=9e8, usedKiB=8e8) for mount in ("/", "/var/lib/containers/storage/overlay")]
    streams[1].send(json.dumps(dict(t="m", m=dict.fromkeys(rates.split(), 1) | dict.fromkeys(("gpuPct", "gpuMemoryUsedMiB", "gpuMemoryTotalMiB", "gpuTemperatureC")) | dict(
        uptimeS=100, load=[128, 128, 128], psi={}, fs=disks, corePct=[50] * 8, ifaces=interfaces, top=[]))))
    expect(page.locator("#v-cpu")).to_contain_text("1% busy")
    moved = [pair for pair in zip(first, page.evaluate(places), strict=True) if pair[0] != pair[1]]
    assert not moved, moved
    assert page.locator(".scope-axis:visible").evaluate_all("els => els.every(e => e.lastChild.getBoundingClientRect().bottom < innerHeight)")
    counts = dict(reviews=3, ok=3, failed=0, timeouts=0, skipped=0, other=0, inFlight=2, tokens=9000, thinking=10, tokPerS=90, live=512, byAgent=dict(codex=dict(reviews=3, tokens=9000)), truncated=False, trend=[None] * 30 + [100, 400, 0, 300, 800, 512])
    told = dict(counts, started="2026-11-03T09:00:00Z", tokPerAgentS=40, linesAdded=30, linesRemoved=4)
    answers.pop().fulfill(json=dict(traces={}, machines={fleet[0]["id"]: told}, fleet=dict(counts, machines=1, linesAdded=30, linesRemoved=4)))
    expect(figures.first).to_have_text("512")
    expect(page.locator("#run-card .lead")).to_contain_text("live, 10 min peak 800")
    expect(page.locator("#machine-now")).to_contain_text("2 reviews in flight")
    moved = [pair for pair in zip(first, page.evaluate(places), strict=True) if pair[0] != pair[1]]
    assert not moved, moved
    # Long names and numbers stay inside their instrument. A panel that scrolls would hide the charts behind it.
    for width in (360, 768, 1280, 1440, 1920):
        page.set_viewport_size({"width": width, "height": 900})
        assert page.locator(".under td:visible").evaluate_all("els => els.every(e => e.getBoundingClientRect().right <= e.closest('.under').getBoundingClientRect().right)"), width
    page.set_viewport_size(wide)
    # A machine that stops loses the figures of its run with the next list, not with the next answer about runs.
    fleet[0]["machine"] = "stopped"
    page.locator("#refresh-fleet").click()
    expect(page.locator("#machine-now")).to_contain_text("Stopped · launched")
    expect(page.locator("#run-card")).to_be_hidden()
    # An answer that failed is told: no figure waits on.
    fleet[0]["machine"] = "running"
    page.reload()
    arrived(answers, 2)  # the list with the stopped machine asked for the other one
    answers.pop().fulfill(status=502, json=dict(error=dict(kind="remote", message="too many SSH reads")))
    expect(figures).to_have_text(["n/a"] * 6)
    expect(page.locator("#troubles")).to_contain_text("The run's figures could not be read: too many SSH reads.")
    # Paper takes no press.
    page.emulate_media(media="print")
    for control in ("#machine-actions", "#back-to-summary", "#log-search", ".section-head button"):
        expect(page.locator(control).first, control).to_be_hidden()
    page.emulate_media(media="null")
    page.unroute("**/api/gauntlet?*")
    for route in answers:
        route.abort()
    fleet[0]["profile"] = fleet[1]["profile"] = "shell"
    page.set_viewport_size({"width": 1440, "height": 960})
    page.reload()

    # The toast of a machine that fails opens it and hands over the focus. The alarm counts the whole fleet, so it lists what no filter may hide.
    fleet[0]["machine"] = "failed"
    page.locator("#back-to-summary").click()
    page.locator("#refresh-fleet").click()
    page.locator("#toasts .toast", has_text="bravo: failed").get_by_role("button", name="Open").press("Enter")
    expect(title).to_contain_text("bravo")
    expect(title).to_be_focused()
    page.locator("#fleet-view").select_option("shell")
    search.fill("no such machine")
    expect(pick).to_have_count(0)
    page.locator("#alarm").click()
    expect(page.locator("#fleet-view")).to_have_value("")
    expect(search).to_have_value("")
    expect(pick).to_have_count(2)
    expect(pick.filter(has_text="bravo")).to_be_visible()
    page.locator("#alarm").click()
    expect(pick).to_have_count(len(fleet))
    fleet[0]["machine"] = "running"
    page.locator("#refresh-fleet").click()
    expect(page.locator("#alarm")).to_have_text("1 failed")
    pick.filter(has_text="bravo").click()
    # With an alarm and an open machine nothing in the header lies on its neighbour, the product name keeps to one line, and
    # the header, the map and the machine end on one line.
    for theme in ("", "win2k"):
        for width in (320, 390, 534, 600, 700, 800, 1000, 1200, 1440, 1700):
            page.set_viewport_size({"width": width, "height": 900})
            over = page.locator(".bar button, .bar .mark, #fleet-count").evaluate_all(OVERLAPS)
            assert over == [], (theme, width, over)
            assert page.locator(".bar .mark").evaluate("el => el.getBoundingClientRect().height < 36"), (theme, width)
            ends = page.evaluate("""["#open-launch", ".map", '#machine-actions [data-act="release"]'].map(q => document.querySelector(q).getBoundingClientRect().right)""")
            assert max(ends) - min(ends) < 1, (theme, width, ends)
        page.locator("#theme-toggle").click()
        expect(page.locator("html[data-theme=win2k]")).to_have_count(0 if theme else 1)
    page.set_viewport_size({"width": 1440, "height": 960})

    # The buttons that act on ticked machines go with the last tick, and the filter may be in a panel that is hidden.
    page.locator("#back-to-summary").click()
    page.locator("#fleet input").first.check()
    page.locator("#bulk-release").focus()
    page.keyboard.press("Enter")
    page.locator("#confirm-ok").click()
    arrived(held, 1)
    held.pop().fulfill(json=dict(ok=True))
    expect(page.locator("#bulk-status")).to_have_text("Released 1 of 1")
    expect(page.locator("#bulk-progress")).to_be_hidden()
    expect(page.locator("#check-all")).to_be_focused()
    search.fill("no such machine")
    page.get_by_role("button", name="Hide Machines panel").click()
    page.locator("[data-focus-key=clear-filters]").click()
    expect(title).to_be_focused()
    page.get_by_role("button", name="Show Machines panel").click()
    expect(search).to_have_value("")

    # Preflight follows the open machine, but not over a typed value. The address of a provider's machine is no SSH host,
    # and Clone leaves out the labels by which Compose knows its own.
    fleet[0].update(backend="ssh", host="box-a:22", dir="/home/you/alpha")
    fleet[1].update(backend="provider", host="203.0.113.9:22", dir="/home/you/beta", labels=["compose=ab12", "role=worker", "compose-slot=worker-1"])
    page.reload()
    page.locator("#fleet-group").select_option("backend")
    expect(page.locator("#fleet .group-head").nth(1)).to_be_attached()
    heads = " ".join(page.locator("#fleet .group-head").all_text_contents())
    assert "ssh box-a:22" in heads and "provider" in heads and "203.0.113.9" not in heads, heads
    page.locator("#fleet-group").select_option("none")
    pick.filter(has_text=fleet[0]["name"]).click()
    page.locator("#open-doctor").click()
    expect(page.locator("#doctor-dir")).to_have_value("/home/you/alpha")
    expect(page.locator("#doctor-host")).to_have_value("box-a:22")
    page.keyboard.press("Escape")
    pick.filter(has_text=fleet[1]["name"]).click()
    page.locator("#open-doctor").click()
    expect(page.locator("#doctor-dir")).to_have_value("/home/you/beta")
    expect(page.locator("#doctor-host")).to_have_value("")
    page.locator("#doctor-dir").fill("/home/you/typed")
    page.keyboard.press("Escape")
    page.locator('[data-act="clone"]').click()
    expect(page.locator('#launch-form [name="labels"]')).to_have_value("role=worker")
    expect(page.locator('#launch-form [name="host"]')).to_have_value("")
    page.keyboard.press("Escape")
    pick.filter(has_text=fleet[0]["name"]).click()
    page.locator("#open-doctor").click()
    expect(page.locator("#doctor-dir")).to_have_value("/home/you/typed")
    expect(page.locator("#doctor-host")).to_have_value("box-a:22")
    page.keyboard.press("Escape")

    # A page older than the server asks for chunks that are gone; only a reload gets the new ones.
    page.route("**/chunk-*.js", lambda route: route.fulfill(status=404))
    page.locator("#open-resources").click()
    expect(page.locator("#fleet-action-status")).to_contain_text("if sortie-manager was updated, reload the page")
    page.unroute("**/chunk-*.js")

    # With Notify on, a hidden tab tells of a failed machine; a list that never comes is told although newer reads wait behind it.
    page.add_init_script("""window.notes = [];
        window.Notification = class { static permission = "granted"; constructor(title, o) { notes.push(o.body); } };
        Object.defineProperty(document, "hidden", { get: () => Boolean(window.away) });""")
    page.clock.install()
    page.reload()
    page.locator("#activity-notify").check()
    page.evaluate("window.away = true")
    fleet[0]["machine"] = "failed"
    page.clock.run_for(16_000)
    expect(page).to_have_title("(2 failed) sortie manager")
    assert page.evaluate("notes") == ["bravo: failed, was running"], "no notification from a hidden tab"
    lists.clear()
    page.route("**/api/sessions", hold)
    page.clock.run_for(150_000)
    expect(page.locator("#sync-time")).to_have_text("Refresh failed")
    for route in lists + probes:  # one still held when the browser closes prints a traceback
        route.abort()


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
        if "PATH" not in os.environ:
            raise RuntimeError(
                "PATH is unset; the fixture server needs bun on PATH. "
                "Re-run with PATH set (e.g. from a login shell), not via env -i without PATH"
            )
        env = {
            "PATH": os.environ["PATH"],
            "HOME": tmp,
            "LC_ALL": "C",
            "TZ": "UTC",
            "SOURCE_DATE_EPOCH": "0",
            "DEMO_SEED": "42",
            "DEMO_NOW": "1796996400",
            "DEMO_CWD": str(checkout),
            "BROWSER_TEST_TOKEN": token,
        }
        with (output / "server.log").open("w", encoding="utf-8") as log, subprocess.Popen(
            ["bun", "--no-env-file", str(HERE / "server.ts")],
            cwd=home, env=env, stdout=subprocess.PIPE, stderr=log, text=True, encoding="utf-8",
            start_new_session=True,
        ) as server:
            try:
                assert server.stdout is not None
                with selectors.DefaultSelector() as ready:
                    ready.register(server.stdout, selectors.EVENT_READ)
                    if not ready.select(timeout=120):
                        raise RuntimeError("Fixture server did not become ready")
                port = server.stdout.readline().strip()
                if not port.isdecimal():
                    raise RuntimeError("Fixture server did not report a port")
                base = f"http://127.0.0.1:{port}"

                with sync_playwright() as playwright:
                    # Empty counts as unset, as for the other variables here
                    # and in the Makefile (``$${CHROMIUM:-}``).
                    chromium = os.environ.get("CHROMIUM") or None
                    if chromium is not None and not Path(chromium).is_file():
                        raise RuntimeError(
                            f"CHROMIUM={chromium!r} is not an existing file; "
                            "point CHROMIUM at a Chromium executable or unset it "
                            "to use Playwright's bundled Chromium"
                        )
                    try:
                        browser = playwright.chromium.launch(
                            executable_path=chromium,
                            args=["--disable-background-networking"],
                        )
                    except Exception as launch_error:
                        # The browser is a download of its own: a fresh clone has the
                        # driver and no browser, and Playwright's "Executable doesn't
                        # exist" says neither how to get one nor that CHROMIUM may name one.
                        if chromium is None:
                            raise RuntimeError(
                                "Playwright's bundled Chromium is not installed; "
                                "run `PYTHONHASHSEED=0 UV_CACHE_DIR=.scratch/uv-cache PLAYWRIGHT_BROWSERS_PATH=.scratch/ms-playwright uvx --no-sources --no-config --isolated --no-managed-python --python 3.12.3 --default-index=https://pypi.org/simple playwright==1.61.0 pyee==13.0.1 greenlet==3.5.6 typing-extensions==4.16.0 install chromium` once (with uv 0.14.0, as `make test-browser` requires), or set "
                                "CHROMIUM=/path/to/chromium (see docs/browser-e2e.md)"
                            ) from launch_error
                        raise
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
                            races(page, base)
                            assert not errors, "\n".join(errors)
                        except Exception:
                            with suppress(Exception):
                                page.screenshot(path=output / "failure.png", timeout=3_000)
                            raise
                    finally:
                        browser.close()
            finally:
                # The server has a session of its own (start_new_session). The whole
                # group is ended, or processes of the demo fleet would outlive the run.
                try:
                    os.killpg(server.pid, 15)
                except ProcessLookupError:
                    pass
                try:
                    server.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(server.pid, 9)
                    except ProcessLookupError:
                        pass
                    server.wait()
    print("Chromium browser scenarios passed")


if __name__ == "__main__":
    main()
