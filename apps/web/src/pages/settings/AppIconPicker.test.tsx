// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AlexandriaDesktop } from "../../lib/platform/desktop";
import { createQueryRoot } from "../../lib/query/query-root.test-support";

const toastError = vi.hoisted(() => vi.fn());
vi.mock("@alexandria/ui-web", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@alexandria/ui-web")>()),
  toast: { error: toastError },
}));
vi.mock("@alexandria/i18n/app-icon", () => ({ appIconLabel: (icon: string) => icon }));
vi.mock("../../lib/query/rpc", () => ({
  rpc: {},
  rpcForSpace: () => ({}),
  createSpaceRpc: () => ({}),
  selectedSpaceId: () => null,
}));

import { AppIconPicker } from "./AppIconPicker";

let root: ReturnType<typeof createQueryRoot>;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createQueryRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete window.alexandriaDesktop;
  vi.unstubAllGlobals();
});

function pressed() {
  return container.querySelector("[aria-pressed=true]")?.getAttribute("aria-label");
}

it("goes back to the current icon when the desktop app refuses the change", async () => {
  const set = vi.fn(async () => false);
  window.alexandriaDesktop = {
    appIcon: { get: async () => "default", set },
  } as unknown as AlexandriaDesktop;
  await act(async () => root.render(<AppIconPicker />));
  await vi.waitFor(() => expect(pressed()).toBe("default"));

  await act(async () => container.querySelector<HTMLButtonElement>("[aria-label=cap]")?.click());

  expect(set).toHaveBeenCalledWith("cap");
  await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith("Couldn't change the app icon"));
  expect(pressed()).toBe("default");
});
