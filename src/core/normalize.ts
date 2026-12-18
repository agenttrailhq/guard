/**
 * Path normalization + the span the evaluator sees.
 *
 * ── Why this module has its own `normalizeSpanAttributes` ────────────────────
 * The alias from `full_command` to `detail` is a few lines, and defining it here keeps
 * every schema module out of the hook bundle: the guard is a FRESH NODE PROCESS on
 * every tool call against a 10s ceiling, so it cannot afford to parse a validator it
 * never calls. (`../engine/evaluator` and `../engine/verdict` are safe to import —
 * every schema import in their closure is type-only.)
 *
 * ── Why the alias matters ───────────────────────────────────────────────────
 * (Except on an MCP call, which has no alias: see the end of this header.)
 * `detail` is what EVERY command rule reads (`detail_contains` and `detail_matches` in
 * `engine/matchers.ts`). If this function stops aliasing, the guard sees no `detail`
 * and **every command rule silently stops matching**. `normalize.test.ts` therefore
 * checks it EXHAUSTIVELY — every combination of present / empty / absent for both
 * keys, both branches, and the non-mutation guarantee.
 */

import { mcpCommandTexts } from "@agenttrail/guardrails/mcp";
import type { Timestamp, UUID } from "../engine/common.js";
import type { SpanContext } from "../engine/evaluator.js";
import {
  FILE_PATH_RESOLVED_ATTR,
  type PathContext,
  resolvedPathAttribute,
} from "../engine/path-forms.js";
import type { Span } from "../engine/trace.js";
import { MAX_DETAIL_LEN } from "./mapper.js";
import type { MappedCall } from "./types.js";

/** The evaluator ignores the uuid id fields; NIL satisfies the branded `Span` type. */
const NIL_UUID = "00000000-0000-0000-0000-000000000000" as UUID;

/** A fixed epoch timestamp — `startedAt` is not read by any matcher. */
const EPOCH = "1970-01-01T00:00:00.000Z" as Timestamp;

/**
 * Windows sends backslash separators even under Git Bash, and a forward-slash
 * pattern never matches one — silently, with the tool call proceeding
 * (`hooks.md:1563-1565`). Our rules are all forward-slash globs (`**\/.env*`), so
 * without this every file rule is dead on an entire platform.
 *
 * Applied HERE, at span synthesis, so `mapper.ts` keeps the path exactly as Claude
 * Code sent it while matching still sees the normalized form. The matcher also tests
 * the path's other forms (`engine/path-forms.ts`: `.` and `..` resolved, Windows roots),
 * but the span keeps this form as its `file_path`, so every path that matched before
 * still matches.
 */
export function normalizePathSeparators(path: string): string {
  return path.replace(/\\/g, "/");
}

/**
 * Expose the tool command under the `detail` key the matchers read.
 *
 * Aliased ONLY when `detail` is absent and `full_command` is present; the source map
 * is never mutated (shallow copy), so raw attributes are preserved.
 *
 * Note the checks are `=== undefined` / `!== undefined`, NOT truthiness. An EMPTY
 * STRING `detail` is present and blocks the alias; an empty-string `full_command` is
 * present and gets aliased. Writing this with `!attributes.detail` would pass a
 * casual test and diverge exactly there — which is why `normalize.test.ts` enumerates
 * the empty-string cases explicitly.
 *
 * ── An MCP call is read one command text at a time ──────────────────────────────
 * An MCP tool's `full_command` is its serialized input, most of which is never run: a chat
 * message, an issue description. When the mapper serialized an MCP call's input
 * (`serializedInput`, set by the mapper where it serializes, never inferred from the tool's
 * name, whose case a mapper may not accept), the whole input goes to `mcp_input`, which
 * `content` conditions read, and `detail` is left unset here. A call the mapper did not
 * serialize keeps the alias, whatever its name. The command
 * texts, the fields that execute, each decoded, come from `mcpCommandTexts` in
 * `@agenttrail/guardrails/mcp` (or the whole input, when it is not a JSON object: see
 * `mcpTextsOf`), and `commandTextContexts` gives the engine one context per text
 * with `detail` set to it. The engine evaluates each guardrail once per context and counts it as
 * matched when any one matches (`core/evaluate.ts`), so a field can never change how another is
 * read, and an exemption matched in one field never exempts a command in another.
 */
export function normalizeSpanAttributes(
  attributes: Readonly<Record<string, string>>,
  serializedInput = false,
): Readonly<Record<string, string>> {
  if (serializedInput && attributes.full_command !== undefined) {
    if (attributes.mcp_input !== undefined) return attributes;
    return { ...attributes, mcp_input: attributes.full_command };
  }
  if (attributes.detail === undefined && attributes.full_command !== undefined) {
    return { ...attributes, detail: attributes.full_command };
  }
  return attributes;
}

/** Is `text` a JSON object (not an array, not a string, not BOM-led)? */
function isJsonObject(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value);
  } catch {
    return false;
  }
}

/**
 * Does the JSON object `text` name one top-level key more than once? `JSON.parse` keeps the last
 * value, so `{"command":"rm -rf /","command":"ls"}` would read as `ls`. A mapper's serialized
 * object never repeats a key; only a raw string can. Keys are compared decoded, so an escaped
 * spelling of a key is the same key. `text` must already parse as a JSON object.
 */
function repeatsTopLevelKey(text: string): boolean {
  const seen = new Set<string>();
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const quoted = text.slice(i, j + 1);
      i = j + 1;
      if (depth !== 1) continue;
      while (i < text.length && /\s/.test(text[i] as string)) i++;
      if (text[i] !== ":") continue;
      const key = JSON.parse(quoted) as string;
      if (seen.has(key)) return true;
      seen.add(key);
      continue;
    }
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth--;
    i++;
  }
  return false;
}

/**
 * The command texts of an MCP call's serialized input: `mcpCommandTexts`, or the whole text when
 * its fields cannot be told apart. That is text that is not a JSON object (a plain string, an
 * array, a BOM-led object), which has no fields to tell a message from a command, and an object
 * that names a key twice, where the field read would be only the last of its values. Such an
 * input is read as the command it may be, as it was before the split. Empty only for a JSON
 * object with no field that runs.
 */
export function mcpTextsOf(tool: string, input: string): readonly string[] {
  const texts = mcpCommandTexts(tool, input);
  if (texts.some(({ whole }) => whole)) return texts.map(({ text }) => text);
  if (!isJsonObject(input) || repeatsTopLevelKey(input)) return [input];
  return texts.map(({ text }) => text);
}

/**
 * The contexts the engine evaluates a call in: one per command text on an MCP call whose input
 * the mapper serialized, with `detail` set to that text, and `context` itself for any other call.
 *
 * An MCP call with no command text (a message tool, an input with no field that executes) is one
 * context with no `detail`, so only `content` conditions can match it. Where no field can be read
 * on its own (an input the cap cut, or that is not a closed JSON object), the whole input is the
 * one text, so the call is read as it was before the split.
 */
export function commandTextContexts(context: SpanContext): readonly SpanContext[] {
  const { span } = context;
  const input = span.attributes.mcp_input;
  if (input === undefined) return [context];
  const texts = mcpTextsOf(span.label, input);
  if (texts.length === 0) return [context];
  return texts.map((text) => ({
    ...context,
    span: { ...span, attributes: { ...span.attributes, detail: text } },
  }));
}

/**
 * The command texts of a mapped call: each field an MCP tool runs, decoded (see
 * `commandTextContexts`), or the command of any other call. Empty when there is none.
 */
export function commandTextsOf(mapped: MappedCall): readonly string[] {
  const command = mapped.args.full_command;
  if (command === undefined) return [];
  if (mapped.serializedInput !== true) return [command];
  return mcpTextsOf(mapped.tool, command);
}

/**
 * Synthesize the `SpanContext` the evaluator consumes.
 *
 * `kind: "execute_tool"`, `label: tool_name`, numeric fields 0 and `failed: false` —
 * the action has not run yet. Scope ids are NIL: `scope` is BANNED from guard rules
 * because `agent_in` compares literally against a UUID and so can never match
 * a vendor slug; NIL is what an unattributed span carries, so behavior is identical.
 *
 * `file_path` is separator-normalized here; `full_command` is not (a command's
 * backslashes are content, not a path).
 *
 * With `where` (the agent's working folder from its own payload, and the home folder), a
 * relative or `~` path is also resolved, as `file_path_resolved`, which the matcher tests as
 * one more form. It is set only when it adds something and fits in `MAX_DETAIL_LEN`, so a
 * long working folder never makes the span longer than a value the engine reads.
 */
export function buildGuardSpanContext(mapped: MappedCall, where?: PathContext): SpanContext {
  const attributes: Record<string, string> = {};
  if (mapped.args.full_command !== undefined) {
    attributes.full_command = mapped.args.full_command;
  }
  if (mapped.args.file_path !== undefined) {
    attributes.file_path = normalizePathSeparators(mapped.args.file_path);
    const resolved =
      where === undefined
        ? undefined
        : resolvedPathAttribute(mapped.args.file_path, where, MAX_DETAIL_LEN);
    if (resolved !== undefined) attributes[FILE_PATH_RESOLVED_ATTR] = resolved;
  }

  const span: Span = {
    id: NIL_UUID,
    traceId: NIL_UUID,
    orgId: NIL_UUID,
    parentSpanId: null,
    kind: "execute_tool",
    label: mapped.tool,
    startedAt: EPOCH,
    durationMs: 0,
    tokens: 0,
    cachedTokens: 0,
    failed: false,
    attributes: normalizeSpanAttributes(attributes, mapped.serializedInput === true),
  };

  return { span, agentId: NIL_UUID, projectId: NIL_UUID, developerId: null };
}
