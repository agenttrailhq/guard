// cspell:words unrotated
/**
 * Reading `~/.agenttrail/guard/events.jsonl` for `status`.
 *
 * The writer is `core/events.ts`. Every command in this file was scrubbed BEFORE it
 * was written, which is why nothing here scrubs again: `scrubText` is not idempotent,
 * and a second pass mangles 11 of the 14 placeholder kinds. `events.test.ts` holds the
 * end-to-end property instead: six secret shapes through the real recorder, `runStatus`
 * over the result, each raw secret absent from stdout.
 *
 * TOLERANT BY DESIGN. The file is append-only from a process that can be killed
 * mid-write, so a truncated final line is normal, not corruption. Every parse failure
 * skips one line and continues; nothing here throws. `status` failing because the log
 * has a bad byte would be a worse bug than the bad byte.
 */

import {
  NOT_CHECKED_ANSWERS,
  NOT_CHECKED_CAUSES,
  type NotCheckedAnswer,
  type NotCheckedCause,
} from "./events.js";

/** One recorded decision, as written to `events.jsonl`. */
export interface DecisionRecord {
  readonly ts: string;
  readonly tool: string;
  readonly decision: string;
  readonly ruleId: string;
  readonly command: string;
  /** The app that sent the call: `claude` or `cursor`. */
  readonly agent: string;
}

/** The rule that fired most often, with a representative command shape. */
export interface FrequentMatch {
  readonly ruleId: string;
  readonly count: number;
  /** The most common command recorded for this rule — scrubbed at WRITE time. */
  readonly command: string;
}

function readString(rec: Record<string, unknown>, key: string): string | undefined {
  const v = rec[key];
  return typeof v === "string" ? v : undefined;
}

/**
 * Parse the log. Never throws; unparseable lines are skipped, and so is a line without a
 * string `ruleId`, `decision` or `agent`.
 *
 * The LAST `limit` decisions, oldest first. Lines that are not decisions do not count towards
 * it, so a run of them cannot push decisions out of view. The log's size cap bounds the read.
 */
export function parseDecisionLog(text: string | undefined, limit = 500): DecisionRecord[] {
  if (text === undefined) return [];
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  const out: DecisionRecord[] = [];
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i -= 1) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[i] as string);
    } catch {
      continue; // a truncated tail line is expected, not an error
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const rec = parsed as Record<string, unknown>;
    const ruleId = readString(rec, "ruleId");
    const decision = readString(rec, "decision");
    const agent = readString(rec, "agent");
    if (ruleId === undefined || decision === undefined || agent === undefined) continue;
    out.push({
      ts: readString(rec, "ts") ?? "",
      tool: readString(rec, "tool") ?? "",
      decision,
      ruleId,
      command: readString(rec, "command") ?? "",
      agent,
    });
  }
  return out.reverse();
}

/** Every answer and cause pair `core/events.ts` can write. */
const NOT_CHECKED_KEYS: ReadonlySet<string> = new Set(
  NOT_CHECKED_ANSWERS.flatMap((answer) => NOT_CHECKED_CAUSES.map((cause) => `${answer} ${cause}`)),
);

/** One app's checks that did not finish. */
export interface UnfinishedChecks {
  /** One entry per answer and cause seen, in the order `core/events.ts` lists them. */
  readonly counts: readonly {
    readonly answer: NotCheckedAnswer;
    readonly cause: NotCheckedCause;
    readonly count: number;
  }[];
  /** The newest one's time, in milliseconds. */
  readonly newest: number;
}

/**
 * The checks of `agent`'s calls that did not finish in the last `windowMs`, or `undefined` when
 * there are none. Counts hook runs: an app can run the hook twice for one action. Never throws.
 */
export function unfinishedChecks(
  text: string | undefined,
  agent: string,
  nowMs: number,
  windowMs: number,
): UnfinishedChecks | undefined {
  const seen = new Map<string, number>();
  let newest = Number.NEGATIVE_INFINITY;
  for (const line of (text ?? "").split("\n")) {
    if (!line.includes("not-checked")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const rec = parsed as Record<string, unknown>;
    if (rec.event !== "not-checked" || rec.agent !== agent) continue;
    const at = Date.parse(readString(rec, "ts") ?? "");
    if (!(at <= nowMs && nowMs - at <= windowMs)) continue;
    const key = `${readString(rec, "answer")} ${readString(rec, "cause")}`;
    if (!NOT_CHECKED_KEYS.has(key)) continue;
    seen.set(key, (seen.get(key) ?? 0) + 1);
    newest = Math.max(newest, at);
  }
  const counts = NOT_CHECKED_ANSWERS.flatMap((answer) =>
    NOT_CHECKED_CAUSES.flatMap((cause) => {
      const count = seen.get(`${answer} ${cause}`);
      return count === undefined ? [] : [{ answer, cause, count }];
    }),
  );
  return counts.length === 0 ? undefined : { counts, newest };
}

/**
 * The rule that fired most often, or `undefined` when nothing has.
 *
 * `warn`-level matches count: a rule that warns forty times a day is exactly as
 * annoying as one that blocks, and the allowlist is the pressure valve for both.
 *
 * Ties break on the id, so repeated runs over the same log print the same rule — a
 * "most frequent match" that shuffles between runs reads as a bug.
 */
export function mostFrequentMatch(records: readonly DecisionRecord[]): FrequentMatch | undefined {
  const byRule = new Map<string, Map<string, number>>();
  const totals = new Map<string, number>();

  for (const r of records) {
    totals.set(r.ruleId, (totals.get(r.ruleId) ?? 0) + 1);
    const commands = byRule.get(r.ruleId) ?? new Map<string, number>();
    commands.set(r.command, (commands.get(r.command) ?? 0) + 1);
    byRule.set(r.ruleId, commands);
  }
  if (totals.size === 0) return undefined;

  let bestRule = "";
  let bestCount = -1;
  for (const [ruleId, count] of [...totals.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (count > bestCount) {
      bestRule = ruleId;
      bestCount = count;
    }
  }

  let bestCommand = "";
  let bestCommandCount = -1;
  for (const [command, count] of byRule.get(bestRule) ?? []) {
    if (count > bestCommandCount) {
      bestCommand = command;
      bestCommandCount = count;
    }
  }

  return { ruleId: bestRule, count: bestCount, command: bestCommand };
}

/**
 * How many projects guard stood down in because AgentTrail OS enforces there, counted as the
 * distinct `project` hashes on `stepped-aside` lines in the last `windowMs` (default 30 days,
 * the log's own age bound). Never throws.
 */
export function steppedAsideProjects(
  text: string | undefined,
  nowMs: number,
  windowMs = 30 * 24 * 60 * 60 * 1000,
): number {
  if (text === undefined) return 0;
  const projects = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.includes("stepped-aside")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const rec = parsed as Record<string, unknown>;
    if (rec.event !== "stepped-aside" || typeof rec.project !== "string") continue;
    const ms = typeof rec.ts === "string" ? Date.parse(rec.ts) : Number.NaN;
    if (!Number.isFinite(ms) || nowMs - ms > windowMs) continue;
    projects.add(rec.project);
  }
  return projects.size;
}
