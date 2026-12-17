import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ALEXANDRIA_DOCS_URLS, BUILTIN_AGENT_SKILLS } from "./builtin-skills.prompt.js";

const repoFile = (path: string) => new URL(`../../../../${path}`, import.meta.url);
const RAW_ROOT = "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/";
const CHANGELOG_URL = `${RAW_ROOT}CHANGELOG.md`;

describe("Alexandria skill", () => {
  it("links only to docs pages with local sources", () => {
    const skill = BUILTIN_AGENT_SKILLS.find((s) => s.name === "Alexandria")!;
    const urls = [...skill.content.matchAll(/https?:\/\/\S+/g)].map((match) => match[0]);
    expect(urls).toEqual(ALEXANDRIA_DOCS_URLS);
    for (const url of urls.filter((url) => url !== CHANGELOG_URL)) {
      expect(url.startsWith(RAW_ROOT)).toBe(true);
      const path = url.slice(RAW_ROOT.length);
      expect(path).toMatch(/^docs\/[\w-]+\.md$/);
      expect(existsSync(repoFile(path)), url).toBe(true);
    }
  });

  it("links the repository changelog", () => {
    expect(ALEXANDRIA_DOCS_URLS).toContain(CHANGELOG_URL);
    expect(existsSync(repoFile("CHANGELOG.md"))).toBe(true);
  });
});
