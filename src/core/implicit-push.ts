// cspell:words pushd popd refspecs pushremote egrep fgrep
/**
 * A `git push` whose destination is not on the command line.
 *
 * `wt.protected-branch-push` is a regex rule over the command text, so it can only hold a push
 * that names its destination. `git push`, `git push origin` and `git push origin HEAD` push the
 * CURRENT branch, which only the repository knows. This module finds those pushes in one shell
 * command line and says where git would look for the repository; `core/git-branch.ts` reads the
 * branch from `.git/HEAD`, and `core/evaluate.ts` adds the rule's match when it is protected.
 *
 * It is NOT a shell parser. It reads plain words, quotes, redirects, the control operators, `{ }`
 * groups, `if`/`while` keywords and wrappers like `sudo` or `timeout`, and gives up
 * (`readable: false`) on anything it can't read literally: a `$` expansion, a substitution, a
 * `( )` subshell, a heredoc, `pushd`, `~`, an unbalanced quote, a push behind `bash -c`. Giving up
 * leaves the push to the regex rule, as before, and records why. Pure and bounded: no I/O, no regex
 * backtracking over the input, at most {@link IMPLICIT_PUSH_MAX_LENGTH} characters read.
 */

/** The longest command read; longer is unreadable when it mentions a push. */
export const IMPLICIT_PUSH_MAX_LENGTH = 8192;

/** The rule whose match an implicit push to a protected branch adds. */
export const PROTECTED_BRANCH_PUSH_RULE_ID = "wt.protected-branch-push";

/**
 * A step git takes to find the repository, in order: `dir` changes folder (`cd <dir>`, or
 * `git -C <dir>`), relative to the last one; `git_dir` names the git dir (`--git-dir`, `GIT_DIR=`).
 */
export type GitDirHint =
  | { readonly kind: "dir"; readonly path: string }
  | { readonly kind: "git_dir"; readonly path: string };

/**
 * A fact about the disk that rules a reading out, which only the caller can check:
 * `dir_exists`: the reading is the one where `cd <path>` failed, so a folder `<path>` (from where
 * `at` leads) rules it out; `is_branch`: the reading is the one where `git checkout <name>`
 * restored a file, so a local branch `<name>` with no file `<name>` beside it rules it out.
 */
export type ImplicitPushUnless =
  | { readonly kind: "dir_exists"; readonly at: readonly GitDirHint[]; readonly path: string }
  | { readonly kind: "is_branch"; readonly at: readonly GitDirHint[]; readonly name: string };

/**
 * One way a `git push` may push the current branch. A command that may run in several ways (a
 * `cd` or checkout that may fail, a `||`) gives one reading per way; the push is held when any
 * reading's branch is protected.
 */
export type ImplicitPush =
  | {
      readonly readable: true;
      /** Where the repository is, from the payload's `cwd`. */
      readonly hints: readonly GitDirHint[];
      /**
       * The branch a literal `git checkout` / `git switch` earlier in the command moved to; null
       * when there is none. The push is from this branch, whatever `HEAD` says before the command
       * runs.
       */
      readonly expectBranch: string | null;
      /**
       * Where that checkout ran, when its folder steps differ from the push's: it moved the push's
       * branch only if both lead to the same repository, which the caller checks.
       */
      readonly expectAt?: readonly GitDirHint[];
      /** Facts that rule this reading out (see {@link ImplicitPushUnless}). */
      readonly unless?: readonly ImplicitPushUnless[];
    }
  | { readonly readable: false };

/** The protected branch names, as the rule writes them: any case. */
const PROTECTED = /^(?:main|master|trunk|prod|production|release\/[\w./-]{1,99})$/i;

/** Whether `name` is a protected branch (`main`, `master`, `trunk`, `prod`, `production`, `release/…`). */
export function isProtectedBranch(name: string): boolean {
  return PROTECTED.test(name);
}

/** A push-shaped mention, for a command the reader gave up on: `git` then `push` in one segment. */
const MENTIONS_PUSH = /\bgit(?:\.exe)?\s[^\n;&|]*\bpush\b/;

interface Word {
  /** Unquoted value. */
  readonly value: string;
  /** No `$`, `~` at the start, glob or other expansion: the value is what the shell passes. */
  readonly literal: boolean;
}

interface Segment {
  readonly words: Word[];
  /** The operator after it: `&&`, `||`, `;` (also a newline), `|`, `&`, or "" at the end. */
  readonly next: string;
}

class Unreadable extends Error {}

/** Split `command` into segments of words. Throws {@link Unreadable} on what it can't read. */
function segmentsOf(command: string): Segment[] {
  const segments: Segment[] = [];
  let words: Word[] = [];
  let value = "";
  let literal = true;
  let inWord = false;
  // The next word is a redirect's target (`> out`, `2>&1`): it is not an argument.
  let dropNext = false;
  const endWord = (): void => {
    if (inWord) {
      if (dropNext) dropNext = false;
      else words.push({ value, literal });
    }
    value = "";
    literal = true;
    inWord = false;
  };
  const endSegment = (op: string): void => {
    endWord();
    dropNext = false;
    segments.push({ words, next: op });
    words = [];
  };
  let i = 0;
  const n = command.length;
  while (i < n) {
    const ch = command[i] as string;
    if (ch === "\\") {
      if (i + 1 >= n) throw new Unreadable();
      const nx = command[i + 1] as string;
      if (nx === "\n") {
        i += 2; // a line continuation
        continue;
      }
      value += nx;
      inWord = true;
      i += 2;
      continue;
    }
    if (ch === "'") {
      const close = command.indexOf("'", i + 1);
      if (close < 0) throw new Unreadable();
      value += command.slice(i + 1, close);
      inWord = true;
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      for (;;) {
        if (j >= n) throw new Unreadable();
        const c = command[j] as string;
        if (c === '"') break;
        if (c === "$" || c === "`") literal = false;
        if (c === "\\" && j + 1 < n && '"\\$`\n'.includes(command[j + 1] as string)) {
          if (command[j + 1] !== "\n") value += command[j + 1];
          j += 2;
          continue;
        }
        value += c;
        j += 1;
      }
      inWord = true;
      i = j + 1;
      continue;
    }
    if (ch === "<" || ch === ">" || (ch === "&" && command[i + 1] === ">")) {
      // A redirect (`> out`, `2>&1`, `&> log`, `< in`): its operator and target are skipped and
      // the command read on. A heredoc or a process substitution is not read.
      const nx = command[i + 1];
      if ((ch === "<" && nx === "<") || nx === "(") throw new Unreadable();
      // Digits written against the operator (`2>`) are its file descriptor, not an argument.
      if (inWord && /^\d+$/.test(value)) {
        value = "";
        inWord = false;
      }
      endWord();
      i += ch === "&" ? 2 : 1;
      while (i < n && (command[i] === ">" || command[i] === "&" || command[i] === "|")) i += 1;
      dropNext = true;
      continue;
    }
    if (ch === "`" || ch === "(" || ch === ")") {
      // A substitution, subshell or group: not read here.
      throw new Unreadable();
    }
    if (ch === "$") {
      if (command[i + 1] === "(") throw new Unreadable();
      literal = false;
      value += ch;
      inWord = true;
      i += 1;
      continue;
    }
    if (ch === "#" && !inWord) {
      const eol = command.indexOf("\n", i);
      i = eol < 0 ? n : eol;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      endWord();
      i += 1;
      continue;
    }
    if (ch === "\n" || ch === ";") {
      endSegment(";");
      i += 1;
      continue;
    }
    if (ch === "&" || ch === "|") {
      const double = command[i + 1] === ch;
      endSegment(double ? ch + ch : ch);
      i += double ? 2 : 1;
      continue;
    }
    // A glob anywhere, or a `~` / brace list at the start of a word, is expanded by the shell.
    if (ch === "*" || ch === "?" || ch === "[" || (!inWord && (ch === "~" || ch === "{"))) {
      literal = false;
    }
    value += ch;
    inWord = true;
    i += 1;
  }
  endSegment("");
  return segments;
}

/** Global options of `git` that take the next word as their value. */
const GIT_OPTS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--exec-path",
  "--super-prefix",
]);

/** `git push` options that take the next word as their value. */
const PUSH_OPTS_WITH_VALUE = new Set([
  "-o",
  "--push-option",
  "--receive-pack",
  "--exec",
  "--repo",
  "--recurse-submodules",
]);

/** `git push` options after which the destination is not the current branch. */
const PUSH_EXPLICIT = new Set(["--all", "--branches", "--mirror", "--delete", "-d"]);

/**
 * Every long option of `git push`. git takes a unique prefix of one (`--push-o`), so a prefix is
 * resolved against this list; one that matches none or several is left as written.
 */
const PUSH_LONG_OPTS = [
  "--all",
  "--atomic",
  "--branches",
  "--delete",
  "--dry-run",
  "--exec",
  "--follow-tags",
  "--force",
  "--force-if-includes",
  "--force-with-lease",
  "--ipv4",
  "--ipv6",
  "--mirror",
  "--no-atomic",
  "--no-force-if-includes",
  "--no-force-with-lease",
  "--no-progress",
  "--no-recurse-submodules",
  "--no-signed",
  "--no-thin",
  "--no-verify",
  "--porcelain",
  "--progress",
  "--prune",
  "--push-option",
  "--quiet",
  "--receive-pack",
  "--recurse-submodules",
  "--repo",
  "--set-upstream",
  "--signed",
  "--tags",
  "--thin",
  "--verbose",
  "--verify",
];

/** A long option's full name: itself, or the one long option it is a unique prefix of. */
function longOption(name: string): string {
  if (PUSH_LONG_OPTS.includes(name)) return name;
  const matches = PUSH_LONG_OPTS.filter((o) => o.startsWith(name));
  return matches.length === 1 ? (matches[0] as string) : name;
}

/**
 * A refspec that means the current branch: `HEAD` or `@`, optionally forced. Any case: on a file
 * system that ignores case, `head` names `HEAD` too.
 */
const CURRENT = /^\+?(?:HEAD|@)$/i;

/** Shell words that start a command in the same shell and folder: read through. */
const KEYWORDS = new Set(["!", "{", "if", "elif", "else", "then", "do", "while", "until"]);

/**
 * Commands that run the command after them in the same folder, and their options: `value` ones
 * take the next word; `stop` ones change the folder or the shell, so the command is not read;
 * `args` is how many plain words come before the command (`timeout 60 git push`).
 */
interface Wrapper {
  readonly value?: readonly string[];
  readonly stop?: readonly string[];
  readonly args?: number;
}
const WRAPPERS = new Map<string, Wrapper>([
  ["time", { value: ["-f", "--format", "-o", "--output"] }],
  ["command", { stop: ["-v", "-V"] }],
  ["nohup", {}],
  ["exec", { value: ["-a"] }],
  ["nice", { value: ["-n", "--adjustment"] }],
  ["timeout", { value: ["-s", "--signal", "-k", "--kill-after"], args: 1 }],
  ["env", { value: ["-u", "--unset"], stop: ["-C", "--chdir", "-S", "--split-string"] }],
  [
    "sudo",
    {
      value: ["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C"]
        .concat(["--close-from", "-r", "--role", "-t", "--type", "-U", "--other-user"])
        .concat(["-T", "--command-timeout", "-R", "--chroot"]),
      stop: ["-D", "--chdir", "-i", "--login", "-s", "--shell", "-e", "--edit"],
    },
  ],
]);

/** The `git` program, by name or by path. */
const GIT_PROGRAM = /^(?:.*\/)?git(?:\.exe)?$/;

/** Wrappers that run the command in this shell, so a `cd` behind them still moves it. */
const IN_SHELL = new Set(["command", "time", "builtin"]);

/** Variables that say where the repository is, or how git is configured. */
const GIT_ENV = /^(?:GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_CONFIG\w*)(?:=|$)/;

/**
 * Commands that only print, search for or send their words, so a push named in them is text, not
 * a push: `echo "never run git push"`, `grep -rn 'git push' docs/`, `curl --data "…"`. Only when
 * their output goes nowhere else: piped on, it may reach a shell.
 */
const INERT = new Set(["echo", "printf", "grep", "egrep", "fgrep", "rg", "curl", "wget"]);

/** Commands that set a shell variable for the rest of the command. */
const SETTERS = new Set(["export", "declare", "typeset", "readonly", "local", "unset"]);

/**
 * A `-c` setting that changes where a push goes: `push.default`, `remote.<name>.push`,
 * `branch.<name>.merge` or `.remote`.
 */
const PUSH_CONFIG = /^(?:push\.default|remote\..*\.push|branch\..*\.(?:merge|remote|pushremote))=/i;

/**
 * Where the command starts after a wrapper's options and plain words, from `i` (the word after the
 * wrapper); -1 when it changes the folder or the shell, or can't be read.
 */
function afterWrapper(wrapper: Wrapper, words: readonly Word[], i: number): number {
  let at = i;
  for (;;) {
    const w = words[at];
    if (!w) return -1;
    if (!w.literal) return -1;
    if (w.value === "--") {
      at += 1;
      break;
    }
    if (!w.value.startsWith("-") || w.value === "-") break;
    if (!w.value.startsWith("--")) {
      // Short options, bundled or with the value attached (`-nu ci`, `-C../x`): one that takes a
      // value takes the rest of the word, or the next word when it is last.
      const word = w.value;
      for (let k = 1; k < word.length; k += 1) {
        const opt = `-${word[k]}`;
        if (wrapper.stop?.includes(opt)) return -1;
        if (wrapper.value?.includes(opt)) {
          at += k === word.length - 1 ? 1 : 0;
          break;
        }
      }
      at += 1;
      continue;
    }
    const eq = w.value.indexOf("=");
    const name = eq < 0 ? w.value : w.value.slice(0, eq);
    if (wrapper.stop?.includes(name)) return -1;
    at += eq < 0 && wrapper.value?.includes(name) ? 2 : 1;
  }
  for (let n = 0; n < (wrapper.args ?? 0); n += 1) {
    if (!words[at]?.literal) return -1;
    at += 1;
  }
  return at;
}

/** Where a segment's command starts, and what came before it. */
interface Start {
  /** The command word's index; past the end for a segment of assignments only. */
  readonly index: number;
  /** An odd number of `!`: the command's status is turned over. */
  readonly bang: boolean;
  /** A wrapper that runs the command as its own process (`sudo`, `env`): a `cd` there stays there. */
  readonly external: boolean;
  /** `GIT_DIR=` before the command. */
  readonly hints: readonly GitDirHint[];
  /** Every word that names the repository is literal. */
  readonly literal: boolean;
  /** `GIT_CONFIG_*=` before the command: git's settings, and so the push's destination, change. */
  readonly configured: boolean;
}

/** Skip a segment's assignments, keywords and wrappers; null when a wrapper can't be read past. */
function commandStart(words: readonly Word[]): Start | null {
  let i = 0;
  let bang = false;
  let external = false;
  let literal = true;
  let configured = false;
  const hints: GitDirHint[] = [];
  for (;;) {
    // Leading `NAME=value` assignments; `GIT_DIR` names the git dir.
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test((words[i] as Word).value)) {
      const w = words[i] as Word;
      if (w.value.startsWith("GIT_DIR=")) {
        if (!w.literal) literal = false;
        hints.push({ kind: "git_dir", path: w.value.slice("GIT_DIR=".length) });
      }
      if (w.value.startsWith("GIT_CONFIG")) configured = true;
      i += 1;
    }
    const w = words[i];
    // A lone `{` opens a group; the reader marks a word starting with `{` as a brace list.
    if (!w || !(w.literal || w.value === "{")) break;
    if (KEYWORDS.has(w.value)) {
      if (w.value === "!") bang = !bang;
      i += 1;
      continue;
    }
    if (w.value === "builtin") {
      i += 1;
      continue;
    }
    const wrapper = WRAPPERS.get(w.value);
    if (!wrapper) break;
    if (!IN_SHELL.has(w.value)) external = true;
    i = afterWrapper(wrapper, words, i + 1);
    if (i < 0) return null;
  }
  return { index: i, bang, external, hints, literal, configured };
}

interface Git {
  readonly hints: GitDirHint[];
  /** The word after the global options; undefined when there is none. */
  readonly sub: Word | undefined;
  readonly args: readonly Word[];
  /** Every word that names the repository or the subcommand is literal, and no `-c` moves a push. */
  readonly literal: boolean;
}

/** Read `<global options> <subcommand> <args>` after the `git` at `start.index`. */
function gitOf(words: readonly Word[], start: Start): Git {
  let i = start.index + 1;
  const hints: GitDirHint[] = [...start.hints];
  let literal = start.literal && !start.configured;
  while (i < words.length) {
    const w = words[i] as Word;
    if (!w.value.startsWith("-")) break;
    const eq = w.value.indexOf("=");
    const name = eq < 0 ? w.value : w.value.slice(0, eq);
    let optValue: Word | undefined;
    if (eq >= 0) {
      optValue = { value: w.value.slice(eq + 1), literal: w.literal };
      i += 1;
    } else if (GIT_OPTS_WITH_VALUE.has(name)) {
      optValue = words[i + 1];
      i += 2;
    } else {
      i += 1;
    }
    if (name === "-c" || name === "--config-env") {
      if (!optValue?.literal || PUSH_CONFIG.test(optValue.value)) literal = false;
      continue;
    }
    if (name === "-C" || name === "--git-dir") {
      if (!optValue?.literal) {
        literal = false;
        continue;
      }
      if (name === "-C") {
        if (optValue.value !== "") hints.push({ kind: "dir", path: optValue.value });
      } else {
        hints.push({ kind: "git_dir", path: optValue.value });
      }
    }
  }
  const sub = words[i];
  if (sub && !sub.literal) literal = false;
  return { hints, sub, args: words.slice(i + 1), literal };
}

/** Whether a `git push`'s arguments leave the destination to the current branch. */
function pushIsImplicit(args: readonly Word[]): "implicit" | "explicit" | "unreadable" {
  const positional: Word[] = [];
  let i = 0;
  let options = true;
  // `--repo <remote>` names the remote, so every positional word is a refspec.
  let repo = false;
  // `--tags` pushes the tags in place of the current branch only when no refspec is given.
  let tags = false;
  while (i < args.length) {
    const w = args[i] as Word;
    if (options && w.value === "--") {
      options = false;
      i += 1;
      continue;
    }
    if (options && w.value.startsWith("-") && w.value !== "-") {
      const eq = w.value.indexOf("=");
      const written = eq < 0 ? w.value : w.value.slice(0, eq);
      if (/^-[A-Za-z]{2,}$/.test(written)) {
        // A bundle of short options (`-uo x`): `-d` deletes; `-o` takes the rest or the next word.
        const o = written.indexOf("o");
        const d = written.indexOf("d");
        if (d > 0 && (o < 0 || d < o)) return "explicit";
        i += o === written.length - 1 ? 2 : 1;
        continue;
      }
      const name = written.startsWith("--") ? longOption(written) : written;
      if (PUSH_EXPLICIT.has(name)) return "explicit";
      if (name === "--repo") repo = true;
      if (name === "--tags") tags = true;
      i += eq < 0 && PUSH_OPTS_WITH_VALUE.has(name) ? 2 : 1;
      continue;
    }
    positional.push(w);
    i += 1;
  }
  if (positional.some((w) => !w.literal)) return "unreadable";
  const refspecs = repo ? positional : positional.slice(1);
  if (tags && refspecs.length === 0) return "explicit";
  return refspecs.every((w) => CURRENT.test(w.value)) ? "implicit" : "explicit";
}

/** A checkout's move: the branch, and whether the word is surely a branch rather than a file. */
interface Move {
  readonly branch: string;
  readonly sure: boolean;
}

/**
 * The branch a `git checkout` / `git switch` moves to; "none" when it moves no branch (it
 * restores the paths after `--`); null when it can't be told. A plain `git checkout <word>` may
 * restore a file named `<word>` instead, so its move is not sure.
 */
function movedTo(sub: string, args: readonly Word[]): Move | "none" | null {
  if (args.some((w) => !w.literal)) return null;
  const values = args.map((w) => w.value);
  const create = sub === "switch" ? ["-c", "-C", "--create", "--force-create"] : ["-b", "-B"];
  for (let i = 0; i < values.length; i += 1) {
    if (create.includes(values[i] as string)) {
      const branch = values[i + 1];
      return branch === undefined ? null : { branch, sure: true };
    }
  }
  const dashes = values.indexOf("--");
  const before = (dashes >= 0 ? values.slice(0, dashes) : values).filter((v) => !v.startsWith("-"));
  if (dashes >= 0) {
    // `<tree-ish> -- <paths>` restores the paths and moves nothing; `<branch> --` moves.
    if (values.length > dashes + 1) return "none";
    return before.length === 1 ? { branch: before[0] as string, sure: true } : null;
  }
  // `<tree-ish> <paths>` restores the paths too.
  if (before.length >= 2) return "none";
  if (before.length === 0) return null;
  const name = before[0] as string;
  // `--track <remote>/<branch>` creates and moves to the local `<branch>`.
  const track = values.some((v) => v === "-t" || v === "--track" || v.startsWith("--track="));
  if (track)
    return { branch: name.includes("/") ? name.slice(name.indexOf("/") + 1) : name, sure: true };
  return { branch: name, sure: sub === "switch" };
}

/**
 * One way the shell may be when it reaches a segment: the folder steps and branch move so far,
 * the facts that would rule this way out, and whether the last command succeeded.
 */
interface ShellState {
  readonly dirs: readonly GitDirHint[];
  readonly moved: { readonly at: readonly GitDirHint[]; readonly branch: string } | null;
  readonly unless: readonly ImplicitPushUnless[];
  readonly ok: boolean;
}

/** The most ways kept at once; past this the command is not followed. */
const MAX_STATES = 32;

/** The ways, without repeats. */
function distinct<T>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = JSON.stringify(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Every way a `git push` in `command` may push the current branch, in order. Empty when there is
 * none. A push the reader can't follow is `{ readable: false }`, so the caller can record that it
 * could not tell; a command it can't read at all yields one such entry when it mentions a push.
 *
 * It follows the command as the shell would, keeping each way it may go: every `cd` and checkout
 * may succeed or fail, and `&&`, `||`, `then`, `do` and `!` decide which ways reach a push. A
 * `cd` in a pipeline or the background stays there; `exit` ends the ways that reach it.
 */
export function implicitPushTargets(command: string): ImplicitPush[] {
  if (command.length > IMPLICIT_PUSH_MAX_LENGTH) {
    return MENTIONS_PUSH.test(command.slice(0, IMPLICIT_PUSH_MAX_LENGTH))
      ? [{ readable: false }]
      : [];
  }
  let segments: Segment[];
  try {
    segments = segmentsOf(command);
  } catch (err) {
    if (!(err instanceof Unreadable)) throw err;
    return MENTIONS_PUSH.test(command) ? [{ readable: false }] : [];
  }
  const out: ImplicitPush[] = [];
  let states: ShellState[] = [{ dirs: [], moved: null, unless: [], ok: true }];
  // Set once a step can't be followed: every push after it is unreadable.
  let lost = false;
  let prevNext = "";
  // The keyword of the last condition, so `do` after `until` runs when it failed.
  let condition = "";
  for (const seg of segments) {
    const op = prevNext;
    prevNext = seg.next;
    const words = seg.words;
    const first = words[0];
    if (!first) continue;
    const keyword = first.literal ? first.value : "";
    // The operator the segment runs under: `then` / `do` only when the condition succeeded.
    let runsOn = op;
    if (keyword === "then" || keyword === "do") runsOn = condition === "until" ? "||" : "&&";
    else if (keyword === "else" || keyword === "elif") runsOn = ";";
    if (keyword === "if" || keyword === "elif" || keyword === "while" || keyword === "until") {
      condition = keyword;
    }
    // A segment in a pipeline or in the background runs in a subshell: its `cd` doesn't stay.
    const subshell = seg.next === "|" || seg.next === "&" || op === "|";
    const runs = (st: ShellState): boolean =>
      runsOn === "&&" ? st.ok : runsOn === "||" ? !st.ok : true;
    const text = words.map((w) => w.value).join(" ");

    // What running the segment does to one way: by default, it succeeds or fails.
    let effect = (st: ShellState): ShellState[] => [
      { ...st, ok: true },
      { ...st, ok: false },
    ];
    const start = commandStart(words);
    const cmd = start === null ? undefined : words[start.index];
    const name = cmd?.literal ? cmd.value : undefined;
    if (start === null) {
      if (MENTIONS_PUSH.test(text)) out.push({ readable: false });
    } else if (start.index >= words.length) {
      // Assignments only: one that moves the repository or git's settings can't be followed.
      if (words.some((w) => GIT_ENV.test(w.value))) lost = true;
    } else if (name !== undefined && SETTERS.has(name)) {
      if (words.slice(start.index + 1).some((w) => GIT_ENV.test(w.value))) lost = true;
    } else if (name === "cd") {
      const target = words[start.index + 1];
      const plain = target?.literal && target.value !== "-" && !target.value.startsWith("-");
      if (start.external || !plain || words.length !== start.index + 2) {
        lost = true;
      } else if (!subshell) {
        const path = target.value;
        effect = (st) => [
          { ...st, dirs: [...st.dirs, { kind: "dir", path }], ok: true },
          { ...st, unless: [...st.unless, { kind: "dir_exists", at: st.dirs, path }], ok: false },
        ];
      }
    } else if (name === "pushd" || name === "popd") {
      lost = true;
    } else if ((name === "exit" || name === "return") && !subshell) {
      effect = () => [];
    } else if (name !== undefined && GIT_PROGRAM.test(name)) {
      const git = gitOf(words, start);
      const sub = git.sub?.value;
      if (git.sub !== undefined && !git.sub.literal) {
        if (MENTIONS_PUSH.test(text)) out.push({ readable: false });
      } else if (sub === "checkout" || sub === "switch") {
        // A checkout changes the repository, so one in a subshell still counts.
        const move = git.literal ? movedTo(sub, git.args) : null;
        if (move === null) {
          lost = true;
        } else if (move !== "none") {
          const { branch, sure } = move;
          effect = (st) => {
            const at = [...st.dirs, ...git.hints];
            const moved = { ...st, moved: { at, branch }, ok: true };
            const failed = { ...st, ok: false };
            if (sure) return [moved, failed];
            const restored = {
              ...st,
              unless: [...st.unless, { kind: "is_branch" as const, at, name: branch }],
              ok: true,
            };
            return [moved, restored, failed];
          };
        }
      } else if (sub === "push") {
        const kind = pushIsImplicit(git.args);
        if (kind !== "explicit") {
          if (kind === "unreadable" || lost || !git.literal) {
            out.push({ readable: false });
          } else {
            for (const st of states) {
              if (!runs(st)) continue;
              const hints = [...st.dirs, ...git.hints];
              const reading: {
                readable: true;
                hints: GitDirHint[];
                expectBranch: string | null;
                expectAt?: readonly GitDirHint[];
                unless?: readonly ImplicitPushUnless[];
              } = { readable: true, hints, expectBranch: st.moved?.branch ?? null };
              if (st.moved && JSON.stringify(st.moved.at) !== JSON.stringify(hints)) {
                reading.expectAt = st.moved.at;
              }
              if (st.unless.length > 0) reading.unless = st.unless;
              out.push(reading);
            }
          }
        }
      }
    } else if (MENTIONS_PUSH.test(text) && !(INERT.has(name ?? "") && seg.next !== "|")) {
      // A push behind a command the reader doesn't know (`eval`, `doas`, `bash -c`): said.
      out.push({ readable: false });
    }

    const next: ShellState[] = [];
    for (const st of states) {
      if (!runs(st)) {
        next.push(st);
        continue;
      }
      for (const after of effect(st)) next.push(start?.bang ? { ...after, ok: !after.ok } : after);
    }
    states = distinct(next);
    if (states.length > MAX_STATES) {
      lost = true;
      states = states.slice(0, MAX_STATES);
    }
  }
  return distinct(out);
}
