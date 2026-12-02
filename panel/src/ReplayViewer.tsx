// Steps through a replay timeline exported by `npm run replay`. The buttons
// only move through recorded snapshots; nothing is sent to the engine.
import { useCallback, useEffect, useRef, useState } from "react";
import type { TimelineStep } from "../../src/replay/runner";
import { StatusPanel } from "./StatusPanel";
import { describeAudit, describeCommand, utcTime } from "./describe";

export interface Timeline {
  name: string;
  title: string;
  description: string;
  steps: TimelineStep[];
}

const SOURCE_TEXT: Record<TimelineStep["source"], string> = {
  start: "Start",
  fixture: "Fixture event",
  exchange: "Exchange report",
  restart: "Restart",
};

export function ReplayViewer({
  timeline,
  initialStep,
  onStepChange,
  autoplayMs = 1500,
}: {
  timeline: Timeline;
  initialStep?: number;
  onStepChange?: (step: number) => void;
  autoplayMs?: number;
}) {
  const last = timeline.steps.length - 1;
  const [index, setIndex] = useState(() => Math.min(Math.max(initialStep ?? 0, 0), last));
  const [playing, setPlaying] = useState(false);
  const listRef = useRef<HTMLOListElement>(null);

  const go = useCallback((i: number) => setIndex(Math.min(Math.max(i, 0), last)), [last]);

  useEffect(() => {
    onStepChange?.(index);
  }, [index, onStepChange]);

  // Autoplay for demos: one step every autoplayMs, stopping at the end.
  useEffect(() => {
    if (!playing) return;
    if (index >= last) {
      setPlaying(false);
      return;
    }
    const t = setTimeout(() => setIndex((i) => Math.min(i + 1, last)), autoplayMs);
    return () => clearTimeout(t);
  }, [playing, index, last, autoplayMs]);

  // Keyboard: arrows step, Home/End jump, space plays or pauses.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName) && target.getAttribute("type") !== "range") return;
      if (e.key === "ArrowRight") go(index + 1);
      else if (e.key === "ArrowLeft") go(index - 1);
      else if (e.key === "Home") go(0);
      else if (e.key === "End") go(last);
      else if (e.key === " " && target?.tagName !== "BUTTON") setPlaying((p) => !p);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, index, last]);

  // Keep the current step visible inside the step list, without scrolling the page.
  useEffect(() => {
    const list = listRef.current;
    const item = list?.querySelector<HTMLElement>('[aria-current="step"]');
    if (!list || !item) return;
    const top = item.offsetTop - list.offsetTop;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (top + item.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + item.offsetHeight - list.clientHeight;
  }, [index]);

  const step = timeline.steps[index]!;
  const previous = index > 0 ? timeline.steps[index - 1]!.snapshot : undefined;
  const lines = step.audit.map(describeAudit);

  return (
    <div className="viewer">
      <div className="stepper" role="group" aria-label="Replay controls">
        <div className="stepper-buttons">
          <button type="button" onClick={() => go(0)} disabled={index === 0} aria-label="First step">
            ⏮
          </button>
          <button type="button" onClick={() => go(index - 1)} disabled={index === 0}>
            ← Prev
          </button>
          <button type="button" className="primary" onClick={() => setPlaying((p) => !p)} disabled={index === last && !playing}>
            {playing ? "Pause" : "Play"}
          </button>
          <button type="button" onClick={() => go(index + 1)} disabled={index === last}>
            Next →
          </button>
          <button type="button" onClick={() => go(last)} disabled={index === last} aria-label="Last step">
            ⏭
          </button>
        </div>
        <label className="slider">
          <span className="sr-only">Step</span>
          <input type="range" min={0} max={last} value={index} onChange={(e) => go(Number(e.target.value))} />
        </label>
        <p className="step-count" data-testid="step-count">
          Step {index} of {last} · {utcTime(step.atMs)}
        </p>
      </div>

      <div className="layout">
        <section className="card happened" aria-labelledby="happened-h" aria-live="polite">
          <p className="tag">{SOURCE_TEXT[step.source]}</p>
          <h2 id="happened-h" className="step-title" data-testid="step-title">
            {step.label}
          </h2>
          {lines.length === 0 ? (
            <p className="muted small">No engine decision at this step.</p>
          ) : (
            <ul className="lines">
              {lines.map((l, i) => (
                <li key={i} className={l.tone === "alert" ? "alert-line" : ""}>
                  {l.text}
                </li>
              ))}
            </ul>
          )}
          {step.commands.length > 0 && (
            <div className="commands">
              <p className="label">Simulated commands sent to the local exchange</p>
              <ul>
                {step.commands.map((c, i) => (
                  <li key={i}>
                    <code>{describeCommand(c)}</code>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>

        <div className="state">
          <StatusPanel snapshot={step.snapshot} previous={previous} />
        </div>

        <section className="card log" aria-labelledby="log-h">
          <h2 id="log-h">All steps</h2>
          <ol ref={listRef}>
            {timeline.steps.map((s) => {
              const flagged = s.audit.some((a) => describeAudit(a).tone === "alert");
              return (
                <li key={s.index}>
                  <button
                    type="button"
                    aria-current={s.index === index ? "step" : undefined}
                    className={flagged ? "flagged" : ""}
                    onClick={() => go(s.index)}
                  >
                    <span className="num">{s.index}</span>
                    <span className="txt">{s.label}</span>
                  </button>
                </li>
              );
            })}
          </ol>
        </section>
      </div>
    </div>
  );
}
