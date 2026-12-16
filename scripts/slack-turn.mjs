import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    brand: { type: "string" },
    question: { type: "string" },
    "replay-fixture": { type: "string" },
  },
});
const root = resolve("test-report/slack-turn");
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(`${root}/run-`);
const child = spawnSync(
  process.execPath,
  [
    "node_modules/vitest/vitest.mjs",
    "run",
    "packages/adapters/src/providers/messaging/slack/slack-messaging.test.ts",
    "-t",
    "offline warehouse turn",
  ],
  {
    stdio: "inherit",
    env: {
      ...process.env,
      SLACK_REPLAY_DIR: dir,
      SLACK_REPLAY_INPUT: JSON.stringify({
        ...values,
        "replay-fixture": values["replay-fixture"] && realpathSync(values["replay-fixture"]),
      }),
      ANDRIA_GATE_STATE_PATH: resolve(dir, "gate.json"),
      ANDRIA_BRAND_BRAIN_DIR: resolve(dir, "brain"),
      ANDRIA_POSTHOG_API_KEY: "",
    },
  },
);
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
if (!process.exitCode) {
  for (const name of ["fixture.json", "trace.json", "blocks.json", "chart.png"])
    if (!existsSync(resolve(dir, name))) throw new Error(`Replay did not produce ${name}`);
  console.log(`Evidence: ${dir}`);
}
