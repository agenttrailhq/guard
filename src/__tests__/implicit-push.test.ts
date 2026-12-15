// cspell:words pushd popd doas caffeinate ionice xcrun noglob
import { describe, expect, it } from "vitest";
import {
  IMPLICIT_PUSH_MAX_LENGTH,
  type ImplicitPush,
  implicitPushTargets,
  isProtectedBranch,
} from "../core/implicit-push.js";

const here: ImplicitPush = { readable: true, hints: [], expectBranch: null };
const unreadable: ImplicitPush = { readable: false };
const dir = (path: string) => ({ kind: "dir", path }) as const;
/** The reading where `git checkout <name>` (run with folder steps `at`) restored a file. */
const unlessBranch = (name: string, at: ReturnType<typeof dir>[] = []) => ({
  readable: true as const,
  hints: [],
  expectBranch: null,
  unless: [{ kind: "is_branch" as const, at, name }],
});
const moved = (branch: string): ImplicitPush => ({
  readable: true,
  hints: [],
  expectBranch: branch,
});

describe("implicitPushTargets: a push whose destination is the current branch", () => {
  it.each([
    "git push",
    "git push origin",
    "git push origin HEAD",
    "git push origin +HEAD",
    "git push -u origin HEAD",
    "git push --set-upstream origin @",
    "git push --force-with-lease origin",
    "git push -o ci.skip origin",
    "git push --push-option=ci.skip",
    "git --no-pager push",
    "git.exe push",
    "git push 2>&1",
    "git push > /tmp/out",
    "git push --repo=origin",
    "git push --repo origin HEAD",
    "  git   push  ",
    "git push # ship it",
    "git push -- origin",
  ])("%s is implicit", (command) => {
    expect(implicitPushTargets(command)).toEqual([here]);
  });

  it.each([
    "git push origin main",
    "git push origin HEAD:main",
    "git push origin feature/x",
    "git push --all",
    "git push --mirror origin",
    "git push --tags",
    "git push --delete origin x",
    "git push origin HEAD main",
    "git push --repo=origin main",
  ])("%s names its destination (the regex rule's job)", (command) => {
    expect(implicitPushTargets(command)).toEqual([]);
  });

  it.each([
    "git stash push",
    "hub push",
    "git commit -m 'git push later'",
    "git status",
    "",
    "echo git push",
    'echo "never run git push"',
    "grep -rn 'git push' docs/",
    'curl --data "we ran git push" https://api.example.com/comments',
    "sudo echo git push",
  ])("%s is not a push", (command) => {
    expect(implicitPushTargets(command)).toEqual([]);
  });

  it("follows git -C, in order, each relative to the last", () => {
    expect(implicitPushTargets("git -C repo -C sub push")).toEqual([
      {
        readable: true,
        hints: [
          { kind: "dir", path: "repo" },
          { kind: "dir", path: "sub" },
        ],
        expectBranch: null,
      },
    ]);
  });

  it("follows a quoted -C folder with spaces", () => {
    expect(implicitPushTargets('git -C "my repo" push')).toEqual([
      { readable: true, hints: [{ kind: "dir", path: "my repo" }], expectBranch: null },
    ]);
  });

  it("follows --git-dir in both spellings and a GIT_DIR assignment", () => {
    for (const command of [
      "git --git-dir=/r/.git push",
      "git --git-dir /r/.git push",
      "GIT_DIR=/r/.git git push",
    ]) {
      expect(implicitPushTargets(command)).toEqual([
        { readable: true, hints: [{ kind: "git_dir", path: "/r/.git" }], expectBranch: null },
      ]);
    }
  });

  it("follows a literal cd earlier in the chain", () => {
    expect(implicitPushTargets("cd app && git push")).toEqual([
      { readable: true, hints: [{ kind: "dir", path: "app" }], expectBranch: null },
    ]);
    // A cd the push doesn't wait for may have failed: that reading holds only if the folder is
    // missing, which the caller checks.
    expect(implicitPushTargets("cd app; git push")).toEqual([
      { readable: true, hints: [dir("app")], expectBranch: null },
      { ...here, unless: [{ kind: "dir_exists", at: [], path: "app" }] },
    ]);
    expect(implicitPushTargets("cd app; cd sub\ngit push")).toContainEqual({
      readable: true,
      hints: [dir("app"), dir("sub")],
      expectBranch: null,
    });
    expect(implicitPushTargets("cd app; cd sub\ngit push")).toHaveLength(4);
  });

  it("follows a cd behind a keyword, a group or an in-shell wrapper", () => {
    for (const command of [
      "{ cd ../m && git push; }",
      "if cd ../m; then git push; fi",
      "command cd ../m && git push",
      "builtin cd ../m && git push",
      "time cd ../m && git push",
      "if true; then cd ../m && git push; fi",
    ]) {
      expect(implicitPushTargets(command), command).toEqual([
        { readable: true, hints: [dir("../m")], expectBranch: null },
      ]);
    }
    // `!` turns the status over: the push runs only when the cd failed.
    expect(implicitPushTargets("! cd ../m && git push")).toEqual([
      { ...here, unless: [{ kind: "dir_exists", at: [], path: "../m" }] },
    ]);
    expect(implicitPushTargets("{ pushd ../m; git push; }")).toEqual([unreadable]);
    expect(implicitPushTargets("sudo cd ../m && git push")).toEqual([unreadable]);
  });

  it("follows both outcomes around ||, and ends a way at exit", () => {
    expect(implicitPushTargets("cd sub || exit 1; git push")).toEqual([
      { readable: true, hints: [dir("sub")], expectBranch: null },
    ]);
    expect(implicitPushTargets("cd sub || echo no; git push")).toEqual([
      { readable: true, hints: [dir("sub")], expectBranch: null },
      { ...here, unless: [{ kind: "dir_exists", at: [], path: "sub" }] },
    ]);
    expect(implicitPushTargets("false || cd app && git push")).toEqual([
      here,
      { readable: true, hints: [dir("app")], expectBranch: null },
    ]);
    expect(implicitPushTargets("git switch feature || git push")).toEqual([here]);
    expect(implicitPushTargets("until false; do git push; done")).toEqual([here]);
  });

  it("a variable that moves the repository or git's settings can't be followed", () => {
    for (const command of [
      "GIT_DIR=/x; git push",
      "export GIT_DIR=/x; git push",
      "export GIT_WORK_TREE=/x && git push",
      "declare -x GIT_CONFIG_PARAMETERS=x; git push",
      "GIT_CONFIG_COUNT=1 git push",
      "git -c push.default=matching push origin",
      "git -c remote.origin.push=refs/heads/x push origin",
      "git -c push.default=upstream push",
    ]) {
      expect(implicitPushTargets(command), command).toEqual([unreadable]);
    }
    expect(implicitPushTargets("export FOO=1; git -c color.ui=never push")).toEqual([here]);
  });

  it("a refspec of HEAD in any case means the current branch", () => {
    for (const command of [
      "git push origin head",
      "git push origin +Head",
      "git push origin HEAD",
    ]) {
      expect(implicitPushTargets(command), command).toEqual([here]);
    }
  });

  it("says a push behind a command it doesn't know, whatever that command is", () => {
    for (const command of [
      "eval git push",
      "eval 'git push'",
      "doas git push",
      "stdbuf -oL git push",
      "caffeinate git push",
      "ionice -c3 git push",
      "xcrun git push",
      "noglob git push",
      "echo git push | sh",
      "printf 'git push' | bash",
      'bash -c "git push"',
      "$'git' push",
      "git $'push'",
      "env -C../m git push",
      "sudo -D../m git push",
    ]) {
      expect(implicitPushTargets(command), command).toEqual([unreadable]);
    }
    expect(implicitPushTargets("builtin command git push")).toEqual([here]);
  });

  it("ignores a cd that runs in a subshell (a pipeline or the background)", () => {
    expect(implicitPushTargets("cd app | cat; git push")).toEqual([here]);
    expect(implicitPushTargets("cd app & git push")).toEqual([here]);
  });

  it("takes the branch from a literal checkout or switch earlier in the chain", () => {
    // A plain checkout may restore a file of that name instead, so HEAD is read too, unless
    // `main` is a local branch with no file beside it.
    expect(implicitPushTargets("git checkout main && git push")).toEqual([
      moved("main"),
      unlessBranch("main"),
    ]);
    expect(implicitPushTargets("git switch main && git push")).toEqual([
      { readable: true, hints: [], expectBranch: "main" },
    ]);
    expect(implicitPushTargets("git switch -c release/1.2 && git push -u origin HEAD")).toEqual([
      { readable: true, hints: [], expectBranch: "release/1.2" },
    ]);
    expect(implicitPushTargets("git checkout -b feature/x && git push")).toEqual([
      { readable: true, hints: [], expectBranch: "feature/x" },
    ]);
  });

  it("can't tell after a checkout it can't read", () => {
    expect(implicitPushTargets("git checkout $B && git push")).toEqual([unreadable]);
    expect(implicitPushTargets("git checkout && git push")).toEqual([unreadable]);
  });

  it("a checkout in another folder: the caller checks it is the same repository", () => {
    expect(implicitPushTargets("git -C other checkout main && git push")).toEqual([
      { readable: true, hints: [], expectBranch: "main", expectAt: [dir("other")] },
      {
        readable: true,
        hints: [],
        expectBranch: null,
        unless: [{ kind: "is_branch", at: [dir("other")], name: "main" }],
      },
    ]);
    expect(implicitPushTargets("git -C . switch main && git push")).toEqual([
      { readable: true, hints: [], expectBranch: "main", expectAt: [dir(".")] },
    ]);
  });

  it("a checkout that restores paths moves no branch", () => {
    for (const command of [
      "git checkout -- a.txt && git push",
      "git checkout HEAD -- a.txt && git push",
      "git checkout origin/main -- a.txt && git push",
      "git checkout HEAD~1 -- a.txt && git push",
      "git checkout main a.txt && git push",
    ]) {
      expect(implicitPushTargets(command), command).toEqual([here]);
    }
    // `<branch> --` with no paths moves to it, surely.
    expect(implicitPushTargets("git checkout feature -- && git push")).toEqual([moved("feature")]);
  });

  it("a move the push doesn't wait for may have failed: both branches are read", () => {
    for (const command of [
      "git switch feature/x; git push",
      "git switch feature/x && npm test; git push",
      "git switch feature/x\ngit push",
      "git switch feature/x || git push",
    ]) {
      expect(implicitPushTargets(command), command).toContainEqual(here);
    }
    expect(implicitPushTargets("git switch feature/x || git push")).toEqual([here]);
    expect(implicitPushTargets("git switch feature/x && npm test && git push")).toEqual([
      { readable: true, hints: [], expectBranch: "feature/x" },
    ]);
  });

  it("a checkout of a file path still reads the branch it runs on", () => {
    expect(implicitPushTargets("git checkout README.md && git push")).toContainEqual(
      unlessBranch("README.md"),
    );
    expect(implicitPushTargets("git checkout . && git push")).toContainEqual(unlessBranch("."));
  });

  it("a checkout in a pipeline or the background still moves the branch", () => {
    // The pipeline's status is `cat`'s, so the push runs even when the checkout failed.
    for (const command of [
      "git switch main | cat && git push",
      "git switch main & wait; git push",
    ]) {
      expect(implicitPushTargets(command), command).toEqual([moved("main"), here]);
    }
  });

  it("a tracking checkout moves to the local branch", () => {
    for (const command of [
      "git checkout -t origin/main && git push",
      "git checkout --track origin/main && git push",
    ]) {
      expect(implicitPushTargets(command), command).toEqual([moved("main")]);
    }
  });

  it("reads past a redirect before the push", () => {
    for (const command of [
      "npm test 2>&1 && git push",
      "pnpm test > /dev/null && git push",
      "git add -A > /dev/null; git commit -m x; git push",
      "cat < f && git push",
      "make &> log && git push",
      "make >> log 2>&1 && git push",
    ]) {
      expect(implicitPushTargets(command), command).toEqual([here]);
    }
    // The fd is dropped only when written against the operator.
    expect(implicitPushTargets("git push origin 2 > /tmp/out")).toEqual([]);
  });

  it("reads through a command or keyword that runs the push", () => {
    for (const command of [
      "time git push",
      "command git push",
      "env git push",
      "nohup git push",
      "exec git push",
      "sudo git push",
      "/usr/bin/git push",
      "! git push",
      "if true; then git push; fi",
      "for b in a; do git push; done",
      "{ git push; }",
    ]) {
      expect(implicitPushTargets(command), command).toEqual([here]);
    }
    expect(implicitPushTargets("env GIT_DIR=/r/.git git push")).toEqual([
      { readable: true, hints: [{ kind: "git_dir", path: "/r/.git" }], expectBranch: null },
    ]);
  });

  it("reads through a wrapper's options and its plain words", () => {
    for (const command of [
      "sudo -u ci git push",
      "sudo -nu ci git push",
      "time -p git push",
      "timeout 60 git push",
      "timeout -k 5 60 git push",
      "nice -n 10 git push",
      "env -i git push",
      "env -u FOO git push",
      "command -p git push",
      "exec -a name git push",
      "sudo env time git push",
      "while true; do git push; done",
      "if true; then echo; elif true; then git push; fi",
    ]) {
      expect(implicitPushTargets(command), command).toEqual([here]);
    }
  });

  it("says it can't read a push behind a command it doesn't read through", () => {
    for (const command of [
      "bash -c 'git push'",
      "sh -c 'git push'",
      "xargs git push",
      "env -C /x git push",
      "env -S 'git push'",
      "sudo -D /x git push",
      "sudo -i git push",
      "timeout $T git push",
    ]) {
      expect(implicitPushTargets(command), command).toEqual([unreadable]);
    }
  });

  it("reads the push's options as git does", () => {
    for (const command of [
      "git push --repo=origin",
      "git push --repo origin",
      "git push --repo origin HEAD",
      "git push --repo origin @",
      "git push --tags origin HEAD",
      "git push --recurse-submodules check origin",
      "git push --push-o x origin",
      "git push --push-opt=x origin",
      "git push -uo x origin",
      "git push -o x origin",
      "git push -ox origin",
    ]) {
      expect(implicitPushTargets(command), command).toEqual([here]);
    }
    for (const command of [
      "git push --tags",
      "git push --tags origin",
      "git push --repo origin main",
      "git push --del origin x",
      "git push -fd origin x",
      "git push --mir origin",
    ]) {
      expect(implicitPushTargets(command), command).toEqual([]);
    }
  });

  it.each([
    "git push origin $BRANCH",
    'git push origin "$(git branch --show-current)"',
    "git push origin `whoami`",
    "cd $DIR && git push",
    "cd ~/app && git push",
    "cd && git push",
    "cd - && git push",
    "pushd app && git push",
    "(cd app && git push)",
    "git -C $REPO push",
    "GIT_DIR=$X git push",
    "git push 'unbalanced",
  ])("%s is a push it can't read", (command) => {
    expect(implicitPushTargets(command)).toEqual([unreadable]);
  });

  it("does not report a push in a command it can't read and that names no push", () => {
    expect(implicitPushTargets("echo $(date)")).toEqual([]);
    expect(implicitPushTargets("cat <<EOF\nhi\nEOF")).toEqual([]);
    expect(implicitPushTargets("diff <(ls a) <(ls b)")).toEqual([]);
  });

  it("can't read a heredoc or a process substitution in a command with a push", () => {
    expect(implicitPushTargets("cat <<EOF\nx\nEOF\ngit push")).toEqual([unreadable]);
    expect(implicitPushTargets("tee >(cat) && git push")).toEqual([unreadable]);
  });

  it("reports each push in a chain", () => {
    expect(implicitPushTargets("git push && git -C b push origin main && git -C c push")).toEqual([
      here,
      { readable: true, hints: [{ kind: "dir", path: "c" }], expectBranch: null },
    ]);
  });

  it("caps what it reads", () => {
    const long = `git push ${"x".repeat(IMPLICIT_PUSH_MAX_LENGTH)}`;
    expect(implicitPushTargets(long)).toEqual([unreadable]);
    expect(implicitPushTargets("y".repeat(IMPLICIT_PUSH_MAX_LENGTH + 1))).toEqual([]);
  });

  it("is linear on a long run of words", () => {
    const command = `git push ${"-v ".repeat(2000)}`;
    const t0 = performance.now();
    expect(implicitPushTargets(command)).toEqual([here]);
    expect(performance.now() - t0).toBeLessThan(250);
  });
});

describe("isProtectedBranch", () => {
  it.each([
    "main",
    "master",
    "trunk",
    "prod",
    "production",
    "release/1.2",
    "MAIN",
    "Release/x",
  ])("%s is protected", (name) => {
    expect(isProtectedBranch(name)).toBe(true);
  });

  it.each([
    "feature/main",
    "main2",
    "mainline",
    "release/",
    "HEAD",
    "",
    "releases/1",
  ])("%s is not", (name) => {
    expect(isProtectedBranch(name)).toBe(false);
  });
});
