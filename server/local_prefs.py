"""Export WebKitGTK localStorage prefs for migration into Chrome --app profiles."""

from __future__ import annotations

import sqlite3
from pathlib import Path

PREFS_HOME = Path.home() / ".local" / "share" / "qa-dashboard"

# Keys the UI persists client-side (appearance includes custom/liquid backgrounds).
INTERESTING_KEYS = (
    "qa_dashboard_appearance_v2",
    "qa_dashboard_appearance_v1",
    "qa_dashboard_theme",
    "qa-dashboard.sidebarGroupsCollapsed",
)


def _decode_webkit_text(raw: object) -> str:
    if isinstance(raw, bytes):
        # WebKitGTK ItemTable values are typically UTF-16LE.
        try:
            return raw.decode("utf-16-le")
        except UnicodeDecodeError:
            return raw.decode("utf-8", errors="replace")
    return str(raw)


def _webview_localstorage_paths() -> list[Path]:
    """Newest-first WebKit localStorage DB candidates."""
    names = (
        "webview-v7",
        "webview-v6",
        "webview-v5",
        "webview-v4",
        "webview-v3",
        "webview-v2",
        "webview",
    )
    paths: list[Path] = []
    for name in names:
        candidate = PREFS_HOME / name / "localstorage" / "http_127.0.0.1_9470.localstorage"
        if candidate.is_file():
            paths.append(candidate)
    return paths


def read_webkit_local_prefs() -> dict[str, str]:
    """Return interesting localStorage key→value from the richest WebKit profile."""
    best: dict[str, str] = {}
    best_score = -1
    for db_path in _webview_localstorage_paths():
        try:
            con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        except sqlite3.Error:
            continue
        try:
            rows = con.execute("SELECT key, value FROM ItemTable").fetchall()
        except sqlite3.Error:
            con.close()
            continue
        con.close()
        prefs: dict[str, str] = {}
        for key_raw, value_raw in rows:
            key = _decode_webkit_text(key_raw).rstrip("\x00")
            if key not in INTERESTING_KEYS:
                continue
            prefs[key] = _decode_webkit_text(value_raw)
        # Prefer profiles that still have appearance_v2 (custom/liquid backgrounds).
        score = len(prefs.get("qa_dashboard_appearance_v2", "")) + len(
            prefs.get("qa_dashboard_appearance_v1", "")
        )
        if score > best_score:
            best_score = score
            best = prefs
    return best
