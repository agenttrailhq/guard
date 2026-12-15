// cspell:words reftable
/**
 * `wt.protected-branch-push` holds a push that names no destination (`git push`) when the
 * branch checked out is protected: the hook reads `HEAD` from the payload's `cwd`. Run end to end
 * through `runHook` with the shipped rules, on a real repository in a temp folder, for each app.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runHook } from "../commands/hook.js";
import { PROTECTED_BRANCH_PUSH_RULE_ID } from "../core/implicit-push.js";
import type { AgentSource, GuardDecision } from "../core/types.js";
import { createRealIO, type GuardIO } from "../io.js";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "guard-protected-push-")));
  repo("main-repo", "ref: refs/heads/main\n");
  repo("feature-repo", "ref: refs/heads/feature/x\n");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Run git with no user or system config, so a developer's hooks or signing can't interfere. */
function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
}

/**
 * Two repositories git made: `real-main` on `main` (with a `feature` branch and a `sub` folder),
 * and `real-feat`, a clone on `feat-work`.
 */
function realRepos(): { main: string; feat: string } {
  const main = join(root, "real-main");
  mkdirSync(join(main, "sub"), { recursive: true });
  git(main, "init", "-q", "-b", "main");
  writeFileSync(join(main, "README.md"), "a\n");
  writeFileSync(join(main, "sub", "f.txt"), "x\n");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "first");
  git(main, "branch", "feature");
  const feat = join(root, "real-feat");
  git(root, "clone", "-q", main, feat);
  git(feat, "checkout", "-q", "-b", "feat-work");
  return { main, feat };
}

/** A repository in `root/<name>` whose `HEAD` is `head`. */
function repo(name: string, head: string): string {
  const gitDir = join(root, name, ".git");
  mkdirSync(join(gitDir, "refs", "heads"), { recursive: true });
  writeFileSync(join(gitDir, "HEAD"), head);
  return join(root, name);
}

interface Run {
  readonly written: readonly string[];
  readonly events: readonly { readonly decision: GuardDecision }[];
  /** The lines appended to the decision log by anything but the recorder. */
  readonly appended: readonly Record<string, unknown>[];
}

/** Run the hook with the shipped rules, real file reads, no config and a recording spy. */
async function run(
  payload: unknown,
  agent: AgentSource,
  config?: string,
  patch: Partial<GuardIO> = {},
): Promise<Run> {
  const real = createRealIO();
  const written: string[] = [];
  const events: { decision: GuardDecision }[] = [];
  const appended: Record<string, unknown>[] = [];
  const home = join(root, "home");
  const io: GuardIO = {
    readStdin: async () => JSON.stringify(payload),
    writeStdout: (text) => {
      written.push(text);
    },
    readFile: (path) =>
      path.startsWith(home)
        ? path.endsWith("config.json")
          ? config
          : undefined
        : real.readFile(path),
    homedir: () => home,
    mkdirp: () => true,
    writeFileAtomic: () => true,
    listDir: (path) => real.listDir(path),
    readSmallFile: (path, max) =>
      path.startsWith(home) ? undefined : real.readSmallFile?.(path, max),
    pathKind: (path) => real.pathKind?.(path) ?? "other",
    deleteFile: () => true,
    appendFile: (_path, text) => {
      appended.push(JSON.parse(text));
      return true;
    },
    fileSize: () => 0,
    ...patch,
  };
  await runHook(io, { agent, recorder: { record: (event) => void events.push(event) } });
  return { written, events, appended };
}

const claude = (command: string, cwd: string) => ({
  session_id: "s",
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_input: { command },
  cwd,
});
const cursor = (command: string, cwd: string) => ({
  hook_event_name: "beforeShellExecution",
  command,
  cwd,
  cursor_version: "3.20.21",
});
const codex = (command: string, cwd: string) => ({
  session_id: "s",
  hook_event_name: "PreToolUse",
  turn_id: "turn-1",
  model: "gpt-5",
  tool_name: "Bash",
  tool_input: { command },
  cwd,
});

const APPS = [
  ["claude", claude, "ask"],
  ["cursor", cursor, "ask"],
  // Codex has no approval prompt: a hold is denied where it is seen.
  ["codex", codex, "deny"],
] as const;

/** What a verdict looks like on each app's wire. */
function verdictOf(agent: AgentSource, written: readonly string[]): "deny" | "ask" | "none" {
  if (written.length === 0) return "none";
  const out = JSON.parse(written[0] as string) as Record<string, unknown>;
  if (agent === "cursor") {
    const p = out.permission;
    return p === "deny" || p === "ask" ? p : "none";
  }
  const hso = out.hookSpecificOutput as Record<string, string> | undefined;
  const d = hso?.permissionDecision;
  return d === "deny" || d === "ask" ? d : "none";
}

describe.each(APPS)("a push that names no destination, on %s", (agent, payload, held) => {
  it.each([
    "git push",
    "git push origin",
    "git push origin HEAD",
    "git push -u origin HEAD",
  ])("%s from main is held", async (command) => {
    const { written, events } = await run(payload(command, join(root, "main-repo")), agent);
    expect(verdictOf(agent, written)).toBe(held);
    expect(written[0]).toContain(PROTECTED_BRANCH_PUSH_RULE_ID);
    expect(events[0]?.decision.matches.map((m) => m.ruleId)).toContain(
      PROTECTED_BRANCH_PUSH_RULE_ID,
    );
  });

  it("is held from a subfolder, through git -C, and after a cd", async () => {
    mkdirSync(join(root, "main-repo", "src"));
    for (const [command, cwd] of [
      ["git push", join(root, "main-repo", "src")],
      ["git -C ../main-repo push", join(root, "feature-repo")],
      ["cd ../main-repo && git push", join(root, "feature-repo")],
    ] as const) {
      const { written } = await run(payload(command, cwd), agent);
      expect(verdictOf(agent, written), command).toBe(held);
    }
  });

  it("is held from a linked worktree on a release branch", async () => {
    const wtGit = join(root, "main-repo", ".git", "worktrees", "rel");
    mkdirSync(wtGit, { recursive: true });
    writeFileSync(join(wtGit, "HEAD"), "ref: refs/heads/release/2.0\n");
    mkdirSync(join(root, "rel"));
    writeFileSync(join(root, "rel", ".git"), "gitdir: ../main-repo/.git/worktrees/rel\n");
    const { written } = await run(payload("git push", join(root, "rel")), agent);
    expect(verdictOf(agent, written)).toBe(held);
  });

  it("is not held from a feature branch, a detached HEAD, or with a destination named", async () => {
    repo("detached", `${"0123456789abcdef".repeat(2)}01234567\n`);
    for (const [command, cwd] of [
      ["git push", join(root, "feature-repo")],
      ["git push", join(root, "detached")],
      ["git push origin feature/x", join(root, "main-repo")],
      ["git status", join(root, "main-repo")],
    ] as const) {
      const { written } = await run(payload(command, cwd), agent);
      expect(verdictOf(agent, written), `${command} in ${cwd}`).toBe("none");
    }
  });

  it("is held after a redirect, and when a checkout before it may have failed", async () => {
    for (const command of [
      "npm test 2>&1 && git push",
      "git fetch 2>/dev/null; git push",
      "npm test > test.log; git push",
      "git checkout nonexistent; git push",
      "git checkout README.md && git push",
      "time git push",
      "/usr/bin/git push",
      "sudo git push",
      "env git push",
      "command git push",
      "nohup git push",
      "timeout 60 git push",
      "{ git push; }",
      "if true; then git push; fi",
      "! git push",
      "git push --repo=origin",
      "git push --repo origin",
      "git push --tags origin HEAD",
      "git push --recurse-submodules check origin",
      "git push --push-o x origin",
      "git push -uo x origin",
    ]) {
      const { written } = await run(payload(command, join(root, "main-repo")), agent);
      expect(verdictOf(agent, written), command).toBe(held);
    }
  });

  it("a checkout of the current folder, then a push, is held or blocked", async () => {
    const { written } = await run(
      payload("git checkout . && git push", join(root, "main-repo")),
      agent,
    );
    expect(verdictOf(agent, written)).not.toBe("none");
  });

  describe("on repositories git made", () => {
    let main: string;
    let feat: string;
    beforeEach(() => {
      ({ main, feat } = realRepos());
    });
    const verdict = async (command: string, cwd: string) =>
      verdictOf(agent, (await run(payload(command, cwd), agent)).written);

    it("holds a push from main whichever way the command reaches it", async () => {
      for (const [command, cwd] of [
        ["git push origin head", main],
        ["cd sub || exit 1; git push", main],
        ["git checkout HEAD -- README.md && git push", main],
        ["git checkout origin/main -- README.md && git push", main],
        ["git -C . checkout main && git push", main],
        ["git switch feature || git push", main],
        ["cd ../nowhere; git push", main],
        ["{ cd ../real-main && git push; }", feat],
        ["if cd ../real-main; then git push; fi", feat],
        ["command cd ../real-main && git push", feat],
        ["builtin cd ../real-main && git push", feat],
        ["time cd ../real-main && git push", feat],
        ["{ cd ../real-main; git push; }", feat],
        ["cd ../real-main || exit 1; git push", feat],
      ] as const) {
        expect(await verdict(command, cwd), command).toBe(held);
      }
    });

    it("holds nothing for a push that git sends from a feature branch", async () => {
      for (const [command, cwd] of [
        ["{ cd ../real-feat && git push; }", main],
        ["if cd ../real-feat; then git push; fi", main],
        ["cd ../real-feat; git push", main],
        ["git checkout feature && git push", main],
        ["git checkout -q feature && git push", main],
        ["git checkout feature && git push -u origin HEAD", main],
        ["git push", feat],
      ] as const) {
        expect(await verdict(command, cwd), command).toBe("none");
      }
    });

    it("says why, and holds nothing, for a push it can't follow", async () => {
      for (const [command, cwd] of [
        ["{ pushd ../real-main; git push; }", feat],
        ["env -C../real-main git push", feat],
        ["sudo -D../real-main git push", feat],
        ["eval git push", main],
        ["doas git push", main],
        ["export GIT_DIR=../real-main/.git; git push", feat],
        ["git -c push.default=matching push origin", main],
      ] as const) {
        const { written, appended } = await run(payload(command, cwd), agent);
        expect(verdictOf(agent, written), command).toBe("none");
        expect(appended, command).toEqual([
          expect.objectContaining({ event: "git-branch-unreadable", why: "not_literal" }),
        ]);
      }
    });
  });

  it("is held after a tracking checkout of a protected branch", async () => {
    const command = "git checkout -t origin/main && git push";
    const { written } = await run(payload(command, join(root, "feature-repo")), agent);
    expect(verdictOf(agent, written)).toBe(held);
  });

  it("a regex rule's block on a bare push stays a block", async () => {
    const command = "git push --force";
    const { written } = await run(payload(command, join(root, "main-repo")), agent);
    expect(verdictOf(agent, written)).toBe("deny");
    expect(written[0]).toContain("block-force-push");
  });

  it("a branch reader that throws adds nothing: the other rules still decide", async () => {
    const boom = () => {
      throw new Error("boom");
    };
    const command = "git push; rm -rf ~/";
    const { written } = await run(payload(command, join(root, "main-repo")), agent, undefined, {
      pathKind: boom,
      readSmallFile: boom,
    });
    expect(verdictOf(agent, written)).toBe(held);
    expect(written[0]).not.toContain(PROTECTED_BRANCH_PUSH_RULE_ID);
  });

  it.skipIf(process.platform === "win32")(
    "a HEAD that is a device never stalls the hook; the other rules still decide",
    async () => {
      const dir = join(root, "main-repo", "zgd");
      mkdirSync(dir);
      symlinkSync("/dev/zero", join(dir, "HEAD"));
      const t0 = performance.now();
      const { written, appended } = await run(
        payload("GIT_DIR=zgd git push; rm -rf ~/", join(root, "main-repo")),
        agent,
      );
      expect(performance.now() - t0).toBeLessThan(2000);
      expect(verdictOf(agent, written)).toBe(held);
      expect(written[0]).not.toContain(PROTECTED_BRANCH_PUSH_RULE_ID);
      expect(appended).toEqual([expect.objectContaining({ why: "io" })]);
    },
  );

  it("an unreadable branch decides as before and notes why, with no command", async () => {
    repo("reftable", "ref: refs/heads/.invalid\n");
    const { written, appended } = await run(payload("git push", join(root, "reftable")), agent);
    expect(verdictOf(agent, written)).toBe("none");
    expect(appended).toEqual([
      expect.objectContaining({ event: "git-branch-unreadable", why: "reftable", agent }),
    ]);
    expect(JSON.stringify(appended)).not.toContain("git push");
  });

  it("reads nothing and holds nothing when the rule is disabled", async () => {
    const config = JSON.stringify({ disabledGuardrails: [PROTECTED_BRANCH_PUSH_RULE_ID] });
    const off = await run(payload("git push", join(root, "main-repo")), agent, config);
    expect(verdictOf(agent, off.written)).toBe("none");
    repo("reftable", "ref: refs/heads/.invalid\n");
    const quiet = await run(payload("git push", join(root, "reftable")), agent, config);
    expect(quiet.appended).toEqual([]);
  });

  it("an allowlist entry for the rule lets the push through", async () => {
    const config = JSON.stringify({
      allowlist: [{ guardrail: PROTECTED_BRANCH_PUSH_RULE_ID, pattern: "git push" }],
    });
    const { written } = await run(payload("git push", join(root, "main-repo")), agent, config);
    expect(verdictOf(agent, written)).toBe("none");
  });
});
