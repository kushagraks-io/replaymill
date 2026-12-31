import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Config } from "./config.js";
import { sh } from "./sandbox.js";
import { suggest, type TrialResults } from "./report.js";

const TEMPLATES = new URL("../templates/", import.meta.url);

/** Where each template goes in the repository. */
const FILES: Record<string, string> = {
  "factory.yml": ".github/workflows/factory.yml",
  "factory.sh": ".github/factory/factory.sh",
  "sandbox.sh": ".github/factory/sandbox.sh",
  "plan.md": ".github/factory/plan.md",
  "build.md": ".github/factory/build.md",
  "review.md": ".github/factory/review.md",
  "policy.md": ".github/factory/policy.md",
  "README.md": ".github/factory/README.md",
};

/** Turns trial results into the types of work that the planner accepts. */
export function levels(trial?: TrialResults): string {
  if (!trial?.runs.length) return "## Allowed\n\n- Small, well described changes. No trial has been run yet, so nothing is proven.";
  const allowed: string[] = [];
  const refused: string[] = [];
  for (const type of [...new Set(trial.runs.map((r) => r.type))].sort()) {
    const runs = trial.runs.filter((r) => r.type === type);
    const judged = runs.filter((r) => r.status !== "error");
    const passed = judged.filter((r) => r.status === "passed").length;
    const level = suggest(runs);
    const line = `- ${type.replace(/\s+/g, " ")}: ${passed} of ${judged.length} trial runs passed. ${level}.`;
    (level.startsWith("Not ready") || !passed ? refused : allowed).push(line);
  }
  const date = trial.startedAt.slice(0, 10);
  return [
    allowed.length ? `## Allowed\n\n${allowed.join("\n")}` : "",
    refused.length ? `## Not yet\n\nRefuse these until a trial goes better:\n\n${refused.join("\n")}` : "",
    `From the trial on ${date} (${trial.agent}).`,
  ].filter(Boolean).join("\n\n");
}

/** Writes the factory into the repository and returns the paths. Never replaces a file. */
export async function writeFactory(repo: string, config: Config, claudeVersion: string, trial?: TrialResults): Promise<string[]> {
  if (config.agent.type !== "claude") throw new Error("The factory works only with Claude Code for now.");
  if (config.isolation !== "docker") {
    throw new Error("The factory runs your tests in Docker. Set isolation to docker and choose an image in .replaymill/trial.yml first.");
  }
  const taken = Object.values(FILES).filter((p) => existsSync(join(repo, p)));
  if (taken.length) throw new Error(`Nothing was written, because these files already exist: ${taken.join(", ")}`);

  const values: Record<string, string> = {
    model: JSON.stringify(config.agent.model ?? "claude-sonnet-5-6"),
    budget: String(config.budgetPerRunUsd),
    total: String(Math.round(config.budgetPerRunUsd * 300) / 100),
    claudeVersion,
    agentMinutes: String(config.agentTimeoutMinutes),
    // Setup, the agent, and the time that GitHub needs to prepare the job.
    buildMinutes: String(config.agentTimeoutMinutes + config.testTimeoutMinutes + 10),
    checkMinutes: String(config.testTimeoutMinutes * 2 + 10),
    testMinutes: String(config.testTimeoutMinutes),
    image: sh(config.image),
    imageName: config.image,
    setup: sh(config.setup),
    test: sh(config.test),
    env: Object.entries(config.env).map(([k, v]) => `-e ${sh(`${k}=${v}`)}`).join(" "),
    levels: levels(trial),
  };
  for (const [name, path] of Object.entries(FILES)) {
    const template = await readFile(new URL(name, TEMPLATES), "utf8");
    // GitHub's own ${{ ... }} expressions have spaces inside the braces, so they never match.
    const text = template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
      if (!(key in values)) throw new Error(`Unknown value ${key} in ${name}`);
      return values[key]!;
    });
    const target = join(repo, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text);
    if (name.endsWith(".sh")) await chmod(target, 0o755);
  }
  return Object.values(FILES);
}
