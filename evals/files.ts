import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Requests } from "./report";
import type { Row } from "./score";

/** Everything that can change a result. */
const MEASURED = ["src", "content", "evals", "scripts/eval.mjs", "supabase/migrations", "package-lock.json"];

export type Version = { revision: string; dirty: boolean; fingerprint: string };

export function readVersion(root: string): Version {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 50_000_000 });
  const files = git("ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...MEASURED).split("\0").filter(Boolean).sort();
  const hash = createHash("sha256");
  for (const file of files) {
    const full = path.join(root, file);
    if (existsSync(full)) hash.update(`${file}\0`).update(readFileSync(full)).update("\0");
  }
  return {
    revision: git("rev-parse", "HEAD").trim(), dirty: git("status", "--porcelain", "--", ...MEASURED).trim() !== "",
    fingerprint: hash.digest("hex"),
  };
}

export type Saved = { startedAt: string; requests: Requests; rows: Row[] };

/** What a live run has done so far. Another model, revision or set has another file, so results never mix. */
export function progress(folder: string, model: string, { revision, fingerprint }: Version) {
  const name = `progress-${model.replace(/[^\w.-]/g, "_")}-${revision.slice(0, 12)}-${fingerprint.slice(0, 12)}.json`;
  const file = path.join(folder, name);
  return {
    file,
    read: (): Saved | null => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Saved) : null),
    write(saved: Saved) {
      mkdirSync(folder, { recursive: true });
      // In two steps, so that a process that ends halfway leaves the old file.
      writeFileSync(`${file}.new`, JSON.stringify(saved, null, 1));
      renameSync(`${file}.new`, file);
    },
    others: (): string[] => (existsSync(folder) ? readdirSync(folder).filter((one) => /^progress-.*\.json$/.test(one) && one !== name) : []),
  };
}

/** A path without an ending that no earlier result has: 2026-12-30, then 2026-12-30-2. */
export function freePath(folder: string, name: string): string {
  for (let n = 1; ; n++) {
    const free = path.join(folder, n === 1 ? name : `${name}-${n}`);
    if (!existsSync(`${free}.md`) && !existsSync(`${free}.json`)) return free;
  }
}
