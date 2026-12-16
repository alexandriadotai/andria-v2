import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// One atomic balance per experiment directory, including outstanding calls.
// A crash leaves the upper bound charged, even if the report was never written.
export function openSpendLedger(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dir, "spend.sqlite"), { timeout: 5000 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS balance (id INTEGER PRIMARY KEY, nanos INTEGER NOT NULL);
    INSERT OR IGNORE INTO balance VALUES (1, 0);
  `);
  const reserve = db.prepare(
    "UPDATE balance SET nanos = nanos + ? WHERE id = 1 AND nanos + ? <= ?",
  );
  const settle = db.prepare("UPDATE balance SET nanos = nanos + ? WHERE id = 1");
  const nanos = (usd: number) => {
    const amount = Math.ceil(usd * 1e9);
    if (!Number.isSafeInteger(amount) || amount < 0) throw new Error("Invalid eval spend");
    return amount;
  };
  return {
    reserve(estimate: number, cap: number) {
      const bound = nanos(estimate);
      if (!reserve.run(bound, bound, nanos(cap)).changes)
        throw new Error(`Cumulative eval spend cap of $${cap} would be exceeded in ${dir}`);
    },
    settle(estimate: number, actual: number) {
      settle.run(nanos(actual) - nanos(estimate));
    },
    [Symbol.dispose]() {
      db.close();
    },
  };
}
