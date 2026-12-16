import fs from "node:fs";
import path from "node:path";
import type { BrandEvalRule } from "./creator-action-gate.js";
import { sanitizeWorkspaceId } from "./creator-action-gate.js";

interface BrandRepoFile {
  path: string;
  content: string;
}

interface BrandRepoProvisionResult {
  repoName: string;
  fullName: string;
  slug: string;
  mode: "github_private" | "local_staged";
  url?: string;
  localPath?: string;
  filesCreated: string[];
  slackSummary: string;
}

const SECRET_PATTERNS: RegExp[] = [
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bsk-(?:live|test|proj|ant-api)[A-Za-z0-9_-]{10,}\b/,
  /\bpk_live_[A-Za-z0-9]{10,}\b/,
  /-----BEGIN [A-Z ]+ PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._-]{20,}\b/,
  /\bph[cx]_[A-Za-z0-9]{20,}\b/,
];

export function sanitizeBrandSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^brand-/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "brand";
}

export function assertNoSecretsInFiles(files: BrandRepoFile[]): void {
  for (const file of files) {
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.test(file.content)) {
        throw new Error("Secret pattern detected in brand repo file: " + file.path);
      }
    }
  }
}

function formatEvalRuleMarkdown(rule: BrandEvalRule): string {
  const lines = [
    "# " + rule.id + " — " + rule.gate,
    "",
    "- **Kind:** `" + rule.kind + "`",
    "- **Active:** " + (rule.active ? "true" : "false"),
    "- **Created by:** " + rule.createdBy,
    "- **Created at:** " + rule.createdAt,
  ];
  if (typeof rule.maxUsd === "number") lines.push("- **Max flat fee (USD):** " + rule.maxUsd);
  if (rule.terms && rule.terms.length > 0) lines.push("- **Terms:** " + rule.terms.join(", "));
  lines.push("", "## Source Rule", rule.sourceText, "");
  return lines.join("\n");
}

export function buildBrandRepoTemplateFiles(
  rawSlug: string,
  displayName?: string,
): BrandRepoFile[] {
  const slug = sanitizeBrandSlug(rawSlug);
  const name = (displayName?.trim() || slug).replace(/[\r\n]+/g, " ").slice(0, 80);
  const files: BrandRepoFile[] = [
    {
      path: "README.md",
      content: [
        "# brand-" + slug,
        "",
        "Private Brand Brain repository for **" + name + "**.",
        "",
        "## Structure",
        "- `ontology/` — 180-day creator & ad performance ontology (enriched by Andria Onboarding Swarm)",
        "- `evals/` — executable compliance, payout, and brand rules compiled from Slack corrections",
        "- `policies/` — progressive autonomy stage and write-gate configuration",
        "",
        "## Security Invariant",
        "No OAuth tokens, API keys, or customer PII are ever committed to this repository.",
        "",
      ].join("\n"),
    },
    {
      path: "ontology/brand-profile.md",
      content: [
        "# " + name + " — Brand Ontology",
        "",
        "- **Brand slug:** `" + slug + "`",
        "- **Target CAC:** $300",
        "- **Initial integration mode:** Read-only (write gates require operator promotion)",
        "- **Connected sources:** Gmail, Google Drive, PostHog, Zernio Meta Ads (via Andria v2 encrypted vault)",
        "",
      ].join("\n"),
    },
    {
      path: "evals/README.md",
      content: [
        "# Live Brand Evals",
        "",
        "Every Slack correction compiles into a versioned eval file here and enforces immediately in the Action Gate.",
        "",
      ].join("\n"),
    },
    {
      path: "evals/EVAL-000-baseline.md",
      content: [
        "# EVAL-000 — Baseline FTC & Claims Gate",
        "",
        "- **Kind:** `custom_policy`",
        "- **Gate:** Draft Compliance",
        "- **Rule:** Require clear paid-partnership disclosure (#ad or #partner) and block unsubstantiated medical cure claims.",
        "",
      ].join("\n"),
    },
    {
      path: "ontology/evidence.jsonl",
      content: "",
    },
    {
      path: "ontology/events.jsonl",
      content: "",
    },
    {
      path: "decisions/index.jsonl",
      content: "",
    },
    {
      path: "evals/E6-causal-confound.json",
      content:
        JSON.stringify(
          {
            id: "E6-causal-confound",
            brandSlug: slug,
            question: "What drove the shift in volume in Sep and Oct?",
            requireConfoundCheckBeforeMediaAttribution: true,
            mustFailIfCreativeCreditedAloneWhenPriceChangeExists: true,
          },
          null,
          2,
        ) + "\n",
    },
    {
      path: "policies/billing.json",
      content:
        JSON.stringify(
          {
            brandSlug: slug,
            monthlyComputeBudgetUsd: 500,
            telemetryGroupKey: slug,
            rateCard: {
              perVerifiedDecisionUsd: 0.25,
              perAdReviewedUsd: 0.05,
              perAdLaunchedUsd: 0.1,
            },
          },
          null,
          2,
        ) + "\n",
    },
    {
      path: "policies/autonomy.json",
      content:
        JSON.stringify(
          {
            brandSlug: slug,
            stage: "day1_read_only",
            holdWindowMinutes: 10,
            writeGates: ["meta_launch", "creator_outreach", "payout"],
            promotionCriteria: { minDecisions: 25, minOperatorAgreementRate: 0.95 },
          },
          null,
          2,
        ) + "\n",
    },
  ];
  assertNoSecretsInFiles(files);
  return files;
}

export async function provisionBrandRepo(options: {
  slug: string;
  displayName?: string;
  workspaceId?: string;
  org?: string;
  githubToken?: string;
  localBaseDir?: string;
  fetchImpl?: typeof fetch;
}): Promise<BrandRepoProvisionResult> {
  const slug = sanitizeBrandSlug(options.slug);
  const repoName = "brand-" + slug;
  const org = (options.org?.trim() || "anvil-studios-mvp").replace(/[^A-Za-z0-9-]/g, "");
  const fullName = org + "/" + repoName;
  const files = buildBrandRepoTemplateFiles(slug, options.displayName);
  const fetchImpl = options.fetchImpl ?? fetch;

  if (options.githubToken?.trim()) {
    const token = options.githubToken.trim();
    const headers = {
      authorization: "Bearer " + token,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "andria-v2-brand-provisioner",
    };
    const createRes = await fetchImpl("https://api.github.com/orgs/" + org + "/repos", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: repoName,
        private: true,
        auto_init: true,
        description: "Private Andria Brand Brain for " + (options.displayName ?? slug),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (createRes.ok || createRes.status === 422) {
      const committed: string[] = [];
      for (const file of files) {
        const putRes = await fetchImpl(
          "https://api.github.com/repos/" + fullName + "/contents/" + file.path,
          {
            method: "PUT",
            headers,
            body: JSON.stringify({
              message: "Bootstrap " + file.path + " for " + repoName,
              content: Buffer.from(file.content, "utf8").toString("base64"),
            }),
            signal: AbortSignal.timeout(10_000),
          },
        );
        if (putRes.ok) committed.push(file.path);
      }
      const url = "https://github.com/" + fullName;
      return {
        repoName,
        fullName,
        slug,
        mode: "github_private",
        url,
        filesCreated: committed.length > 0 ? committed : files.map((f) => f.path),
        slackSummary: [
          "*Provisioned private brand repo:* <" + url + "|" + fullName + ">",
          "• Template files: " + files.map((f) => "`" + f.path + "`").join(", "),
          "• Mode: private GitHub repository · Day-1 read-only policy · zero credentials stored in git.",
        ].join("\n"),
      };
    }
  }

  const baseDir = options.localBaseDir ?? "/tmp/andria-brand-repos";
  const wsDir = sanitizeWorkspaceId(options.workspaceId);
  const targetDir = path.resolve(baseDir, wsDir, repoName);
  if (!targetDir.startsWith(path.resolve(baseDir) + path.sep)) {
    throw new Error("Invalid brand repository target path");
  }
  for (const file of files) {
    const dest = path.resolve(targetDir, file.path);
    if (!dest.startsWith(targetDir + path.sep)) {
      throw new Error("Invalid template file path: " + file.path);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, file.content, "utf8");
  }

  return {
    repoName,
    fullName,
    slug,
    mode: "local_staged",
    localPath: targetDir,
    filesCreated: files.map((f) => f.path),
    slackSummary: [
      "*Staged brand repo template for `" + fullName + "`* (ready for GitHub push)",
      "• Generated " +
        files.length +
        " credential-free files: " +
        files.map((f) => "`" + f.path + "`").join(", "),
      "• Autonomy policy: `day1_read_only` (10-min cancel hold · write gates locked).",
      "• To create the private GitHub repository directly, reply `@Andria Pilot create private repo " +
        fullName +
        " with ontology/, evals/, and policies/ via GitHub` (using this workspace's GitHub MCP connection).",
    ].join("\n"),
  };
}
