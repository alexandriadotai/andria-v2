import assert from "node:assert/strict";
import { test } from "node:test";
import { findDrift, readInventory } from "../feature-map/parity.mjs";

test("the feature map's own entries are well formed", () => {
  const problems = findDrift(readInventory());
  assert.deepEqual(
    problems,
    [],
    `Fix scripts/feature-map/feature-map.mjs:\n${problems.join("\n")}`,
  );
});

test("a client place the map does not name is reported", () => {
  const inventory = readInventory();
  inventory.web.push("brand-new-screen");
  assert.ok(findDrift(inventory).includes("Not in the feature map: web brand-new-screen"));
});

test("standalone page routes declared in a mapped array show up in the inventory", () => {
  const routes = readInventory().web;
  for (const route of [
    "/page/:pageId",
    "/page/:pageId/email",
    "/page/:pageId/print",
    "/page/:pageId/print/email",
  ]) {
    assert.ok(routes.includes(route), `Missing ${route}`);
  }
});

test("removing the home route is drift even when the source directory exists", () => {
  const inventory = readInventory();
  inventory.web = inventory.web.filter((place) => place !== "/");
  assert.ok(findDrift(inventory).some((problem) => problem.endsWith("web has no /")));
});
