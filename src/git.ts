import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { exec } from "./exec.js";

// Stop repository settings from starting programs, and keep file names readable.
const SAFE = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.quotePath=false"];

export async function git(args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {}) {
  const r = await exec("git", [...SAFE, ...args], opts);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim() || `exit code ${r.code}`}`);
  return r.stdout;
}

/**
 * A private git database for one run, kept outside the working copy.
 * The agent cannot see later history through it, and the project's code
 * cannot change its settings.
 */
export class Snapshots {
  private constructor(private env: NodeJS.ProcessEnv, private gitDir: string) {}

  static async create(repo: string, dir: string): Promise<Snapshots> {
    const objects = (await git(["rev-parse", "--path-format=absolute", "--git-path", "objects"], { cwd: repo })).trim();
    const gitDir = join(dir, "snapshots.git");
    await git(["init", "-q", "--bare", gitDir]);
    return new Snapshots({ ...process.env, GIT_DIR: gitDir, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects }, gitDir);
  }

  private run(args: string[], workTree?: string, input?: string) {
    const env = workTree ? { ...this.env, GIT_WORK_TREE: workTree } : this.env;
    return git(args, { env, cwd: workTree ?? this.gitDir, input });
  }

  /** Writes the files of `tree` into a new directory. */
  async checkout(tree: string, dir: string) {
    await mkdir(dir, { recursive: true });
    await this.run(["read-tree", tree], dir);
    await this.run(["checkout-index", "-a", "-f"], dir);
  }

  /** Leaves out files that setup created, such as installed dependencies. */
  async ignoreUntracked(dir: string) {
    const extra = await this.run(["ls-files", "--others", "--directory", "--no-empty-directory", "-z"], dir);
    const lines = extra.split("\0").filter(Boolean).map((p) => "/" + p.replace(/[\\*?[\]!# ]/g, "\\$&"));
    await mkdir(join(this.gitDir, "info"), { recursive: true });
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(this.gitDir, "info", "exclude"), lines.join("\n") + "\n");
  }

  /** Records the current files as a tree and returns its id. */
  async capture(dir: string): Promise<string> {
    await this.run(["add", "-A", "."], dir);
    return (await this.run(["write-tree"], dir)).trim();
  }

  async files(tree: string): Promise<Map<string, string>> {
    const out = await this.run(["ls-tree", "-r", "-z", "--full-tree", tree]);
    const map = new Map<string, string>();
    for (const line of out.split("\0").filter(Boolean)) {
      const tab = line.indexOf("\t");
      const [mode, , sha] = line.slice(0, tab).split(" ");
      map.set(line.slice(tab + 1), `${mode} ${sha}`);
    }
    return map;
  }

  /** `base` with every file matching `pick` replaced by the version in `from`. */
  async overlay(base: string, from: string, pick: (path: string) => boolean): Promise<string> {
    const files = new Map([...(await this.files(base))].filter(([p]) => !pick(p)));
    for (const [p, entry] of await this.files(from)) {
      if (!pick(p)) continue;
      // An agent may have put a file where the original tests need a folder, or the reverse.
      for (const other of files.keys()) {
        if (other.startsWith(p + "/") || p.startsWith(other + "/")) files.delete(other);
      }
      files.set(p, entry);
    }
    await this.run(["read-tree", "--empty"]);
    const info = [...files].map(([p, entry]) => `${entry}\t${p}\0`).join("");
    await this.run(["update-index", "-z", "--index-info"], undefined, info);
    return (await this.run(["write-tree"])).trim();
  }

  diff(a: string, b: string) {
    return this.run(["diff", "--no-ext-diff", "--no-textconv", a, b]);
  }

  numstat(a: string, b: string) {
    return this.run(["diff", "--no-ext-diff", "--no-renames", "--numstat", "-z", a, b]).then(parseNumstat);
  }
}

export interface FileChange {
  path: string;
  lines: number;
}

export function parseNumstat(out: string): FileChange[] {
  return out.split("\0").filter(Boolean).map((l) => {
    const [added, removed, ...path] = l.split("\t");
    return { path: path.join("\t"), lines: (Number(added) || 0) + (Number(removed) || 0) };
  });
}
