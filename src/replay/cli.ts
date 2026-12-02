// Usage: npm run replay [-- fixtures/<file>.json]
// Writes exports/<name>.json (state + trace) and panel/public/snapshot.json.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { runReplay, type Fixture } from "./runner";

const fixturePath = resolve(process.argv[2] ?? "fixtures/replay-session.json");
const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as Fixture;
const result = await runReplay(fixture);

mkdirSync("exports", { recursive: true });
const exportPath = `exports/${basename(fixturePath, ".json")}.export.json`;
writeFileSync(exportPath, JSON.stringify(result, null, 2) + "\n");
writeFileSync("panel/public/snapshot.json", JSON.stringify(result.panel, null, 2) + "\n");

const writes = result.trace.commands.filter((c) => c.write).length;
console.log(`replayed ${fixture.name}: ${result.trace.audit.length} audit entries, ${writes} simulated writes, ${result.restarts} restart(s)`);
console.log(`mode ${result.panel.mode}; entry blocks: ${result.panel.entryBlockReasons.join(", ") || "none"}`);
console.log(`wrote ${exportPath} and panel/public/snapshot.json`);
