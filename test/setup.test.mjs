import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { parse } from "yaml";
import { levels } from "../dist/setup.js";

const CLI = resolve("dist/cli.js");
// The factory runs on GitHub's Linux machines, and uses their tools.
const linux = { skip: process.platform !== "linux" && "needs Linux" };
let root, repo, bin;

const put = (path, text, mode) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text, { mode });
};
const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: repo, encoding: "utf8" });
const read = (...p) => readFileSync(join(root, ...p), "utf8");
const setup = () => spawnSync(process.execPath, [CLI, "setup"], { cwd: repo, encoding: "utf8", env: { ...process.env, PATH: bin + delimiter + process.env.PATH } });
const config = (extra = "") => put(join(repo, ".replaymill/trial.yml"), `image: test-image
setup: "echo installed > 'dep file'"
test: "test -f 'dep file' && test \\"$MODE\\" = \\"it's on\\" && node tests/run.mjs"
env: { MODE: "it's on" }
${extra}`);

before(() => {
  root = mkdtempSync(join(tmpdir(), "replaymill-setup-"));
  bin = join(root, "bin");
  // Stand-ins: "docker" runs the command in the mounted folder, "gh" and "claude" record what they were given.
  put(join(bin, "docker"), `#!/usr/bin/env bash
echo "$*" >> "${root}/docker.log"
settings=()
while [ $# -gt 3 ]; do
  case "$1" in --mount) dir=\${2#*source=}; dir=\${dir%%,*}; shift ;; -e) settings+=("$2"); shift ;; esac
  shift
done
cd "$dir" && exec env -i PATH="$PATH" "\${settings[@]}" "$@"
`, 0o755);
  put(join(bin, "gh"), `#!/usr/bin/env bash
echo "$*" >> "${root}/gh.log"
case "$*" in *--draft*) [ -z "$NO_DRAFTS" ] || exit 1 ;; esac
while [ $# -gt 0 ]; do [ "$1" != --body-file ] || cp "$2" "${root}/body.md"; shift; done
`, 0o755);
  put(join(bin, "claude"), `#!/usr/bin/env bash
[ "$1" != --version ] || { echo "2.1.284 (Claude Code)"; exit; }
prompt=$(cat); echo "$prompt" > "${root}/prompt"; echo "$*" > "${root}/args"
eval "$AGENT"
`, 0o755);
});
after(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  for (const d of ["repo", "origin.git", "temp"]) rmSync(join(root, d), { recursive: true, force: true });
  for (const f of ["gh.log", "docker.log", "body.md", "output"]) rmSync(join(root, f), { force: true });
  repo = join(root, "repo");
  mkdirSync(repo);
  mkdirSync(join(root, "temp"));
  git("init", "-q", "-b", "main");
  put(join(repo, "src/add.mjs"), "export const add = (a, b) => a - b;\n");
  put(join(repo, "tests/run.mjs"), "import { add } from '../src/add.mjs';\nif (add(2, 2) !== 4) process.exit(1);\n");
  config();
});

/** Runs one step of the factory as its GitHub job would. */
const step = (name, env = {}) => {
  put(join(root, "event.json"), JSON.stringify({
    issue: { number: 7, title: "Fix add $(touch pwned)", body: "It subtracts, @someone. `touch pwned`" }, repository: { default_branch: "main" },
  }));
  // Every job starts from a clean checkout and gets only the files that earlier jobs passed on.
  for (const d of ["work", "private", "run-tests"]) rmSync(join(root, "temp", d), { recursive: true, force: true });
  git("checkout", "-q", "-f", "main");
  const r = spawnSync("bash", [".github/factory/factory.sh", name], {
    cwd: repo, encoding: "utf8",
    env: {
      PATH: bin + delimiter + process.env.PATH, HOME: root, RUNNER_TEMP: join(root, "temp"), GITHUB_EVENT_PATH: join(root, "event.json"),
      GITHUB_OUTPUT: join(root, "output"), GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "99",
      FACTORY_MODEL: "m", FACTORY_BUDGET_USD: "1", ANTHROPIC_API_KEY: "sk-test", ...env,
    },
  });
  return { ...r, all: r.stdout + r.stderr };
};
const answer = (value) => `cat <<'J'\n${JSON.stringify({ is_error: false, total_cost_usd: 0.25, result: "ok", structured_output: value })}\nJ`;
const PLAN = answer({ ready: true, reason: "Clear.", questions: [], plan: "Change src/add.mjs. Ask @lead." });
const FIX = `echo 'export const add = (a, b) => a + b;' > src/add.mjs; echo new > src/extra.txt; ${answer()}`;
const REVIEW = answer({ withinRequest: true, wouldMerge: true, notes: "Checked the sign." });
const install = () => {
  const r = setup();
  assert.equal(r.status, 0, r.stderr);
  git("add", "."); git("commit", "-qm", "Start");
  execFileSync("git", ["init", "-q", "--bare", join(root, "origin.git")]);
  git("remote", "add", "origin", join(root, "origin.git"));
};
const ok = (r) => assert.equal(r.status, 0, r.all);

test("setup writes a valid workflow, pins Claude Code and never replaces a file", () => {
  const r = setup();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /No trial results yet/);
  const w = parse(readFileSync(join(repo, ".github/workflows/factory.yml"), "utf8"));
  assert.equal(w.env.CLAUDE_CODE_VERSION, "2.1.284");
  assert.equal(w.env.FACTORY_BUDGET_USD, "1");
  assert.match(readFileSync(join(repo, ".github/factory/README.md"), "utf8"), /stops at about \$1, so an issue costs about \$3 at most/);
  put(join(repo, ".github/factory/policy.md"), "mine");
  const again = setup();
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already exist/);
  assert.equal(readFileSync(join(repo, ".github/factory/policy.md"), "utf8"), "mine");
});

test("no job has both the Claude credential and write access", () => {
  setup();
  const { jobs, permissions } = parse(readFileSync(join(repo, ".github/workflows/factory.yml"), "utf8"));
  assert.deepEqual(permissions, {});
  for (const [name, job] of Object.entries(jobs)) {
    const writes = Object.values(job.permissions).includes("write");
    const secret = JSON.stringify(job).includes("secrets.");
    assert.ok(!(writes && secret), name);
    if (!writes) assert.equal(job.steps[0].with["persist-credentials"], false, name);
  }
  assert.ok(!JSON.stringify(jobs.check).includes("token"));
});

test("setup needs Docker and Claude Code", () => {
  config("isolation: local");
  assert.match(setup().stderr, /in Docker/);
  config("agent: { type: custom, command: x }");
  assert.match(setup().stderr, /only with Claude Code/);
  assert.ok(!existsSync(join(repo, ".github")));
});

test("trial results become limits", () => {
  const run = (task, type, status) => ({ task, type, status, extraFiles: [] });
  const text = levels({
    startedAt: "2026-12-31T00:00:00Z", agent: "a", skipped: 0,
    runs: [..."abcde"].flatMap((t) => [run(t, "bug fix", "passed"), run(t, "feature", "failed")]),
  });
  assert.match(text, /## Allowed\n\n- bug fix: 5 of 5/);
  assert.match(text, /## Not yet\n\n.*\n\n- feature: 0 of 5/);
  assert.match(levels(), /nothing is proven/);
});

test("an issue becomes a draft pull request", linux, () => {
  install();
  ok(step("plan", { AGENT: PLAN }));
  assert.equal(read("output"), "ready=true\n");
  assert.match(read("prompt"), /<policy>[\s\S]*Never[\s\S]*<request>\nFix add \$\(touch pwned\)/);
  assert.match(read("args"), /--tools Read,Glob,Grep /);
  ok(step("build", { AGENT: `ls -a > "${root}/seen"; env > "${root}/env"; ${FIX}` }));
  assert.doesNotMatch(read("seen"), /^\.git$/m);
  assert.match(read("args"), /--allowedTools Bash\(\S+\/run-tests\)/);
  const patch = read("temp/factory/build/change.patch");
  assert.match(patch, /src\/extra\.txt/);
  assert.doesNotMatch(patch, /dep file/);
  ok(step("check"));
  assert.match(read("docker.log").trim().split("\n").at(-1), /--network none/);
  ok(step("review", { AGENT: REVIEW }));
  assert.match(read("args"), /--tools {2}--json-schema/);
  ok(step("publish"));
  assert.match(git("--git-dir", join(root, "origin.git"), "show", "factory/issue-7-99-1:src/add.mjs"), /a \+ b/);
  assert.match(read("gh.log"), /^pr create .*--base main .*--draft\n$/);
  const body = read("body.md");
  assert.match(body, /Closes #7[\s\S]*would merge\. Checked the sign[\s\S]*\$0\.75/);
  assert.doesNotMatch(body, /@lead/);
  assert.ok(!existsSync(join(repo, "pwned")));
});

test("without draft pull requests, it opens a normal one", linux, () => {
  install();
  ok(step("plan", { AGENT: PLAN })); ok(step("build", { AGENT: FIX })); ok(step("review", { AGENT: REVIEW }));
  ok(step("publish", { NO_DRAFTS: "1" }));
  assert.doesNotMatch(read("gh.log").trim().split("\n").at(-1), /--draft/);
});

test("an unclear request gets questions, not a build", linux, () => {
  install();
  ok(step("plan", { AGENT: answer({ ready: false, reason: "Too vague.", questions: ["How often?"], plan: "" }) }));
  assert.equal(read("output"), "ready=false\n");
  ok(step("ask"));
  assert.match(read("body.md"), /Too vague\.\n\n- How often\?[\s\S]*\$0\.25/);
});

test("failing tests, forbidden files, empty work and agent errors all stop it", linux, () => {
  install();
  ok(step("plan", { AGENT: PLAN }));
  ok(step("build", { AGENT: `echo 'export const add = () => 5;' > src/add.mjs; ${answer()}` }));
  assert.match(step("check").all, /::error::The tests failed/);
  assert.match(step("build", { AGENT: `echo x > .github/factory/policy.md; ${answer()}` }).all, /::error::The change touches \.github/);
  assert.match(step("build", { AGENT: answer() }).all, /::error::The agent changed nothing/);
  const failed = step("build", { AGENT: `echo '{"is_error":true,"result":"::set-env::no"}'` });
  assert.equal(failed.status, 1);
  assert.match(failed.all, /did not finish/);
  assert.doesNotMatch(failed.all, /::set-env/);
  assert.match(step("plan", { AGENT: PLAN, ANTHROPIC_API_KEY: "" }).all, /Add the secret/);
  ok(step("failed", { RESULTS: JSON.stringify({ plan: { result: "success" }, check: { result: "failure" } }) }));
  assert.match(read("body.md"), /stopped at this step: \*\*check\*\*\. No pull request was opened/);
});
