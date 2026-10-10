"""Desktop shell: local FastAPI server + native webview window."""

from __future__ import annotations

import atexit
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WEB_DIST = ROOT / "web" / "dist"
# WebKitGTK Gtk.Application id (it.davidcoen.qa-dashboard.desktop).
APP_ID = "it.davidcoen.qa-dashboard"
# Chromium Wayland app_id for --app=http://127.0.0.1:9470/ (dock matching).
CHROME_APP_CLASS = "Chrome-127.0.0.1__-Default"
ICON_CANDIDATES = (
    Path.home() / ".local" / "share" / "icons" / "hicolor" / "256x256" / "apps" / "qa-dashboard.png",
    Path.home() / ".local" / "share" / "icons" / "hicolor" / "scalable" / "apps" / "qa-dashboard.svg",
    ROOT / "packaging" / "qa-dashboard.svg",
)

_server_proc: subprocess.Popen[bytes] | None = None


def _resolve_icon() -> str | None:
    for path in ICON_CANDIDATES:
        if path.is_file():
            return str(path)
    return None


def _configure_gtk_app_id() -> None:
    """pywebview creates Gtk.Application with id=None → generic dock icon on GNOME."""
    import gi

    gi.require_version("Gtk", "3.0")
    gi.require_version("Gdk", "3.0")
    from gi.repository import Gdk, Gtk

    if not getattr(Gtk.Application, "_qa_dashboard_app_id_patched", False):
        _original_new = Gtk.Application.new

        def _new_with_id(application_id=None, flags=0):  # noqa: ANN001
            return _original_new(APP_ID, flags)

        Gtk.Application.new = _new_with_id  # type: ignore[method-assign]
        Gtk.Application._qa_dashboard_app_id_patched = True  # type: ignore[attr-defined]

    # X11 fallback when Wayland app_id matching is unavailable.
    try:
        Gdk.set_program_class(APP_ID)
    except Exception:  # noqa: BLE001
        pass


def _server_cfg() -> tuple[str, int]:
    from .config import load_config

    cfg = load_config().get("server", {})
    host = str(cfg.get("host", "127.0.0.1"))
    port = int(cfg.get("port", 9470))
    return host, port


def _base_url(host: str, port: int) -> str:
    # Bind may be 0.0.0.0; always open the UI on loopback.
    open_host = "127.0.0.1" if host in {"0.0.0.0", "::", "[::]"} else host
    return f"http://{open_host}:{port}"


def _health_ok(base: str, timeout: float = 0.4) -> bool:
    try:
        with urllib.request.urlopen(f"{base}/api/health", timeout=timeout) as resp:
            return 200 <= getattr(resp, "status", 200) < 300
    except (urllib.error.URLError, TimeoutError, OSError):
        return False


def _port_in_use(host: str, port: int) -> bool:
    probe_host = "127.0.0.1" if host in {"0.0.0.0", "::", "[::]"} else host
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.3)
        return sock.connect_ex((probe_host, port)) == 0


def _stop_owned_server() -> None:
    global _server_proc
    proc = _server_proc
    _server_proc = None
    if proc is None:
        return
    if proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=2)


def _start_owned_server(host: str, port: int) -> subprocess.Popen[bytes]:
    """Run uvicorn as a child process so it outlives GTK quirks and stays owned."""
    global _server_proc
    _stop_owned_server()
    proc = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "uvicorn",
            "server.main:app",
            "--host",
            host,
            "--port",
            str(port),
            "--log-level",
            "info",
        ],
        cwd=str(ROOT),
        stdout=None,
        stderr=None,
        start_new_session=True,
    )
    _server_proc = proc
    atexit.register(_stop_owned_server)
    return proc


def _wait_ready(base: str, seconds: float = 30.0, proc: subprocess.Popen[bytes] | None = None) -> bool:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if proc is not None and proc.poll() is not None:
            return False
        if _health_ok(base):
            return True
        time.sleep(0.15)
    return False


def _notify(title: str, body: str) -> None:
    try:
        subprocess.run(
            ["notify-send", "--app-name=QA Dashboard", title, body],
            check=False,
            capture_output=True,
        )
    except OSError:
        pass


def _ensure_server(host: str, port: int, base: str) -> bool:
    """Prefer an owned child server. Reuse a healthy external one only if present."""
    if _health_ok(base):
        # Another instance (e.g. ./start.sh) already serves the API — reuse it.
        print(f"Reusing already running server at {base}", flush=True)
        return True

    if _port_in_use(host, port):
        msg = f"Port {port} is busy but /api/health is not responding."
        print(msg, file=sys.stderr)
        _notify("QA Dashboard", msg)
        return False

    proc = _start_owned_server(host, port)
    if not _wait_ready(base, proc=proc):
        code = proc.poll()
        msg = f"Server did not become ready at {base}" + (f" (exit {code})" if code is not None else "")
        print(msg, file=sys.stderr)
        _notify("QA Dashboard", msg)
        _stop_owned_server()
        return False
    print(f"Started API server at {base} (pid {proc.pid})", flush=True)
    return True


def _find_chrome() -> str | None:
    for name in (
        "google-chrome-stable",
        "google-chrome",
        "chromium",
        "chromium-browser",
        "brave-browser",
    ):
        path = shutil.which(name)
        if path:
            return path
    return None


def _pick_gui() -> str:
    """Pick the desktop UI engine.

    Preference:
    1. Google Chrome / Chromium ``--app=`` — real H.264/WebCodecs (same as the browser).
    2. Qt WebEngine — Chromium shell but Arch builds often lack proprietary H.264.
    3. WebKitGTK — MJPEG fallback only.

    Override with ``QA_DASHBOARD_GUI=chrome|qt|gtk``.
    """
    forced = (os.environ.get("QA_DASHBOARD_GUI") or "").strip().lower()
    if forced in {"chrome", "gtk", "qt"}:
        return forced

    if _find_chrome():
        return "chrome"

    os.environ.setdefault("QT_API", "pyqt6")
    try:
        import qtpy  # noqa: F401
        from PyQt6.QtWebEngineWidgets import QWebEngineView  # noqa: F401

        return "qt"
    except Exception:  # noqa: BLE001
        return "gtk"


def _seed_chrome_profile(profile: Path) -> None:
    """Disable Translate UI and prefer the system (native) title bar."""
    import json

    default = profile / "Default"
    default.mkdir(parents=True, exist_ok=True)
    prefs_path = default / "Preferences"
    prefs: dict = {}
    if prefs_path.is_file():
        try:
            prefs = json.loads(prefs_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            prefs = {}
    translate = prefs.setdefault("translate", {})
    if isinstance(translate, dict):
        translate["enabled"] = False
    # custom_chrome_frame=false → Settings “Use system title bar and borders”.
    # On Wayland/GNOME Mutter has no SSD, so we also force X11 in _run_chrome_app.
    browser = prefs.setdefault("browser", {})
    if isinstance(browser, dict):
        browser["custom_chrome_frame"] = False
        browser["enable_spellchecking"] = browser.get("enable_spellchecking", True)
    prefs_path.write_text(json.dumps(prefs), encoding="utf-8")


def _run_chrome_app(chrome: str, ui_url: str) -> int:
    """Open the dashboard in a Chrome app window (blocks until the window closes)."""
    profile = Path.home() / ".local" / "share" / "qa-dashboard" / "chrome-app"
    profile.mkdir(parents=True, exist_ok=True)
    _seed_chrome_profile(profile)
    # Stable --app URL (no ?v=) so WM class / desktop id stay predictable.
    app_url = ui_url.split("?", 1)[0].rstrip("/") + "/"
    # GNOME Mutter (Wayland) only offers client-side decorations for Chrome, so the
    # window keeps Chrome’s gray title bar. XWayland + system frame uses the native
    # GNOME title bar while keeping real H.264/WebCodecs.
    ozone = os.environ.get("QA_DASHBOARD_CHROME_OZONE", "x11").strip().lower() or "x11"
    cmd = [
        chrome,
        f"--user-data-dir={profile}",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-features=Translate,TranslateUI,TranslateScript",
        "--disable-translate",
        f"--ozone-platform={ozone}",
        f"--class={CHROME_APP_CLASS}",
        f"--app={app_url}",
        "--window-size=1440,900",
    ]
    print(f"Desktop GUI backend: chrome ({chrome}, ozone={ozone}, native title bar)", flush=True)
    try:
        return int(subprocess.call(cmd))
    except KeyboardInterrupt:
        return 0


def _run_webview(gui: str, ui_url: str) -> int:
    try:
        import webview
    except ImportError:
        msg = "Missing pywebview. Run: .venv/bin/pip install -r requirements.txt"
        print(msg, file=sys.stderr)
        _notify("QA Dashboard", msg)
        return 1

    if gui == "gtk":
        try:
            import gi  # noqa: F401

            _configure_gtk_app_id()
        except ImportError:
            msg = (
                "No Chrome/Chromium, and WebKitGTK (gi) is missing.\n"
                "Install Google Chrome (preferred for H.264 Live), or:\n"
                "  .venv/bin/pip install QtPy PyQt6 PyQt6-WebEngine\n"
                "  sudo pacman -S python-gobject webkit2gtk-4.1"
            )
            print(msg, file=sys.stderr)
            _notify("QA Dashboard", "Missing desktop webview backend (see terminal).")
            return 1

    window = webview.create_window(
        "QA Dashboard",
        ui_url,
        width=1440,
        height=900,
        min_size=(960, 640),
        background_color="#0a0a0a",
    )
    assert window is not None

    storage = Path.home() / ".local" / "share" / "qa-dashboard" / f"webview-{gui}-v1"
    storage.mkdir(parents=True, exist_ok=True)

    print(f"Desktop GUI backend: {gui}", flush=True)
    try:
        webview.start(
            gui=gui,
            private_mode=False,
            storage_path=str(storage),
            icon=_resolve_icon(),
        )
    except KeyboardInterrupt:
        return 0
    except Exception as exc:  # noqa: BLE001
        msg = f"Failed to open desktop window ({gui}): {exc}"
        print(msg, file=sys.stderr)
        _notify("QA Dashboard", str(exc))
        return 1
    return 0


def main() -> int:
    if not (WEB_DIST / "index.html").is_file():
        msg = "Frontend not built. Run: cd web && npm run build"
        print(msg, file=sys.stderr)
        _notify("QA Dashboard", msg)
        return 1

    gui = _pick_gui()

    host, port = _server_cfg()
    base = _base_url(host, port)

    if not _ensure_server(host, port, base):
        return 1

    ui_url = f"{base}/?v={int(time.time())}"

    try:
        if gui == "chrome":
            chrome = _find_chrome()
            if chrome:
                return _run_chrome_app(chrome, ui_url)
            print("Chrome/Chromium not found; trying Qt WebEngine…", file=sys.stderr)
            gui = "qt"
        return _run_webview(gui, ui_url)
    finally:
        _stop_owned_server()


if __name__ == "__main__":
    raise SystemExit(main())
