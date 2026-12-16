import { existsSync, readFileSync } from "node:fs";

import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { areas } from "./feature-map.mjs";

const repo = new URL("../../", import.meta.url);
const read = (file) => readFileSync(new URL(file, repo), "utf8");
function listIn(file, block, item) {
  const found = [...(block.exec(read(file))?.[1] ?? "").matchAll(item)].map((match) => match[1]);
  if (!found.length) throw new Error(`Cannot read the ids in ${file}`);
  return found;
}

function webRoutes() {
  const app = read("apps/web/src/App.tsx");
  const single = [...app.matchAll(/<Route\s+(?:key=\{\w+\}\s+)?path=(?:"([^"]+)"|\{([A-Z_]+)\})/g)]
    .map((match) => match[1] ?? match[2])
    .filter((path) => path !== undefined);
  const mapped = [...app.matchAll(/\{\[((?:\s*"[^"]+",?)+)\s*\]\.map\(\(path\)/g)].flatMap(
    (match) => [...match[1].matchAll(/"([^"]+)"/g)].map((entry) => entry[1]),
  );
  return [...single, ...mapped];
}

export function readInventory() {
  const overlay = "apps/web/src/pages/shell/shell-overlay-url.ts";
  return {
    web: [
      ...webRoutes(),
      ...listIn(overlay, /const SETTINGS_SECTIONS = \[([\s\S]*?)\]/, /"([\w-]+)"/g).map(
        (id) => `settings:${id}`,
      ),
      ...listIn(overlay, /export type ShellOverlay =([\s\S]*?);\n/, /kind: "(\w+)"/g)
        .filter((kind) => kind !== "settings")
        .map((kind) => `overlay:${kind}`),
      ...listIn(
        "apps/web/src/pages/shell/right-panel-state.ts",
        /export type Panel =([\s\S]*?);/,
        /"([\w-]+)"/g,
      ).map((id) => `panel:${id}`),
    ],
    api: ["apps/api/src/messaging/messaging-webhook.ts"],
    worker: ["apps/worker/src/index.ts"],
    slack: ["packages/adapters/src/providers/messaging/slack/slack-messaging.ts"],
  };
}

export function findDrift(inventory, map = areas) {
  const problems = [];
  const named = Object.fromEntries(Object.keys(inventory).map((surface) => [surface, new Set()]));
  const ids = new Set();
  for (const feature of map.flatMap((area) => area.features)) {
    if (ids.has(feature.id)) problems.push(`Two features are named ${feature.id}`);
    ids.add(feature.id);
    if (
      feature.verify &&
      !JSON.parse(read("package.json")).scripts[feature.verify.replace(/^pnpm /, "")]
    )
      problems.push(`Missing command: ${feature.verify}`);
    for (const [surface, places] of Object.entries(named)) {
      for (const place of feature[surface] ?? []) {
        places.add(place);
        const found =
          surface === "web"
            ? inventory.web.includes(place) ||
              (/\.tsx?$/.test(place) && existsSync(new URL(`apps/web/src/${place}`, repo)))
            : existsSync(new URL(place, repo));
        if (!found) problems.push(`${feature.id}: ${surface} has no ${place}`);
      }
    }
  }
  for (const [surface, places] of Object.entries(inventory)) {
    for (const place of places) {
      if (!named[surface].has(place)) problems.push(`Not in the feature map: ${surface} ${place}`);
    }
  }
  return problems;
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const { values } = parseArgs({
    options: { json: { type: "boolean" }, feature: { type: "string" } },
  });
  const drift = findDrift(readInventory());
  const features = areas
    .flatMap((a) => a.features)
    .filter((f) => !values.feature || values.feature === f.id);
  if (!features.length) throw new Error(`Unknown feature: ${values.feature}`);
  if (values.json) console.log(JSON.stringify({ features, drift }, null, 2));
  else
    for (const f of features) console.log([f.id, ...Object.values(f).slice(2).flat()].join("  "));
  if (drift.length) {
    console.error(drift.join("\n"));
    process.exitCode = 1;
  }
}
