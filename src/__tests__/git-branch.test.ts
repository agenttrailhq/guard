// cspell:words gitdir reftable mkfifo NOSYSTEM
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { currentBranch, implicitPushBranch } from "../core/git-branch.js";
import type { GitDirHint } from "../core/implicit-push.js";
import { createRealIO } from "../io.js";

const real = createRealIO();
const io = {
  readSmallFile: (path: string, max: number) => real.readSmallFile?.(path, max),
  pathKind: (path: string) => real.pathKind?.(path) ?? ("other" as const),
};

/** The reader over the real file system. */
const branchOf = (cwd: string | undefined, hints: readonly GitDirHint[]) =>
  currentBranch(cwd, hints, io);

/** What the hook reads, in the shape the other hooks send it, so the cases read the same. */
function gitBranchArgs(command: string, cwd: string | undefined): Record<string, string> {
  const read = implicitPushBranch(command, cwd, io);
  if (read === undefined) return {};
  return "branch" in read
    ? { git_branch: read.branch }
    : { git_branch_unreadable: read.unreadable };
}

/** Run git with no user or system config, so a developer's hooks or signing can't interfere. */
function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
}

/** A repository's git dir with just what the reader looks at: `HEAD`. */
function gitDir(dir: string, head: string): void {
  mkdirSync(join(dir, "objects"), { recursive: true });
  mkdirSync(join(dir, "refs", "heads"), { recursive: true });
  writeFileSync(join(dir, "HEAD"), head);
}

const SHA1 = "0123456789abcdef0123456789abcdef01234567";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "guard-git-branch-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("currentBranch: HEAD read with no process and no network", () => {
  it("reads the branch of the repository the folder is in, from a subfolder too", () => {
    gitDir(join(root, "app", ".git"), "ref: refs/heads/main\n");
    mkdirSync(join(root, "app", "src", "deep"), { recursive: true });
    expect(branchOf(join(root, "app"), [])).toEqual({ state: "branch", name: "main" });
    expect(branchOf(join(root, "app", "src", "deep"), [])).toEqual({
      state: "branch",
      name: "main",
    });
  });

  it("follows a linked worktree's .git file, relative or absolute", () => {
    gitDir(join(root, "app", ".git"), "ref: refs/heads/main\n");
    gitDir(join(root, "app", ".git", "worktrees", "wt"), "ref: refs/heads/release/2.0\n");
    mkdirSync(join(root, "wt"));
    writeFileSync(join(root, "wt", ".git"), "gitdir: ../app/.git/worktrees/wt\n");
    expect(branchOf(join(root, "wt"), [])).toEqual({ state: "branch", name: "release/2.0" });
    writeFileSync(
      join(root, "wt", ".git"),
      `gitdir: ${join(root, "app", ".git", "worktrees", "wt")}\n`,
    );
    expect(branchOf(join(root, "wt"), [])).toEqual({ state: "branch", name: "release/2.0" });
  });

  it("follows a submodule's .git file to its own HEAD", () => {
    gitDir(join(root, "app", ".git"), "ref: refs/heads/main\n");
    gitDir(join(root, "app", ".git", "modules", "lib"), "ref: refs/heads/feature/x\n");
    mkdirSync(join(root, "app", "lib"));
    writeFileSync(join(root, "app", "lib", ".git"), "gitdir: ../.git/modules/lib\n");
    expect(branchOf(join(root, "app", "lib"), [])).toEqual({
      state: "branch",
      name: "feature/x",
    });
  });

  it("a detached HEAD has no current branch", () => {
    gitDir(join(root, "app", ".git"), `${SHA1}\n`);
    expect(branchOf(join(root, "app"), [])).toEqual({ state: "detached" });
    gitDir(join(root, "app", ".git"), `${"a".repeat(64)}\n`);
    expect(branchOf(join(root, "app"), [])).toEqual({ state: "detached" });
  });

  it("follows git -C steps, each relative to the last, and --git-dir", () => {
    gitDir(join(root, "a", "b", ".git"), "ref: refs/heads/trunk\n");
    gitDir(join(root, "bare.git"), "ref: refs/heads/prod\n");
    expect(
      branchOf(root, [
        { kind: "dir", path: "a" },
        { kind: "dir", path: "b" },
      ]),
    ).toEqual({ state: "branch", name: "trunk" });
    expect(branchOf(join(root, "a"), [{ kind: "git_dir", path: "../bare.git" }])).toEqual({
      state: "branch",
      name: "prod",
    });
  });

  it("resolves --git-dir after every -C, as git does", () => {
    gitDir(join(root, "p", ".git"), "ref: refs/heads/main\n");
    gitDir(join(root, "p", "child", ".git"), "ref: refs/heads/feature/x\n");
    expect(
      branchOf(join(root, "p"), [
        { kind: "git_dir", path: ".git" },
        { kind: "dir", path: "child" },
      ]),
    ).toEqual({ state: "branch", name: "feature/x" });
  });

  it("reads a .git file with CRLF line ends", () => {
    gitDir(join(root, "app", ".git", "worktrees", "wt"), "ref: refs/heads/trunk\r\n");
    mkdirSync(join(root, "wt"));
    writeFileSync(join(root, "wt", ".git"), "gitdir: ../app/.git/worktrees/wt\r\n");
    expect(branchOf(join(root, "wt"), [])).toEqual({ state: "branch", name: "trunk" });
  });

  it.skipIf(process.platform === "win32")(
    "never waits on a HEAD that isn't a regular file (a FIFO, a device)",
    () => {
      mkdirSync(join(root, "fifo", ".git"), { recursive: true });
      execFileSync("mkfifo", [join(root, "fifo", ".git", "HEAD")]);
      expect(branchOf(join(root, "fifo"), [])).toEqual({ state: "unreadable", why: "io" });
      mkdirSync(join(root, "zero", ".git"), { recursive: true });
      symlinkSync("/dev/zero", join(root, "zero", ".git", "HEAD"));
      expect(branchOf(join(root, "zero"), [])).toEqual({ state: "unreadable", why: "io" });
    },
  );

  it("reads a repository and a linked worktree made by git itself", () => {
    const app = join(root, "real");
    mkdirSync(app);
    git(app, "init", "-q", "-b", "main");
    git(app, "commit", "-q", "--allow-empty", "-m", "first");
    git(app, "worktree", "add", "-q", "-b", "feature/x", join(root, "real-wt"));
    expect(branchOf(app, [])).toEqual({ state: "branch", name: "main" });
    expect(branchOf(join(root, "real-wt"), [])).toEqual({
      state: "branch",
      name: "feature/x",
    });
    expect(gitBranchArgs("git push", join(root, "real-wt"))).toEqual({ git_branch: "feature/x" });
    expect(gitBranchArgs("cd ../real && git push", join(root, "real-wt"))).toEqual({
      git_branch: "main",
    });
  });

  it("follows a .git that is a link to the git dir", () => {
    gitDir(join(root, "store", "app.git"), "ref: refs/heads/production\n");
    mkdirSync(join(root, "linked"));
    symlinkSync(join(root, "store", "app.git"), join(root, "linked", ".git"));
    expect(branchOf(join(root, "linked"), [])).toEqual({
      state: "branch",
      name: "production",
    });
  });

  it("with no cwd, reads from an absolute cd, -C or --git-dir", () => {
    gitDir(join(root, "app", ".git"), "ref: refs/heads/main\n");
    expect(branchOf(undefined, [{ kind: "dir", path: join(root, "app") }])).toEqual({
      state: "branch",
      name: "main",
    });
    expect(branchOf(undefined, [{ kind: "git_dir", path: join(root, "app", ".git") }])).toEqual({
      state: "branch",
      name: "main",
    });
    expect(branchOf(undefined, [{ kind: "dir", path: "app" }])).toEqual({
      state: "unreadable",
      why: "no_cwd",
    });
  });

  it("never reads more of HEAD than a HEAD can hold", () => {
    gitDir(join(root, "huge", ".git"), `ref: refs/heads/main\n${"x".repeat(5_000_000)}`);
    expect(branchOf(join(root, "huge"), [])).toEqual({ state: "unreadable", why: "io" });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "never reads a parent repository's branch from a folder it can't list",
    () => {
      gitDir(join(root, "p", ".git"), "ref: refs/heads/main\n");
      gitDir(join(root, "p", "child", ".git"), "ref: refs/heads/feature/x\n");
      chmodSync(join(root, "p", "child"), 0o311);
      try {
        expect(branchOf(join(root, "p", "child"), [])).toEqual({
          state: "branch",
          name: "feature/x",
        });
      } finally {
        chmodSync(join(root, "p", "child"), 0o755);
      }
    },
  );

  it("says why it couldn't read the branch", () => {
    expect(branchOf(undefined, [])).toEqual({ state: "unreadable", why: "no_cwd" });
    expect(branchOf("relative/dir", [])).toEqual({ state: "unreadable", why: "no_cwd" });
    mkdirSync(join(root, "plain"));
    expect(branchOf(join(root, "plain"), []).state).toBe("unreadable");

    gitDir(join(root, "rt", ".git"), "ref: refs/heads/.invalid\n");
    expect(branchOf(join(root, "rt"), [])).toEqual({ state: "unreadable", why: "reftable" });

    gitDir(join(root, "odd", ".git"), "something else\n");
    expect(branchOf(join(root, "odd"), [])).toEqual({ state: "unreadable", why: "bad_head" });

    gitDir(join(root, "tag", ".git"), "ref: refs/tags/v1\n");
    expect(branchOf(join(root, "tag"), [])).toEqual({ state: "unreadable", why: "bad_head" });

    gitDir(join(root, "big", ".git"), `ref: refs/heads/${"x".repeat(2000)}\n`);
    expect(branchOf(join(root, "big"), [])).toEqual({ state: "unreadable", why: "io" });

    mkdirSync(join(root, "broken"));
    writeFileSync(join(root, "broken", ".git"), "not a gitdir line\n");
    expect(branchOf(join(root, "broken"), [])).toEqual({
      state: "unreadable",
      why: "bad_gitdir",
    });
    writeFileSync(join(root, "broken", ".git"), "gitdir: ../nowhere\n");
    expect(branchOf(join(root, "broken"), [])).toEqual({
      state: "unreadable",
      why: "bad_gitdir",
    });

    expect(branchOf(root, [{ kind: "git_dir", path: "missing.git" }])).toEqual({
      state: "unreadable",
      why: "bad_gitdir",
    });
  });
});

describe("implicitPushBranch on repositories git made (each way the command may run)", () => {
  let main: string;
  let feat: string;
  beforeEach(() => {
    main = join(root, "main-repo");
    mkdirSync(main);
    git(main, "init", "-q", "-b", "main");
    writeFileSync(join(main, "README.md"), "a\n");
    mkdirSync(join(main, "sub"));
    writeFileSync(join(main, "sub", "f.txt"), "x\n");
    git(main, "add", ".");
    git(main, "commit", "-q", "-m", "first");
    git(main, "branch", "feature");
    feat = join(root, "feat-repo");
    git(root, "clone", "-q", main, feat);
    git(feat, "checkout", "-q", "-b", "feat-work");
  });
  const on = (command: string, cwd: string) => gitBranchArgs(command, cwd);

  it("a checkout of a local branch moves to it: no hold for a feature branch", () => {
    for (const command of [
      "git checkout feature && git push",
      "git checkout -q feature && git push",
      "git checkout feature && git push -u origin HEAD",
    ]) {
      expect(on(command, main), command).toEqual({ git_branch: "feature" });
    }
    // Packed refs count too.
    git(main, "pack-refs", "--all");
    expect(on("git checkout feature && git push", main)).toEqual({ git_branch: "feature" });
  });

  it("a checkout of a name that is also a file may restore it: main is still held", () => {
    writeFileSync(join(main, "feature"), "a file\n");
    expect(on("git checkout feature && git push", main)).toEqual({ git_branch: "main" });
    expect(on("git checkout README.md && git push", main)).toEqual({ git_branch: "main" });
  });

  it("a checkout that restores paths from a tree-ish moves nothing", () => {
    expect(on("git checkout HEAD -- README.md && git push", main)).toEqual({ git_branch: "main" });
  });

  it("a checkout in the same repository by another path is still a move", () => {
    expect(on("git -C . checkout feature && git push", main)).toEqual({ git_branch: "feature" });
    expect(on("git -C ../main-repo checkout main && git push", feat)).toEqual({
      git_branch: "feat-work",
    });
  });

  it("a cd behind a group or a keyword is followed, both ways", () => {
    for (const command of [
      "{ cd ../main-repo && git push; }",
      "if cd ../main-repo; then git push; fi",
      "command cd ../main-repo && git push",
      "builtin cd ../main-repo && git push",
      "time cd ../main-repo && git push",
      "{ cd ../main-repo; git push; }",
    ]) {
      expect(on(command, feat), command).toEqual({ git_branch: "main" });
    }
    for (const command of [
      "{ cd ../feat-repo && git push; }",
      "if cd ../feat-repo; then git push; fi",
      "cd ../feat-repo; git push",
    ]) {
      expect(on(command, main), command).toEqual({ git_branch: "feat-work" });
    }
  });

  it("a cd that may fail: main is held when the folder is missing", () => {
    expect(on("cd ../nowhere; git push", main)).toEqual({ git_branch: "main" });
    expect(on("cd sub || exit 1; git push", main)).toEqual({ git_branch: "main" });
    expect(on("cd ../main-repo || exit 1; git push", feat)).toEqual({ git_branch: "main" });
  });

  it("a folder that doesn't exist yet is in no repository, not its parent's", () => {
    expect(on("git clone -q ../x newdir && cd newdir && git push", main)).toEqual({
      git_branch_unreadable: "no_repo",
    });
  });

  it("a linked worktree's checkout reads the refs of the repository it shares", () => {
    const wt = join(root, "wt");
    git(main, "worktree", "add", "-q", "-b", "wt-branch", wt);
    git(main, "pack-refs", "--all");
    expect(on("git push", wt)).toEqual({ git_branch: "wt-branch" });
    expect(on("git checkout feature && git push", wt)).toEqual({ git_branch: "feature" });
  });
});

describe("implicitPushBranch: the branch a push that names no destination pushes", () => {
  beforeEach(() => {
    gitDir(join(root, "app", ".git"), "ref: refs/heads/main\n");
    gitDir(join(root, "feat", ".git"), "ref: refs/heads/feature/x\n");
  });

  it("nothing for a command with no push that names no destination", () => {
    expect(gitBranchArgs("ls -la", join(root, "app"))).toEqual({});
    expect(gitBranchArgs("git push origin main", join(root, "app"))).toEqual({});
  });

  it("the current branch of a bare push, from the payload's folder or a git -C", () => {
    expect(gitBranchArgs("git push", join(root, "app"))).toEqual({ git_branch: "main" });
    expect(gitBranchArgs("git push origin HEAD", join(root, "feat"))).toEqual({
      git_branch: "feature/x",
    });
    expect(gitBranchArgs("git -C ../app push", join(root, "feat"))).toEqual({
      git_branch: "main",
    });
    expect(gitBranchArgs("cd ../app && git push", join(root, "feat"))).toEqual({
      git_branch: "main",
    });
  });

  it("HEAD for a detached HEAD", () => {
    gitDir(join(root, "det", ".git"), `${SHA1}\n`);
    expect(gitBranchArgs("git push", join(root, "det"))).toEqual({ git_branch: "HEAD" });
  });

  it("the branch a checkout earlier in the command moves to", () => {
    expect(gitBranchArgs("git checkout main && git push", join(root, "feat"))).toEqual({
      git_branch: "main",
    });
  });

  it("a checkout the push doesn't wait for may have failed: main is still held", () => {
    expect(gitBranchArgs("git checkout nonexistent; git push", join(root, "app"))).toEqual({
      git_branch: "main",
    });
    expect(gitBranchArgs("git switch feature/x && git push", join(root, "app"))).toEqual({
      git_branch: "feature/x",
    });
  });

  it("a checkout that may name a file still holds the branch it runs on", () => {
    expect(gitBranchArgs("git checkout README.md && git push", join(root, "app"))).toEqual({
      git_branch: "main",
    });
    expect(gitBranchArgs("git checkout -t origin/main && git push", join(root, "feat"))).toEqual({
      git_branch: "main",
    });
  });

  it("a protected branch wins over another push in the same command", () => {
    expect(gitBranchArgs("git push && git -C ../app push", join(root, "feat"))).toEqual({
      git_branch: "main",
    });
  });

  it("why it couldn't read, when it couldn't", () => {
    expect(gitBranchArgs("git push", undefined)).toEqual({ git_branch_unreadable: "no_cwd" });
    expect(gitBranchArgs("git push origin $B", join(root, "app"))).toEqual({
      git_branch_unreadable: "not_literal",
    });
    mkdirSync(join(root, "none"));
    expect(Object.keys(gitBranchArgs("git push", join(root, "none")))).toEqual([
      "git_branch_unreadable",
    ]);
  });
});
