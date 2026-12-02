// Usage:
//   npm run replay                         replays every fixture in fixtures/
//   npm run replay -- fixtures/<file>.json replays one fixture
// For each fixture it writes exports/<name>.export.json (final state + full
// command/audit trace) and panel/public/replays/<name>.json (step timeline).
// panel/public/snapshot.json is the final snapshot of replay-session.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { runReplay, type Fixture } from "./runner";

const json = (v: unknown) => JSON.stringify(v, null, 2) + "\n";
const paths = process.argv[2]
  ? [resolve(process.argv[2])]
  : readdirSync("fixtures").filter((f) => f.endsWith(".json")).sort().map((f) => join("fixtures", f));

mkdirSync("exports", { recursive: true });
mkdirSync("panel/public/replays", { recursive: true });

for (const path of paths) {
  const fixture = JSON.parse(readFileSync(path, "utf8")) as Fixture;
  const name = basename(path, ".json");
  const { timeline, ...result } = await runReplay(fixture);
  writeFileSync(`exports/${name}.export.json`, json(result));
  writeFileSync(
    `panel/public/replays/${name}.json`,
    json({ name, title: fixture.title ?? name, description: fixture.description ?? "", steps: timeline }),
  );
  if (name === "replay-session") writeFileSync("panel/public/snapshot.json", json(result.panel));

  const writes = result.trace.commands.filter((c) => c.write).length;
  console.log(`${name}: ${timeline.length} steps, ${result.trace.audit.length} audit entries, ${writes} simulated writes, ${result.restarts} restart(s)`);
  console.log(`  final mode ${result.panel.mode}; entry blocks: ${result.panel.entryBlockReasons.join(", ") || "none"}`);
}

// The panel's scenario list: every timeline currently in panel/public/replays.
const index = readdirSync("panel/public/replays")
  .filter((f) => f.endsWith(".json") && f !== "index.json")
  .sort((a, b) => (a === "replay-session.json" ? -1 : b === "replay-session.json" ? 1 : a.localeCompare(b)))
  .map((f) => {
    const t = JSON.parse(readFileSync(join("panel/public/replays", f), "utf8")) as { name: string; title: string; description: string; steps: unknown[] };
    return { name: t.name, title: t.title, description: t.description, steps: t.steps.length };
  });
writeFileSync("panel/public/replays/index.json", json(index));
console.log(`wrote exports/, panel/public/replays/ and panel/public/snapshot.json`);
