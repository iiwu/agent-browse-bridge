"""Console smoke test: the served page must parse and render without a running browser.

Runs against the live hub when it answers on :3220 (what the user actually sees), otherwise serves
public/index.html with stubbed API responses. Catches the two classes of blank-screen bugs seen so far:
a page script that does not parse, and a runtime error before the task list renders.
"""
import json
import os
import sys
import time
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PAGE = ROOT / "public" / "index.html"
BASE = os.environ.get("AGENT_BRIDGE_URL", "http://127.0.0.1:3220")


def _token() -> str:
    """AGENT_BRIDGE_WEB_TOKEN, else web.token from the checkout's config.yaml (what the running hub uses)."""
    env = os.environ.get("AGENT_BRIDGE_WEB_TOKEN", "")
    if env:
        return env
    cfg = ROOT / "config.yaml"
    if cfg.exists():
        for line in cfg.read_text(encoding="utf-8").splitlines():
            s = line.strip()
            if s.startswith("token:"):
                return s.split(":", 1)[1].strip().strip('"').strip("'")
    return ""


TOKEN = _token()

STUB_STATUS = {
    "uptimeSec": 3412,
    "relay": {"connected": True},
    "sites": [{"site": "muse"}, {"site": "hark"}],
    "current": {"muse": {"id": "main", "name": "Main chat", "kind": "main", "url": "https://muse.ai/"}, "hark": None},
    "activity": {"muse": {"text": "", "busy": False}},
    "blocked": {},
    "caps": {"muse": {"rename": True}},
}
STUB_TASKS = {
    "muse": {"tasks": [{"id": "main", "name": "Main chat", "kind": "main", "url": "https://muse.ai/"}, {"id": "x", "name": "o3ku/SongBird", "kind": "side"}]},
    "hark": {"tasks": [{"id": "main", "name": "Main chat", "kind": "main", "url": "https://hark.com/chat"}]},
}
STUB_TX = {
    "showing": True,
    "url": "https://muse.ai/",
    "messages": [
        {"id": "1", "role": "user", "text": "整理今天的项目进展。", "time": "10:01"},
        {"id": "2", "role": "assistant", "text": "PR 在这里。", "time": "10:02",
         "attachments": [{"kind": "link", "name": "GitHub PR", "href": "https://github.com/o3ku/SongBird/pull/25"}]},
    ],
    "hasMoreOlder": False,
    "activity": {"text": "", "busy": False},
}


def live_hub() -> bool:
    try:
        import urllib.request
        with urllib.request.urlopen(BASE + "/api/health", timeout=2) as r:
            return json.load(r).get("ok") is True
    except Exception:
        return False


def main() -> int:
    if not (TOKEN and live_hub()):
        print("console: no token / no live hub; running against the stubbed API", file=sys.stderr)
    errors: list[str] = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=pw.chromium.executable_path)
        try:
            page = browser.new_page(viewport={"width": 1320, "height": 800})
            page.set_default_timeout(8000)
            page.on("pageerror", lambda e: errors.append(str(e) + " @ " + " <- ".join(l.strip()[:120] for l in (getattr(e, "stack", "") or "").split("\n")[1:4])))
            use_live = bool(TOKEN) and live_hub()
            if use_live:
                page.goto(f"{BASE}/#token={TOKEN}", wait_until="domcontentloaded")
                def route(r):
                    path = urlparse(r.request.url).path
                    if path == "/":
                        return r.fulfill(path=PAGE, content_type="text/html; charset=utf-8")
                    if path == "/api/events":
                        return r.fulfill(content_type="text/event-stream", body="event: log\ndata: {}\n\nevent: live\ndata: {}\n\n")
                    if path == "/api/tasks":
                        return r.fulfill(json={"muse": {"tasks": STUB_TASKS["muse"]["tasks"], "stale": True}, "hark": {"tasks": [], "stale": True}})
                    if path.startswith("/api/tasks"):
                        site = path.split("site=")[-1]
                        return r.fulfill(json=STUB_TASKS.get(site, {"tasks": []}))
                    body = {"/api/status": STUB_STATUS, "/api/config": {"config": {}}, "/api/session/open": STUB_TX, "/api/session/read": STUB_TX}
                    return r.fulfill(json=body.get(path, {}))
                page.route("**/*", route)
                page.goto(BASE + "/#token=stub", wait_until="domcontentloaded")
            t0 = time.time()
            # The hub may be busy with a real page read; give the list up to 30 s like a user would.
            page.wait_for_selector(".taskitem", state="attached", timeout=30_000)
            first = round((time.time() - t0) * 1000)
            page.wait_for_function("!document.querySelector('#refreshTasks').disabled")
            groups = page.locator(".sitegroup").count()
            items = page.locator(".taskitem").count()
            assert groups >= 1 and items >= 1, f"task list did not render: {groups} groups, {items} items"
            # Notices only appear for events after the page loaded; the history replay must stay silent.
            page.wait_for_timeout(600)
            assert page.locator("#notices .banner").count() == 0, "replayed history raised a notice"
            # Open a task: the transcript renders, links are clickable URLs with no separate 打开 action.
            page.locator(".taskitem").first.click()
            page.wait_for_selector(".bubble", state="attached")
            if page.locator(".url-link").count():
                a = page.locator(".url-link").first
                href, rel = a.get_attribute("href") or "", a.get_attribute("rel") or ""
                assert href.startswith("http") and "noopener" in rel, f"link attachment is not a safe clickable URL: href={href!r} rel={rel!r}"
            # Link attachments are clickable URLs themselves: no separate 打开 anchor inside an attachment chip
            # (the word may legitimately appear in message text).
            stray = page.locator('.att a', has_text='打开').count()
            assert stray == 0, f"{stray} attachment chip(s) still carry a separate 打开 action"
            # The other tabs must still switch.
            for tab in ("status", "config", "debug"):
                page.click(f'nav [data-tab="{tab}"]')
                assert page.locator(f"#tab-{tab}").is_visible(), f"tab {tab} did not become visible"
            page.wait_for_timeout(300)  # let a late page error surface before judging
            if errors:
                raise AssertionError(f"page error(s): {errors}")
            print(f"console ok: {groups} groups, {items} items, first list in {first} ms, errors: {errors}")
            return 0
        finally:
            browser.close()


if __name__ == "__main__":
    try:
        sys.exit(main())
    except AssertionError as e:
        print(f"console FAILED: {e}", file=sys.stderr)
        sys.exit(1)
