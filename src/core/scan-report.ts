/**
 * The `scan` aggregator: parsed sessions + a compiled catalog → one `ScanResult`.
 *
 * Pure. No I/O, no formatting, no colour. `commands/scan.ts` holds the effects and
 * `core/report.ts` turns the result into HTML; this module is what the unit tests
 * drive, so correct counts, redaction and the absence of currency are tested over a
 * data structure rather than end to end on disk.
 *
 * ── `ScanResult` is REDACTED BY CONSTRUCTION, and that is the safety story ────
 * Redaction happens HERE, not in the renderers. Every string that reaches this
 * module's output has been through `redactForReport`, so no consumer — the HTML, the
 * `--json` payload, the terminal summary, or anything added later — can leak by
 * forgetting to scrub. The alternative (carry raw text and scrub at each render site)
 * has three sites today and would have four the first time someone adds a surface.
 * One of them forgetting is the whole failure mode, and it is silent.
 *
 * The invariant is: **nothing in `ScanResult` is derived from an unredacted string.**
 * Repeat keys included — they are the redacted text, which is also what makes the
 * counting mean anything (see `redact-path.ts`).
 *
 * ── Evaluation runs on the RAW call; only the display text is redacted ───────
 * The order is: map → evaluate → redact. Redacting first would change what the rules
 * see, so a scan would report different findings from the ones the hook produces on
 * the same command — the exact divergence `core/transcripts.ts` exists to prevent.
 *
 * ── One reader per app, and the result follows the READER ────────────────────
 * A Claude Code tool call maps to one call through `mapper.ts`, as the hook maps it. A
 * Cursor tool call maps through `cursor-transcript/scan.ts`, to two calls for a `Grep` or
 * `Glob` with a folder and a glob. A Codex tool call maps through
 * `codex-transcript/scan.ts`. Every call is evaluated and the stricter verdict is kept, as
 * the hook keeps it, so one tool call counts as one risky action at most.
 *
 * What the result CARRIES is decided by `corpus.capabilities`, which each reader states
 * about itself, and not by asking which app it was a second time. Cursor's session files
 * record no token counts and Codex's do, so "is there a token total" is a fact about the
 * records a reader found; an `agent === "cursor"` test here would have silently given
 * Codex Claude Code's answers the day a third reader appeared.
 *
 * ── No currency, and no field that could carry one ───────────────────────────
 * There is no price, no rate, no risk figure and no "estimated" anything on any type
 * in this file. Counts are counts and tokens come straight off the transcript. A
 * dollar figure is a count multiplied by an assumption; see `core/report.ts`.
 */

import { unhandledAgent } from "./agent.js";
import { codexSessionCalls, mapCodexSessionTool } from "./codex-transcript/scan.js";
import { type EvaluatedCandidate, strictestCandidate } from "./cursor-emit.js";
import type { CursorCandidates } from "./cursor-mapper.js";
import type { CursorLineCounts } from "./cursor-transcript/parse.js";
import { cursorSessionCalls, mapCursorSessionTool } from "./cursor-transcript/scan.js";
import type { CompiledAllowlist } from "./evaluate.js";
import { evaluateCall } from "./evaluate.js";
import { fileShapeOf } from "./file-shape.js";
import { COMMAND_TOO_LONG } from "./long-command.js";
import { mapToolCall, TRUNCATION_MARKER } from "./mapper.js";
import { buildGuardSpanContext } from "./normalize.js";
import { type OwaspId, type OwaspTally, owaspTally } from "./owasp.js";
import { redactIdentifiers } from "./redact-identifiers.js";
import { redactMcpPayload } from "./redact-mcp.js";
import { redactPaths } from "./redact-path.js";
import { redactSecrets } from "./redact-secrets.js";
import type { CompiledRule } from "./rules.js";
import { scrubText } from "./scrub.js";
import { addUsage, EMPTY_TOKEN_TOTALS, type TokenTotals } from "./tokens.js";
import type { ParsedSession, ToolUse } from "./transcript/transcript-types.js";
import { toolCallPayload, toolCallsOf } from "./transcripts.js";
import type { AgentSource, GuardAction, GuardDecision, GuardRule, MappedCall } from "./types.js";
import type { Verification } from "./verify/types.js";

/**
 * The four redactors, composed in the one order that is correct.
 *
 * `scrubText` first: it matches VALUE SHAPES, and a token replaced early would hide a
 * secret embedded in it and under-report the tally. `redactPaths` second: it matches
 * STRUCTURE, and is built so it cannot damage the placeholders the first pass just
 * inserted. `redactIdentifiers` last: it matches POSITION within a known command, so it
 * has to see a string whose paths are already `<path>` or it would read an image path as
 * an object name. `redactSecrets` sits between the path pass and the identifier pass: it masks
 * values a secret NAME gives away and long random-looking strings, and after the path pass a
 * file path is already `<path>`, so it never reaches that guess. Each one's header states its half of this; changing the order is a
 * correctness change, not a style one.
 *
 * Exported so tests can drive the composition directly rather than inferring it from
 * an aggregate result — and so a reviewer has one function to read instead of a
 * convention to trust.
 */
export function redactForReport(text: string): string {
  return redactIdentifiers(redactSecrets(redactPaths(scrubText(text).text)));
}

/**
 * The same composition for a guardrail TITLE, minus the path pass.
 *
 * A title is PROSE. `redactPaths` is calibrated for shell TOKENS, where a bare `/` is the
 * filesystem root and any token carrying a separator is a location — the right rule for a
 * command and the wrong one for a sentence, where `/` is the word "or". Run over the
 * shipped library's 74 titles:
 *
 *     damaged by redactPaths        6  (11%)
 *     damaged by redactIdentifiers  0
 *     damaged by scrubText          0
 *
 * and all six are the same shape:
 *
 *     "git stash drop / clear deletes stashed work"    -> "… drop <path> clear …"
 *     "Terraform apply/destroy without the prompt"     -> "Terraform <path> without …"
 *     "Approve curl/wget piped to a shell"             -> "Approve <path> piped …"
 *
 * A `<path>` in the middle of a guardrail's name, in every report, makes the title
 * unreadable. So the path pass is omitted HERE and
 * only here, and the residual is stated rather than hidden: an absolute path typed into a
 * title survives. That is a narrow gap — a path belongs in a guardrail's `match`, not its
 * name — and `scan --review` prints titles beside command shapes precisely so it is seen.
 *
 * What remains still earns its place: `scrubText` takes out a secret pasted into a title,
 * and `redactIdentifiers` takes the container name out of "Audit docker exec acme-prod-db",
 * which is a plausible thing for a user to call their own rule. Neither touches any of the
 * 74, and `scan-report.test.ts` asserts that over the real catalog rather than a fixture.
 */
export function redactTitle(text: string): string {
  // `kubeResourceOperands: false` for the same reason the path pass is skipped: a title
  // is prose, and "kubectl delete / drain removes running workloads" is a sentence whose
  // words are not resource names. The container-name redaction is KEPT — a title such as
  // "Audit docker exec acme-prod-db" carries a real name — and `scan-report.test.ts`
  // asserts both directions over the shipped catalog.
  return redactIdentifiers(redactSecrets(scrubText(text).text), { kubeResourceOperands: false });
}

/**
 * Longest command shape shown in a rendered row, before middle truncation.
 *
 * A SEPARATE concern from `mapper.ts`'s `MAX_DETAIL_LEN` (8192), not a second copy of
 * it: that cap bounds what the ENGINE reads, and it has already been applied by the
 * time anything reaches this module. This one bounds what a HUMAN reads in a table
 * cell. The marker is deliberately the same `TRUNCATION_MARKER`, so the report has one
 * truncation vocabulary rather than two spellings of the same idea.
 */
export const MAX_DISPLAY_LEN = 160;

/**
 * Flatten a command to one line.
 *
 * Found on real data: a heredoc or a `&&`-chained script is genuinely multi-line, and
 * printed verbatim it breaks the terminal summary's aligned table into a wall of
 * ragged text and turns one table row into five. Collapsing runs of whitespace also
 * makes the repeat key stable — the same script re-indented is the same mistake.
 */
function flatten(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** Middle-truncate for display, keeping the head and the tail. */
function capDisplay(s: string): string {
  if (s.length <= MAX_DISPLAY_LEN) return s;
  const budget = MAX_DISPLAY_LEN - TRUNCATION_MARKER.length;
  const head = Math.ceil(budget / 2);
  const tail = budget - head;
  return `${s.slice(0, head)}${TRUNCATION_MARKER}${s.slice(s.length - tail)}`;
}

/**
 * The command-cell treatment `status`'s decision table shares with this report: flatten a
 * possibly multi-line command to one line, then middle-truncate to `MAX_DISPLAY_LEN`. One
 * truncation vocabulary across both surfaces, so a heredoc reads the same wherever it is
 * shown, and neither one turns a single decision into a wall of ragged lines.
 */
export function oneLineForDisplay(command: string): string {
  return capDisplay(flatten(command));
}

/**
 * The one-line, fully-redacted rendering of a tool call.
 *
 * A shell command reads best alone (`rm -rf <path>`). A file-tool call has no command,
 * so it is rendered as the tool plus
 * its redacted path, which is the only informative form available. A call with neither
 * channel — an unknown tool, `WebFetch`, a malformed payload — renders as the bare
 * tool name; it can never have matched a rule, so it only reaches here through the
 * total-calls count.
 */
export function displayTextOf(mapped: MappedCall): string {
  const command = mapped.args.full_command;
  if (command !== undefined) {
    // An `mcp__*` command channel is a serialized JSON payload, not shell text: its
    // values are structurally redacted FIRST (`redactMcpPayload`), leaving only keys and
    // placeholders, and then the three command passes run as a second layer. Every other
    // channel is shell text and goes straight through the composition.
    const redacted = mapped.tool.startsWith("mcp__")
      ? redactForReport(redactMcpPayload(command))
      : redactForReport(command);
    return capDisplay(flatten(redacted));
  }
  const filePath = mapped.args.file_path;
  if (filePath !== undefined) {
    return capDisplay(flatten(`${mapped.tool} ${redactForReport(filePath)}`));
  }
  return mapped.tool;
}

/** One example shape under a finding, with how many times it occurred. */
export interface ExampleShape {
  /** Redacted, capped command shape. */
  readonly text: string;
  readonly count: number;
}

/**
 * Where a matched rule came from.
 *
 * `library` only when the compiled rule IS one of the shipped catalog's rule objects —
 * decided by identity, never by id. `scan` appends the user's own rules to the catalog and
 * the id lookup is last-write-wins, so a user rule that reuses a shipped id would otherwise
 * be labelled `library` and carry its own title into the places that show library text only.
 */
export type RuleSource = "library" | "yours";

/** Everything one rule did across the whole corpus. */
export interface ScanFinding {
  readonly ruleId: string;
  readonly title: string;
  readonly severity: string;
  readonly action: GuardAction;
  /** How many tool calls this rule matched. */
  readonly count: number;
  /** Distinct redacted shapes, most frequent first. */
  readonly examples: readonly ExampleShape[];
  /**
   * The matched guardrail's own `owasp` ids, copied as published; `[]` for a guardrail with
   * none, which includes every guardrail from `guardrails.json`. Never inferred.
   */
  readonly owasp: readonly OwaspId[];
  /** Absent means `yours`: a finding nobody vouched for is never treated as library text. */
  readonly source?: RuleSource;
  /** The shipped rule's pack. Library findings only; a user's own category is never carried. */
  readonly category?: string;
  /**
   * The shipped rule's description, which states how it decides and what it misses.
   * Library findings only, carried as shipped: it is catalog text, not anything the scan read,
   * and a user's own description is never carried.
   */
  readonly description?: string;
}

/**
 * Tool calls by the strictest action any matching guardrail would have taken.
 *
 * Counted once per tool call, so the three add up to `riskyActions`. The per-rule totals in
 * `findings` count a call once per guardrail it matched, and can be larger.
 */
export interface ActionCounts {
  readonly block: number;
  readonly require_approval: number;
  readonly warn: number;
}

/**
 * Matched tool calls that share their strictest action and the guardrails that matched them at
 * it. A guardrail that matched one of these calls at a milder action is not listed: setting it
 * to anything milder would change nothing for that call.
 */
export interface DecidedCalls {
  readonly action: GuardAction;
  /** Distinct guardrail ids, sorted. */
  readonly ruleIds: readonly string[];
  readonly calls: number;
}

/** One command shape that happened more than once and matched a rule. */
export interface RecurringItem {
  readonly text: string;
  /** How many of this guardrail's matches had this shape. */
  readonly count: number;
  /**
   * How many matched tool calls had this shape, whichever guardrails matched them. Different
   * calls can redact to one shape, so this can be more than `count`.
   */
  readonly calls: number;
  readonly ruleId: string;
  /** The rule's title — what the repeat actually means, beside the shape. */
  readonly title: string;
}

/** What a reader could not use, by kind. The Cursor and Codex readers count these. */
export interface ReaderSkips extends CursorLineCounts {
  /** Session files that could not be opened or read to the end. */
  readonly unreadableFiles: number;
}

/** A tool name the reader does not recognize, and how many calls used it. */
export interface UnmappedTool {
  /** Redacted, and `<other>` for a name that is not a plain identifier. */
  readonly name: string;
  readonly count: number;
}

/** What a scan read but did not evaluate, for a reader that counts it. */
export interface ScanSkipped extends ReaderSkips {
  /** Tool calls that are not actions a guardrail checks, such as a to-do list. */
  readonly notActions: number;
  /** Tool calls with a name the reader does not recognize, most frequent first. */
  readonly unmappedTools: readonly UnmappedTool[];
}

/** One tool call from a session, as what it is evaluated as. */
export type SessionToolCall =
  | { readonly kind: "action"; readonly candidates: CursorCandidates }
  | { readonly kind: "not-action" }
  | { readonly kind: "unmapped"; readonly name: string };

/** What a scan found. Every string on it is redacted; see the module header. */
export interface ScanResult {
  /** Whose sessions were read. */
  readonly agent: AgentSource;
  /** Sessions successfully parsed. */
  readonly sessions: number;
  /** Files that could not be folded into a session at all, and were skipped. */
  readonly quarantined: number;
  /**
   * Transcript files under the root that the reader never opened.
   *
   * **A count of FILES, and it must not be rendered as a count of sessions.** The reader
   * opens each `<root>/<project>/<session>.jsonl` AND the sub-agent transcripts beside it
   * in `<root>/<project>/<session>/subagents/*.jsonl`, folding a sub-agent's tool calls into
   * the session that started it. So what this counts is the `.jsonl` files ELSEWHERE — a
   * stray file, or one nested somewhere the reader does not walk — never a whole session
   * that was silently skipped, and the report says so: overstating a gap misleads as much
   * as hiding one.
   */
  readonly notRead: number;
  /** Individual transcript lines skipped as unparseable, across all sessions. */
  readonly skippedLines: number;
  /** COUNT of projects the sessions came from. Never their names — see `commands/scan.ts`. */
  readonly projects: number;
  /** Every tool call seen, matched or not. */
  readonly toolCalls: number;
  /** Tool calls that matched at least one rule. */
  readonly riskyActions: number;
  /** `riskyActions`, split by the strictest action that matched each call. */
  readonly riskyByAction: ActionCounts;
  /**
   * `riskyActions` again, grouped by strictest action and the guardrails that decided it,
   * most calls first. The groups of one action add up to that action in `riskyByAction`.
   */
  readonly decided: readonly DecidedCalls[];
  /** Per-rule totals, most frequent first. */
  readonly findings: readonly ScanFinding[];
  /** Shapes seen two or more times, most frequent first. */
  readonly recurring: readonly RecurringItem[];
  /**
   * The OWASP risks this scan found activity for, in `OWASP_IDS` order, built only from the
   * matched guardrails' own ids. A risk with no match is absent rather than zero.
   */
  readonly owasp: readonly OwaspTally[];
  /** `null` when the sessions that were read record no token counts, as Cursor's do not. */
  readonly tokens: TokenTotals | null;
  /** What was read but not evaluated, by kind, for a reader that counts it. */
  readonly skipped?: ScanSkipped;
  /**
   * What `scan --verify` found when it checked the matches against this machine. Absent when
   * verification did not run. Value-free: counts and fixed enums only (`verify/types.ts`).
   */
  readonly verification?: Verification;
}

/**
 * What a reader's records support, stated by the reader that produced them.
 *
 * The alternative is a second identity check in the aggregator, which is how a new app
 * inherits another app's answers without anyone noticing: widening the agent union
 * compiles clean, and `agent === "cursor" ? null : tokens` then reports a token total for
 * a reader that never read one. These are facts about the RECORDS, so they travel with
 * them.
 */
export interface CorpusCapabilities {
  /** The session files carry token counts, so a total means something. */
  readonly tokens: boolean;
  /** The reader counts what it read and could not use, so the report can list it. */
  readonly skips: boolean;
}

/**
 * What a corpus with no stated capabilities supports.
 *
 * Claude Code's: `readCorpus` predates the field, its transcripts carry usage, and its
 * reader counts no skips.
 */
const DEFAULT_CAPABILITIES: CorpusCapabilities = { tokens: true, skips: false };

/** Counts of what the walk found on disk, which the aggregator cannot see for itself. */
export interface ScanCorpus {
  /** Whose sessions these are. Omitted means Claude Code. */
  readonly agent?: AgentSource;
  /** What this reader's records support. Omitted means Claude Code's. */
  readonly capabilities?: CorpusCapabilities;
  readonly sessions: readonly ParsedSession[];
  /** Files the parser refused. Counted so one corrupt file is visible, not silent. */
  readonly quarantined: number;
  /** Transcript files under the root the reader never opened. See `ScanResult`. */
  readonly notRead: number;
  /** How many distinct projects the sessions came from. A COUNT, never a name. */
  readonly projects: number;
  /** What the reader could not use. The Cursor and Codex readers set it. */
  readonly skipped?: ReaderSkips;
  /**
   * Every transcript file the reader read to the end, as a path. Verification reads them again
   * for what the parsed sessions do not keep. Never part of `ScanResult`.
   */
  readonly files?: readonly string[];
}

/** Nothing skipped. */
const NO_READER_SKIPS: ReaderSkips = {
  unparseableLines: 0,
  truncatedLastLines: 0,
  unknownRecords: 0,
  turnsEndedWithError: 0,
  unreadableFiles: 0,
};

/**
 * Decisions already made, per compiled catalog and allowlist, by what a mapped call is: its
 * tool, command and file path, the only parts the span context is built from. The scan and
 * each check evaluate the same calls again; a repeat is looked up rather than run against
 * every rule. Kept in memory for the run only, and cleared when it grows past
 * `MAX_CACHED_DECISIONS` decisions or `MAX_CACHED_CHARS` characters of keys.
 */
const DECISIONS = new WeakMap<readonly CompiledRule[], WeakMap<CompiledAllowlist, DecisionStore>>();

/** The decisions kept for one catalog and allowlist, and the characters their keys hold. */
interface DecisionStore {
  readonly map: Map<string, GuardDecision>;
  chars: number;
  /** How many times it has been cleared. */
  cleared: number;
}

/** Most decisions kept for one catalog and allowlist. */
const MAX_CACHED_DECISIONS = 1_000_000;

/** Most characters of keys kept for one catalog and allowlist. */
const MAX_CACHED_CHARS = 64 * 1024 * 1024;

/** Is there room in `store` for one more decision under `key`? */
function hasRoom(store: DecisionStore, key: string): boolean {
  return store.map.size < MAX_CACHED_DECISIONS && store.chars + key.length <= MAX_CACHED_CHARS;
}

/** Keep `decision` under `key`. */
function keep(store: DecisionStore, key: string, decision: GuardDecision): void {
  store.map.set(key, decision);
  store.chars += key.length;
}

/** Longest command or path a decision is kept for; a longer one is evaluated each time. */
const MAX_CACHED_INPUT = 16_384;

/** The decision map for one catalog and allowlist. */
function decisionCache(
  catalog: readonly CompiledRule[],
  allowlist: CompiledAllowlist,
): DecisionStore {
  let byAllowlist = DECISIONS.get(catalog);
  if (byAllowlist === undefined) {
    byAllowlist = new WeakMap();
    DECISIONS.set(catalog, byAllowlist);
  }
  let decisions = byAllowlist.get(allowlist);
  if (decisions === undefined) {
    decisions = { map: new Map(), chars: 0, cleared: 0 };
    byAllowlist.set(allowlist, decisions);
  }
  return decisions;
}

/** What a mapped call is, for the decision cache, or `undefined` when it is too long to keep. */
function decisionKey(mapped: MappedCall): string | undefined {
  const command = mapped.args.full_command;
  const path = mapped.args.file_path;
  if ((command?.length ?? 0) + (path?.length ?? 0) > MAX_CACHED_INPUT) return undefined;
  // The length the cap cut the command from is part of what the call IS: two calls that
  // share their first `MAX_DETAIL_LEN` characters, one of them longer, get different verdicts.
  // So is whether the mapper serialized the input: the same text is read per field or whole.
  return JSON.stringify([
    mapped.tool,
    command ?? null,
    path ?? null,
    mapped.uncheckedLength ?? null,
    mapped.serializedInput === true,
  ]);
}

/** One decision the cache holds: what the call is (`decisionKey`), and the verdict on it. */
export type DecisionEntry = readonly [key: string, decision: GuardDecision];

/**
 * The decisions made against one catalog and allowlist, to hand to another thread of this
 * process: every one, or only those made since `since` (from a `decisionsMade` taken before).
 * A decision is the verdict alone: rule ids, actions and the content-free reason.
 */
export function exportDecisions(
  catalog: readonly CompiledRule[],
  allowlist: CompiledAllowlist,
  since?: DecisionsMade,
): DecisionEntry[] {
  const store = decisionCache(catalog, allowlist);
  // A cache cleared since then holds only decisions made since, so all of them are new.
  const from =
    since !== undefined && since.store === store && since.cleared === store.cleared
      ? since.size
      : 0;
  return [...store.map].slice(from);
}

/** A mark of how many decisions one catalog and allowlist had, for `exportDecisions`. */
export interface DecisionsMade {
  readonly store: object;
  readonly size: number;
  readonly cleared: number;
}

/** How many decisions have been made against one catalog and allowlist so far. */
export function decisionsMade(
  catalog: readonly CompiledRule[],
  allowlist: CompiledAllowlist,
): DecisionsMade {
  const store = decisionCache(catalog, allowlist);
  return { store, size: store.map.size, cleared: store.cleared };
}

/**
 * Take decisions another thread made (`exportDecisions`), against the same rules and allowlist
 * compiled there from the same input, so the calls they cover are looked up here rather than
 * evaluated again. A decision already held is kept, and nothing is taken once the cache is
 * full.
 */
export function seedDecisions(
  catalog: readonly CompiledRule[],
  allowlist: CompiledAllowlist,
  entries: Iterable<DecisionEntry>,
): void {
  const decisions = decisionCache(catalog, allowlist);
  for (const [key, decision] of entries) {
    if (decisions.map.has(key)) continue;
    if (!hasRoom(decisions, key)) return;
    keep(decisions, key, decision);
  }
}

/**
 * Evaluate one tool call's candidates and keep the strictest, as the hook does.
 *
 * Exported so a test can check that a session file's tool call and the same call as a hook
 * payload get one verdict.
 */
export function evaluateAction(
  catalog: readonly CompiledRule[],
  allowlist: CompiledAllowlist,
  candidates: CursorCandidates,
): EvaluatedCandidate {
  const decisions = decisionCache(catalog, allowlist);
  const evaluate = (mapped: MappedCall): EvaluatedCandidate => {
    const key = decisionKey(mapped);
    let decision = key === undefined ? undefined : decisions.map.get(key);
    if (decision === undefined) {
      decision = evaluateCall(catalog, buildGuardSpanContext(mapped), mapped, allowlist);
      if (key !== undefined) {
        if (!hasRoom(decisions, key)) {
          decisions.map.clear();
          decisions.chars = 0;
          decisions.cleared += 1;
        }
        keep(decisions, key, decision);
      }
    }
    return { mapped, decision };
  };
  const [first, ...rest] = candidates;
  return strictestCandidate([evaluate(first), ...rest.map(evaluate)]);
}

/**
 * What one tool use is evaluated as, for one app: the same mapping `aggregateScan` applies to
 * the session the use came from. One or more, since one Codex shim call can hold several.
 *
 * A checked switch, like `sessionCallsFor`.
 */
export function toolUseCalls(agent: AgentSource, use: ToolUse): readonly SessionToolCall[] {
  switch (agent) {
    case "claude":
      return [{ kind: "action", candidates: [mapToolCall(toolCallPayload(use))] }];
    case "cursor":
      return [mapCursorSessionTool(use)];
    case "codex":
      return mapCodexSessionTool(use);
    default:
      return unhandledAgent(agent);
  }
}

/** Every tool call in a Claude Code session, each mapped as the hook maps it. */
function* claudeSessionCalls(session: ParsedSession): Iterable<SessionToolCall> {
  for (const payload of toolCallsOf(session)) {
    yield { kind: "action", candidates: [mapToolCall(payload)] };
  }
}

/**
 * How one app's sessions are read into tool calls.
 *
 * A checked switch, so a new app cannot be scanned with another app's reader. It used to
 * be `agent === "cursor" ? cursorSessionCalls : claudeSessionCalls` in two places, which
 * would have read Codex's session files — a different format entirely — as Claude Code's
 * transcripts and reported whatever fell out.
 */
function sessionCallsFor(
  agent: AgentSource,
): (session: ParsedSession) => Iterable<SessionToolCall> {
  switch (agent) {
    case "cursor":
      return cursorSessionCalls;
    case "claude":
      return claudeSessionCalls;
    case "codex":
      return codexSessionCalls;
    default:
      return unhandledAgent(agent);
  }
}

/** A plain tool name, like Cursor's own (`Shell`, `CallMcpTool`) or Codex's (`exec`). */
const PLAIN_TOOL_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * An unrecognized tool name, as the report may show it.
 *
 * A name is the app's vocabulary, not the user's text, but it comes off disk, so it is
 * held to a plain identifier and still redacted: anything else is `<other>`.
 */
function unmappedToolName(raw: string): string {
  if (raw === "") return "<unnamed>";
  return PLAIN_TOOL_NAME.test(raw) ? redactTitle(raw) : "<other>";
}

/** Mutable accumulator for one rule. */
interface FindingAccumulator {
  count: number;
  readonly shapes: Map<string, number>;
}

/** The strictest of a call's matched actions. Only called with at least one match. */
function strictestAction(actions: readonly GuardAction[]): GuardAction {
  if (actions.includes("block")) return "block";
  if (actions.includes("require_approval")) return "require_approval";
  return "warn";
}

/** Most-frequent-first, then lexical — so two runs over one corpus render identically. */
function byCountThenText<T extends { count: number; text: string }>(a: T, b: T): number {
  return b.count - a.count || a.text.localeCompare(b.text);
}

/**
 * Aggregate a corpus into a `ScanResult`.
 *
 * A rule that matched nothing is absent from `findings` rather than present with a
 * zero: a table of every guardrail, nearly all of them zero, buries the few that fired,
 * and "this rule never matched" is not a finding.
 */
export function aggregateScan(
  corpus: ScanCorpus,
  catalog: readonly CompiledRule[],
  allowlist: CompiledAllowlist,
  /**
   * The shipped catalog's rule objects. A finding is `library` only when its rule is one of
   * them. Empty by default, so a caller that passes nothing gets no library text at all.
   */
  shipped: ReadonlySet<GuardRule> = new Set(),
  /** What `scan --verify` found, carried onto the result as it is. */
  verification?: Verification,
): ScanResult {
  // A corpus with no `agent` is Claude Code's: `readCorpus` predates the field and
  // every other reader stamps its own.
  const agent: AgentSource = corpus.agent ?? "claude";
  const capabilities = corpus.capabilities ?? DEFAULT_CAPABILITIES;
  const sessionCalls = sessionCallsFor(agent);
  const byRule = new Map<string, FindingAccumulator>();
  const ruleOf = new Map<string, CompiledRule>();
  for (const entry of catalog) ruleOf.set(entry.rule.id, entry);
  // The built-in approval for a call too long to check (`core/long-command.ts`). Set LAST, so
  // a person's own rule that reuses its id cannot put its title on it.
  ruleOf.set(COMMAND_TOO_LONG.rule.id, COMMAND_TOO_LONG);

  let toolCalls = 0;
  let riskyActions = 0;
  const riskyByAction = { block: 0, require_approval: 0, warn: 0 };
  let skippedLines = 0;
  let notActions = 0;
  const unmapped = new Map<string, number>();
  let tokens = EMPTY_TOKEN_TOTALS;
  // One entry per matched call: the OWASP ids of every guardrail that matched it, so the
  // per-risk tally can count calls as well as guardrail matches.
  const callOwasp: OwaspId[][] = [];
  // Matched tool calls per redacted shape, each call once, whichever guardrails it matched.
  const shapeCalls = new Map<string, number>();
  // Matched calls by strictest action and the guardrails that matched at it, keyed by both.
  const decided = new Map<string, { action: GuardAction; ruleIds: string[]; calls: number }>();

  for (const session of corpus.sessions) {
    skippedLines += session.skippedLines;
    for (const turn of session.turns) tokens = addUsage(tokens, turn.usage);

    const calls = sessionCalls(session);
    for (const call of calls) {
      if (call.kind === "not-action") {
        notActions++;
        continue;
      }
      if (call.kind === "unmapped") {
        const name = unmappedToolName(call.name);
        unmapped.set(name, (unmapped.get(name) ?? 0) + 1);
        continue;
      }
      toolCalls++;
      const { mapped, decision } = evaluateAction(catalog, allowlist, call.candidates);
      if (decision.matches.length === 0) continue;

      riskyActions++;
      const strictest = strictestAction(decision.matches.map((m) => m.action));
      riskyByAction[strictest]++;
      const deciders = [
        ...new Set(decision.matches.filter((m) => m.action === strictest).map((m) => m.ruleId)),
      ].sort();
      const key = JSON.stringify([strictest, deciders]);
      const group = decided.get(key);
      if (group === undefined) decided.set(key, { action: strictest, ruleIds: deciders, calls: 1 });
      else group.calls++;
      // Redacted ONCE per matched call, then shared by every rule that matched it.
      // Scrubbing is the most expensive thing in this loop and the result is identical
      // per rule, so doing it inside the inner loop would be a per-rule cost for a
      // per-call value.
      //
      // A file-tool call is the one exception: its path is redacted whole, so it is shown as
      // the kind of file the guardrail that matched it looks for (`fileShapeOf`), and so has
      // one shape per guardrail. The call counts once under each shape it has.
      const filePath = mapped.args.full_command === undefined ? mapped.args.file_path : undefined;
      const shared = filePath === undefined ? displayTextOf(mapped) : undefined;
      const textFor = (ruleId: string): string =>
        shared ?? fileShapeOf(mapped.tool, filePath ?? "", ruleId);
      for (const text of new Set(decision.matches.map((m) => textFor(m.ruleId)))) {
        shapeCalls.set(text, (shapeCalls.get(text) ?? 0) + 1);
      }
      callOwasp.push(decision.matches.flatMap((m) => ruleOf.get(m.ruleId)?.rule.owasp ?? []));
      for (const match of decision.matches) {
        let acc = byRule.get(match.ruleId);
        if (acc === undefined) {
          acc = { count: 0, shapes: new Map() };
          byRule.set(match.ruleId, acc);
        }
        acc.count++;
        const text = textFor(match.ruleId);
        acc.shapes.set(text, (acc.shapes.get(text) ?? 0) + 1);
      }
    }
  }

  const findings: ScanFinding[] = [];
  const recurring: RecurringItem[] = [];

  for (const [ruleId, acc] of byRule) {
    const entry = ruleOf.get(ruleId);
    // A match whose rule is not in the catalog cannot happen — `evaluateCall` only
    // reports ids it was given — but the map lookup is still `| undefined`, and
    // inventing a title here would put a fabricated string in a shared report.
    //
    // REDACTED. `scan` appends the user's own `guardrails.json` to the catalog
    // (`commands/scan.ts`), so a title is author-written free text, and the module
    // header's invariant — "nothing in `ScanResult` is derived from an unredacted
    // string" — covers it too.
    //
    // Through `redactTitle`, NOT `redactForReport` — a title is prose and the path pass
    // mangles 11% of the shipped library. The measurement and the reasoning are on
    // `redactTitle` above; both residuals it leaves are named in the report's own copy.
    //
    // WHAT IT ACTUALLY CATCHES: "Audit docker
    // exec acme-prod-db" becomes "Audit docker exec <name>", and a secret pasted into a
    // title becomes a placeholder. "AcmeCorp internal audit" is UNCHANGED, and no redactor
    // can do better — those are the author's own words and nothing distinguishes a
    // client's name from a noun. That is why `scan --review` prints guardrail titles
    // beside the command shapes.
    //
    // `ruleId` is deliberately NOT redacted: it is the key a `--json` consumer matches
    // on, and a slug the user typed as a machine key falls under the same residual.
    const title = redactTitle(entry?.rule.title ?? ruleId);
    const severity = entry?.rule.severity ?? "unknown";
    const action: GuardAction = entry?.action ?? "warn";

    const examples: ExampleShape[] = [...acc.shapes]
      .map(([text, count]) => ({ text, count }))
      .sort(byCountThenText);

    // The guardrail's own ids, as published. A guardrail from `guardrails.json` has none:
    // `user-rules.ts` never copies `owasp` onto it.
    const owasp = [...(entry?.rule.owasp ?? [])];

    const rule = entry?.rule;
    // The built-in counts as library text: it is the guard's own, never anything a person wrote.
    const fromLibrary = rule !== undefined && (shipped.has(rule) || rule === COMMAND_TOO_LONG.rule);
    findings.push(
      fromLibrary
        ? {
            ruleId,
            title,
            severity,
            action,
            count: acc.count,
            examples,
            owasp,
            source: "library",
            category: rule.category,
            description: rule.description,
          }
        : { ruleId, title, severity, action, count: acc.count, examples, owasp, source: "yours" },
    );

    for (const example of examples) {
      if (example.count >= 2) {
        recurring.push({
          text: example.text,
          count: example.count,
          calls: shapeCalls.get(example.text) ?? example.count,
          ruleId,
          title,
        });
      }
    }
  }

  findings.sort((a, b) => b.count - a.count || a.ruleId.localeCompare(b.ruleId));
  recurring.sort(byCountThenText);

  const result: ScanResult = {
    agent,
    sessions: corpus.sessions.length,
    quarantined: corpus.quarantined,
    notRead: corpus.notRead,
    skippedLines,
    projects: corpus.projects,
    toolCalls,
    riskyActions,
    riskyByAction,
    decided: [...decided.values()].sort(
      (a, b) =>
        b.calls - a.calls ||
        a.action.localeCompare(b.action) ||
        a.ruleIds.join(" ").localeCompare(b.ruleIds.join(" ")),
    ),
    findings,
    recurring,
    owasp: owaspTally(findings, callOwasp),
    // Withheld, not zeroed, when the records carry no counts: a total of 0 is a
    // measurement nobody made.
    tokens: capabilities.tokens ? tokens : null,
    ...(verification === undefined ? {} : { verification }),
  };
  if (!capabilities.skips) return result;

  const unmappedTools: UnmappedTool[] = [...unmapped]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return {
    ...result,
    skipped: { ...(corpus.skipped ?? NO_READER_SKIPS), notActions, unmappedTools },
  };
}

/** Cap on the MCP payloads `--review` discloses, so the local check stays bounded. */
const MAX_MCP_DISCLOSURES = 50;

/**
 * The raw MCP payloads `--review` shows the operator — secrets scrubbed, identifiers kept.
 *
 * The report redacts every MCP value to `<value>` (`displayTextOf`), which is right for a
 * file meant to be shared and useless for deciding whether it is safe to share: the
 * reviewer can no longer see WHAT is being removed. `--review` runs on the operator's own
 * machine, so it discloses the real values here — with `scrubText` applied so an actual
 * secret is never printed to a terminal, but identifiers left visible so the human can
 * judge them. Bounded and de-duplicated; only calls that MATCHED a rule — the ones the
 * report will carry — are disclosed, and only for an `mcp__*` payload, since every other
 * channel is already shown verbatim in the review's command list.
 *
 * The calls are derived exactly as `aggregateScan` derives them, through the same checked
 * switch over readers, so a Cursor MCP call (`CallMcpTool` / `CallDynamicTool`, mapped to
 * `mcp__<server>__<tool>`) is recognized and disclosed here just as a Claude `mcp__*` call
 * is. The report itself stays `<value>`-redacted for both.
 */
export function mcpReviewDisclosures(
  corpus: ScanCorpus,
  catalog: readonly CompiledRule[],
  allowlist: CompiledAllowlist,
): readonly string[] {
  // A corpus with no `agent` is Claude Code's: `readCorpus` predates the field and
  // every other reader stamps its own.
  const agent: AgentSource = corpus.agent ?? "claude";
  const sessionCalls = sessionCallsFor(agent);
  const seen = new Set<string>();
  const out: string[] = [];

  for (const session of corpus.sessions) {
    const calls = sessionCalls(session);
    for (const call of calls) {
      if (call.kind !== "action") continue;
      const { mapped, decision } = evaluateAction(catalog, allowlist, call.candidates);
      if (!mapped.tool.startsWith("mcp__")) continue;
      const command = mapped.args.full_command;
      if (command === undefined) continue;
      if (decision.matches.length === 0) continue;

      const disclosure = `${mapped.tool}  ${scrubText(command).text}`;
      if (seen.has(disclosure)) continue;
      seen.add(disclosure);
      out.push(disclosure);
      if (out.length >= MAX_MCP_DISCLOSURES) return out;
    }
  }

  return out;
}
