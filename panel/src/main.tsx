import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { PanelSnapshot } from "../../src/engine/panelSnapshot";
import { StatusPanel } from "./StatusPanel";
import "./panel.css";

function App() {
  const [snapshot, setSnapshot] = useState<PanelSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/snapshot.json", { cache: "no-store" })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<PanelSnapshot>;
      })
      .then(setSnapshot)
      .catch((e: unknown) => setError(String(e)));
  }, []);

  if (error)
    return (
      <main className="panel">
        <h1>No snapshot loaded</h1>
        <p>
          Could not read <code>snapshot.json</code> ({error}). Run <code>npm run replay</code> and reload.
        </p>
      </main>
    );
  if (!snapshot) return <main className="panel muted">Loading snapshot…</main>;
  return <StatusPanel snapshot={snapshot} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
