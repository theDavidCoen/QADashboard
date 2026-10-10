import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";

const MIGRATE_FLAG = "qa_dashboard_prefs_migrated_from_webview";

/** One-shot: copy appearance/theme from WebKitGTK profile into this browser's localStorage. */
async function migratePrefsFromWebviewIfNeeded(): Promise<boolean> {
  try {
    if (localStorage.getItem(MIGRATE_FLAG) === "1") return false;
    const res = await fetch("/api/local-prefs/from-webview");
    if (!res.ok) {
      localStorage.setItem(MIGRATE_FLAG, "1");
      return false;
    }
    const body = (await res.json()) as { prefs?: Record<string, string> };
    const prefs = body.prefs ?? {};
    if (!Object.keys(prefs).length) {
      localStorage.setItem(MIGRATE_FLAG, "1");
      return false;
    }
    for (const [key, value] of Object.entries(prefs)) {
      localStorage.setItem(key, value);
    }
    localStorage.setItem(MIGRATE_FLAG, "1");
    return true;
  } catch {
    try {
      localStorage.setItem(MIGRATE_FLAG, "1");
    } catch {
      /* ignore */
    }
    return false;
  }
}

async function boot(): Promise<void> {
  const reloaded = await migratePrefsFromWebviewIfNeeded();
  if (reloaded) {
    // Apply restored appearance/theme with a clean boot.
    window.location.reload();
    return;
  }
  createRoot(document.getElementById("root")!).render(<App />);
}

void boot();
