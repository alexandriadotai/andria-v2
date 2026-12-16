import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BUILTIN_AGENT_SKILLS, RAKAZO_DOCS_URLS } from "./builtin-skills.prompt.js";

const repoFile = (path: string) => new URL(`../../../../${path}`, import.meta.url);
const CHANGELOG_URL = "https://rakazo.com/changelog.md";

describe("Rakazo skill", () => {
  it("links only to docs pages with local sources", () => {
    const skill = BUILTIN_AGENT_SKILLS.find((s) => s.name === "Rakazo")!;
    const urls = [...skill.content.matchAll(/https?:\/\/\S+/g)].map((match) => match[0]);
    expect(urls).toEqual(RAKAZO_DOCS_URLS);
    for (const url of urls.filter((url) => url !== CHANGELOG_URL)) {
      const slug =
        url === "https://rakazo.com/docs.md"
          ? "getting-started"
          : /^https:\/\/rakazo\.com\/docs\/([\w-]+)\.md$/.exec(url)?.[1];
      expect(slug, url).toBeDefined();
      expect(existsSync(repoFile(`docs/${slug}.md`)), url).toBe(true);
    }
  });

  it("links the repository changelog", () => {
    expect(RAKAZO_DOCS_URLS).toContain(CHANGELOG_URL);
    expect(existsSync(repoFile("CHANGELOG.md"))).toBe(true);
  });
});
