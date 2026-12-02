// Loads the replay list and the chosen timeline. If no timelines exist it
// falls back to the single exported snapshot.json.
import { useCallback, useEffect, useState } from "react";
import type { PanelSnapshot } from "../../src/engine/panelSnapshot";
import { ReplayViewer, type Timeline } from "./ReplayViewer";
import { StatusPanel } from "./StatusPanel";

interface Entry {
  name: string;
  title: string;
  description: string;
  steps: number;
}

const getJson = async <T,>(url: string): Promise<T> => {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return (await res.json()) as T;
};

/** URL hash `#<scenario>/<step>` so a demo can link straight to a step. */
function readHash(): { name?: string; step?: number } {
  const [name, step] = window.location.hash.replace(/^#/, "").split("/");
  return { name: name || undefined, step: step ? Number(step) : undefined };
}

export function App() {
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [name, setName] = useState<string | undefined>(readHash().name);
  const [timeline, setTimeline] = useState<Timeline | null>(null);
  const [snapshot, setSnapshot] = useState<PanelSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getJson<Entry[]>("/replays/index.json")
      .then((list) => {
        setEntries(list);
        setName((n) => (n && list.some((e) => e.name === n) ? n : list[0]?.name));
      })
      .catch(() =>
        getJson<PanelSnapshot>("/snapshot.json")
          .then(setSnapshot)
          .catch((e: unknown) => setError(String(e))),
      );
  }, []);

  useEffect(() => {
    if (!name) return;
    setTimeline(null);
    getJson<Timeline>(`/replays/${name}.json`)
      .then(setTimeline)
      .catch((e: unknown) => setError(String(e)));
  }, [name]);

  const onStepChange = useCallback(
    (step: number) => {
      if (name) history.replaceState(null, "", `#${name}/${step}`);
    },
    [name],
  );

  const current = entries?.find((e) => e.name === name);

  return (
    <>
      <header className="topbar">
        <div className="brand">
          <strong>Kairos engine status</strong>
          <span className="sim">Simulation only · local fixtures · no real orders</span>
        </div>
        {entries && entries.length > 1 && (
          <nav className="tabs" aria-label="Scenarios">
            {entries.map((e) => (
              <button key={e.name} type="button" aria-pressed={e.name === name} onClick={() => setName(e.name)}>
                {e.title.split(":")[0]}
              </button>
            ))}
          </nav>
        )}
      </header>

      <main className="page">
        {error ? (
          <div className="card">
            <h1>No replay data loaded</h1>
            <p>
              {error}. Run <code>npm run replay</code>, then reload this page.
            </p>
          </div>
        ) : timeline && current ? (
          <>
            <div className="intro">
              <h1>{current.title}</h1>
              <p className="muted">{current.description}</p>
              <p className="muted small hint">Use ← and → to step, Space to play, Home or End to jump. Changed values are highlighted.</p>
            </div>
            <ReplayViewer key={timeline.name} timeline={timeline} initialStep={readHash().name === timeline.name ? readHash().step : 0} onStepChange={onStepChange} />
          </>
        ) : snapshot ? (
          <StatusPanel snapshot={snapshot} />
        ) : (
          <p className="muted">Loading…</p>
        )}
      </main>
    </>
  );
}
