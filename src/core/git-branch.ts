// cspell:words gitdir reftable commondir
/**
 * The branch a `git push` that names no destination pushes, read from the repository's `HEAD`
 * without running git and without the network (the hook spawns nothing and opens no socket).
 *
 * `core/implicit-push.ts` finds such pushes in the command, each way the command may run, and the
 * folder steps git would take (`cd`, `git -C`, `--git-dir`, `GIT_DIR=`); this module follows them
 * from the payload's `cwd` to the git dir (a linked worktree's or a submodule's `.git` file
 * included), checks the facts that rule a way out (a folder a `cd` names exists, a name a
 * checkout names is a local branch), and reads `HEAD`.
 *
 * It can only add a hold: on any doubt it reports `unreadable`, or keeps the way, and the push is
 * decided by the rules alone, as before.
 */
import { isAbsolute, join, resolve } from "node:path";
import {
  type GitDirHint,
  type ImplicitPush,
  type ImplicitPushUnless,
  implicitPushTargets,
  isProtectedBranch,
} from "./implicit-push.js";

/** The file reads this module needs; the real `GuardIO` has both. */
export interface GitBranchIO {
  /** A small regular file's text; `undefined` for anything else. Never blocks. */
  readSmallFile(path: string, maxBytes: number): string | undefined;
  /** What is at a path, following links: `missing` only when nothing is. */
  pathKind(path: string): "dir" | "file" | "missing" | "other";
}

/** Why the branch could not be read. */
export type GitBranchUnreadable =
  | "no_cwd"
  | "not_literal"
  | "no_repo"
  | "bad_gitdir"
  | "reftable"
  | "bad_head"
  | "io";
type Why = GitBranchUnreadable;

/** What reading the branch found. */
export type BranchRead =
  | { readonly state: "branch"; readonly name: string }
  | { readonly state: "detached" }
  | { readonly state: "unreadable"; readonly why: GitBranchUnreadable };

/** How far up from the folder the reader looks for `.git`. */
const MAX_DEPTH = 64;

/** The largest `HEAD` read; a real one is one short line. */
const MAX_HEAD_BYTES = 1024;

/** The largest `.git` or `commondir` file read; a real one is one line naming a path. */
const MAX_GIT_FILE_BYTES = 4096;

/** The largest `packed-refs` read; past this, whether a name is a branch is left open. */
const MAX_PACKED_REFS_BYTES = 256 * 1024;

/** The longest branch name taken; git's own limit is the file system's, far above any real one. */
const MAX_BRANCH_CHARS = 255;

const unreadable = (why: Why): BranchRead => ({ state: "unreadable", why });

/** The path a `.git` file names on its `gitdir:` line; `undefined` when it has none. */
function gitdirOf(file: string): string | undefined {
  for (const line of file.split("\n")) {
    if (!line.startsWith("gitdir:")) continue;
    const target = line.slice("gitdir:".length).trim();
    return target === "" ? undefined : target;
  }
  return undefined;
}

/**
 * The git dir for `dir`, walking up to the first `.git` the way git searches. It walks up only
 * past a folder it can tell has no `.git`; on any doubt it stops, so it never reads a parent
 * repository's branch for a call that runs in another one.
 */
function findGitDir(
  dir: string,
  io: GitBranchIO,
): { readonly gitDir: string } | { readonly why: Why } {
  // A folder that doesn't exist yet (`git clone x new && cd new`) is in no repository it can see.
  if (io.pathKind(dir) !== "dir") return { why: "no_repo" };
  let at = dir;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const dotGit = join(at, ".git");
    const kind = io.pathKind(dotGit);
    if (kind === "dir") return { gitDir: dotGit };
    if (kind === "file") {
      // A linked worktree or a submodule: `.git` is a file naming the git dir.
      const file = io.readSmallFile(dotGit, MAX_GIT_FILE_BYTES);
      if (file === undefined) return { why: "io" };
      const target = gitdirOf(file);
      if (target === undefined) return { why: "bad_gitdir" };
      const gitDir = isAbsolute(target) ? target : resolve(at, target);
      return io.pathKind(gitDir) === "dir" ? { gitDir } : { why: "bad_gitdir" };
    }
    if (kind !== "missing") return { why: "io" };
    const parent = resolve(at, "..");
    if (parent === at) return { why: "no_repo" };
    at = parent;
  }
  return { why: "no_repo" };
}

/** The branch `HEAD` in `gitDir` names. */
function readHead(gitDir: string, io: GitBranchIO): BranchRead {
  const text = io.readSmallFile(join(gitDir, "HEAD"), MAX_HEAD_BYTES);
  if (text === undefined) return unreadable("io");
  const head = text.trim();
  // git 2.45+ with reftable writes this stub; the real HEAD is in the reftable files.
  if (head === "ref: refs/heads/.invalid") return unreadable("reftable");
  const ref = /^ref:[ \t]*refs\/heads\/(\S+)$/.exec(head);
  if (ref) {
    const name = ref[1] ?? "";
    return name.length > 0 && name.length <= MAX_BRANCH_CHARS
      ? { state: "branch", name }
      : unreadable("bad_head");
  }
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) return { state: "detached" };
  return unreadable("bad_head");
}

/** The folder git runs in after the folder steps `hints` from `cwd`; undefined when unknown. */
function folderOf(cwd: string | undefined, hints: readonly GitDirHint[]): string | undefined {
  // With no usable cwd, an absolute `cd` / `-C` can still say where.
  let dir: string | undefined = cwd !== undefined && isAbsolute(cwd) ? cwd : undefined;
  for (const hint of hints) {
    if (hint.kind === "git_dir") continue;
    if (isAbsolute(hint.path)) dir = hint.path;
    else if (dir !== undefined) dir = resolve(dir, hint.path);
    else return undefined;
  }
  return dir;
}

/** The git dir a push runs against, from `cwd` and the folder steps `hints`. */
function locate(
  cwd: string | undefined,
  hints: readonly GitDirHint[],
  io: GitBranchIO,
): { readonly gitDir: string } | { readonly why: Why } {
  const dir = folderOf(cwd, hints);
  let gitDirHint: string | undefined;
  for (const hint of hints) if (hint.kind === "git_dir") gitDirHint = hint.path;
  // `--git-dir` / `GIT_DIR`: git resolves a relative one after every `-C`, from the folder it
  // ends up in.
  if (gitDirHint !== undefined) {
    let gitDir: string;
    if (isAbsolute(gitDirHint)) gitDir = gitDirHint;
    else if (dir !== undefined) gitDir = resolve(dir, gitDirHint);
    else return { why: "no_cwd" };
    return io.pathKind(gitDir) === "dir" ? { gitDir } : { why: "bad_gitdir" };
  }
  if (dir === undefined) return { why: "no_cwd" };
  return findGitDir(dir, io);
}

/**
 * The current branch for a push that runs from `cwd` after the folder steps `hints`, or what made
 * it unreadable. Never throws.
 */
export function currentBranch(
  cwd: string | undefined,
  hints: readonly GitDirHint[],
  io: GitBranchIO,
): BranchRead {
  try {
    const found = locate(cwd, hints, io);
    return "gitDir" in found ? readHead(found.gitDir, io) : unreadable(found.why);
  } catch {
    return unreadable("io");
  }
}

/** The git dir that holds the refs: a linked worktree's `commondir`, or the git dir itself. */
function commonDirOf(gitDir: string, io: GitBranchIO): string | undefined {
  const path = join(gitDir, "commondir");
  const kind = io.pathKind(path);
  if (kind === "missing") return gitDir;
  if (kind !== "file") return undefined;
  const target = io.readSmallFile(path, MAX_GIT_FILE_BYTES)?.split("\n")[0]?.trim();
  if (!target) return undefined;
  return isAbsolute(target) ? target : resolve(gitDir, target);
}

/** A branch name a ref file can hold: no `..`, no leading `-` or `/`, plain characters. */
const BRANCH_NAME = /^(?!.*\.\.)(?![-/])[\w./-]{1,255}$/;

/** Whether `name` is a local branch of the repository: a loose ref or a `packed-refs` line. */
function isLocalBranch(gitDir: string, name: string, io: GitBranchIO): boolean {
  if (!BRANCH_NAME.test(name) || name.endsWith("/") || name.endsWith(".lock")) return false;
  const common = commonDirOf(gitDir, io);
  if (common === undefined) return false;
  if (io.pathKind(join(common, "refs", "heads", name)) === "file") return true;
  const packed = io.readSmallFile(join(common, "packed-refs"), MAX_PACKED_REFS_BYTES);
  if (packed === undefined) return false;
  const ref = `refs/heads/${name}`;
  return packed.split("\n").some((line) => line.trimEnd().split(" ")[1] === ref);
}

/** Whether a fact rules a reading out. False whenever it can't be told. */
function ruledOut(unless: ImplicitPushUnless, cwd: string | undefined, io: GitBranchIO): boolean {
  const dir = folderOf(cwd, unless.at);
  if (dir === undefined) return false;
  // The reading where `cd <path>` failed: a folder there means the cd succeeded.
  if (unless.kind === "dir_exists") return io.pathKind(resolve(dir, unless.path)) === "dir";
  // The reading where `git checkout <name>` restored a file: git moves to a local branch of
  // that name instead, when no file of that name is there.
  if (io.pathKind(resolve(dir, unless.name)) !== "missing") return false;
  const found = locate(cwd, unless.at, io);
  return "gitDir" in found && isLocalBranch(found.gitDir, unless.name, io);
}

/**
 * What one reading of a push pushes: the branch a checkout moved to, or the one `HEAD` names;
 * `undefined` when a fact rules the reading out. Never throws.
 */
function readPush(
  push: ImplicitPush,
  cwd: string | undefined,
  io: GitBranchIO,
): BranchRead | undefined {
  try {
    if (!push.readable) return unreadable("not_literal");
    for (const unless of push.unless ?? []) if (ruledOut(unless, cwd, io)) return undefined;
    if (push.expectBranch === null) return currentBranch(cwd, push.hints, io);
    if (push.expectAt === undefined) return { state: "branch", name: push.expectBranch };
    // The checkout ran with other folder steps: it moved this push's branch only when both lead
    // to the same git dir.
    const moved = locate(cwd, push.expectAt, io);
    const here = locate(cwd, push.hints, io);
    if (!("gitDir" in here)) return unreadable(here.why);
    if (!("gitDir" in moved)) return unreadable(moved.why);
    return moved.gitDir === here.gitDir
      ? { state: "branch", name: push.expectBranch }
      : readHead(here.gitDir, io);
  } catch {
    return unreadable("io");
  }
}

/**
 * The branch a shell command's push pushes, when the command has a push that names no
 * destination: `{ branch }` (the name, or `HEAD` when detached), `{ unreadable }` with the reason,
 * or `undefined` when there is no such push. With several readings, the first one on a protected
 * branch wins, then the first one read, then the first reason: the branch can only add a hold, so
 * the most cautious reading is the one used.
 */
export function implicitPushBranch(
  command: string,
  cwd: string | undefined,
  io: GitBranchIO,
): { readonly branch: string } | { readonly unreadable: GitBranchUnreadable } | undefined {
  const pushes = implicitPushTargets(command);
  if (pushes.length === 0) return undefined;
  let firstRead: string | undefined;
  let firstWhy: GitBranchUnreadable | undefined;
  for (const push of pushes) {
    const read = readPush(push, cwd, io);
    if (read === undefined) continue;
    if (read.state === "branch" && isProtectedBranch(read.name)) return { branch: read.name };
    if (read.state === "unreadable") firstWhy ??= read.why;
    else firstRead ??= read.state === "branch" ? read.name : "HEAD";
  }
  if (firstRead !== undefined) return { branch: firstRead };
  return firstWhy === undefined ? undefined : { unreadable: firstWhy };
}
