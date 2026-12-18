/**
 * The evaluate loop: allowlist → evaluate → strongest verdict → map.
 *
 * ── Why the guard keeps its OWN match list ───────────────────────────────────
 * `strongestVerdict` (`engine/verdict.ts`) folds `warn` into `allow` and returns
 * `policyId: null` for it — a warn-only result is indistinguishable from no match
 * at all. But `warn` must allow **and be recorded**, and `status` has to name
 * the rule that fired. So the combined verdict decides the DECISION and the guard's
 * own `matches` array carries the RECORD. Reading the record off the verdict would
 * silently lose every warn.
 *
 * ── The allowlist is per-rule, never global ──────────────────────────────────
 * A `{guardrail, pattern}` entry suppresses THAT guardrail on THAT shape. Silencing
 * one noisy rule must leave the rest firing — a global mute is how a security tool
 * becomes decorative while still looking installed.
 *
 * ── The message names the product ────────────────────────────────────────────
 * Cursor shows no reason of its own for a call a hook stopped, so this text, quoted back
 * by the agent, is the only way a user learns what stopped them. A message that named
 * neither the product nor the rule left them with "the file tool cannot remove it without
 * approval" and nothing to act on: no tool to look at, no rule to change. So every message
 * names the product, says what happened, and carries the guardrail's own title and id —
 * and nothing else. It never echoes the command, the path, or anything else it judged.
 *
 * ── A push that names no destination ─────────────────────────────────────────
 * `git push` pushes the current branch, which `wt.protected-branch-push` cannot see in the
 * command text. The hook reads the branch (`core/git-branch.ts`) and passes it in; when it is
 * protected, the rule is enabled and not allowlisted for this call, and the command has such a
 * push (`core/implicit-push.ts`), the rule's own match is added. The branch can only ADD a match.
 *
 * ── An MCP call is evaluated once per command text ───────────────────────────
 * On an MCP call each guardrail is evaluated once per command text (`commandTextContexts` in
 * `core/normalize.ts`), its exemptions included, and matches the call when it matches in any one.
 * Never condition by condition across texts: an exemption that matched one field would then
 * exempt a command in another. A push that names no destination is looked for in the same texts.
 */

import picomatch from "picomatch";
import type { SpanContext } from "../engine/evaluator.js";
import { createCompiledLabelMatcher } from "../engine/matchers.js";
import { exemptionForms, pathForms } from "../engine/path-forms.js";
import { strongestVerdict } from "../engine/verdict.js";
import {
  implicitPushTargets,
  isProtectedBranch,
  PROTECTED_BRANCH_PUSH_RULE_ID,
} from "./implicit-push.js";
import { COMMAND_TOO_LONG_ID, commandTooLongText } from "./long-command.js";
import { commandTextContexts, commandTextsOf } from "./normalize.js";
import type { CompiledRule } from "./rules.js";
import type { AllowlistEntry, GuardDecision, MappedCall, RuleMatch } from "./types.js";

/** Compiled allowlist matchers, built once alongside the catalog. */
export interface CompiledAllowlist {
  readonly entries: readonly {
    rule: string;
    pattern: string;
    isMatch: (s: string) => boolean;
  }[];
}

/** How a block says what it is. The lead is the whole sentence up to the guardrail. */
export const BLOCK_LEAD = "agenttrail-guard blocked this: ";
/** How an approval says what it is. `core/cursor-emit.ts` replaces this lead, never doubles it. */
export const APPROVAL_LEAD = "agenttrail-guard needs a person to approve this: ";
/** How a warning says what it is. */
export const WARN_LEAD = "agenttrail-guard is warning about this: ";

/**
 * The guardrail's own name for itself: its title, then its id in brackets.
 *
 * Whitespace is COLLAPSED because a decision message is one line and a title is free text —
 * the bundled titles are single-line, but a user's own guardrail carries whatever they typed
 * (`core/user-rules-data.ts` accepts any string). A title that is empty or unknown leaves the
 * id standing alone rather than an empty bracket, and an id that is missing — unreachable,
 * since a verdict comes from a match — still produces a sentence rather than the word `null`.
 */
function describeRule(ruleId: string | null | undefined, titles: ReadonlyMap<string, string>) {
  if (ruleId === null || ruleId === undefined) return "a guardrail";
  const title = (titles.get(ruleId) ?? "").replace(/\s+/g, " ").trim();
  return title === "" ? `guardrail ${ruleId}` : `${title} (guardrail ${ruleId})`;
}

/**
 * Compile the allowlist patterns once.
 *
 * A pattern that picomatch cannot compile is DROPPED rather than thrown: a broken
 * allowlist entry must not crash the hook, and — more importantly — must not
 * accidentally suppress anything. Dropping it fails toward enforcement.
 */
export function compileAllowlist(entries: readonly AllowlistEntry[]): CompiledAllowlist {
  const compiled: { rule: string; pattern: string; isMatch: (s: string) => boolean }[] = [];
  for (const entry of entries) {
    try {
      compiled.push({
        rule: entry.guardrail,
        pattern: entry.pattern,
        isMatch: picomatch(entry.pattern, { dot: true }),
      });
    } catch {}
  }
  return { entries: compiled };
}

/**
 * Is this rule allowlisted for this specific call?
 *
 * The pattern is tested against each populated channel. Only an entry naming THIS
 * rule id can suppress it.
 *
 * An allowlist entry is an exemption, so on the file channel it must match EVERY form of
 * the path: the path exactly as mapped (what it was tested against before path forms
 * existed) and each form the rules test (`engine/path-forms.ts`). Matching any one form
 * would let `/proj/allowed/../../etc/hosts` borrow the exemption of `/proj/allowed/**`. A
 * relative pattern (`src/**`) skips the absolute forms, which it could never match, so it
 * still covers a relative path once that path is also resolved (`exemptionForms`).
 */
function isAllowlisted(
  ruleId: string,
  mapped: MappedCall,
  context: SpanContext,
  allowlist: CompiledAllowlist,
): boolean {
  for (const entry of allowlist.entries) {
    if (entry.rule !== ruleId) continue;
    const command = mapped.args.full_command;
    const filePath = mapped.args.file_path;
    if (command !== undefined && entry.isMatch(command)) return true;
    if (filePath !== undefined) {
      const forms = [
        filePath,
        ...exemptionForms(pathForms(context.span.attributes), entry.pattern),
      ];
      if (forms.every((form) => entry.isMatch(form) === true)) return true;
    }
  }
  return false;
}

/**
 * Evaluate one mapped call against the compiled catalog.
 *
 * Total by construction: a rule whose evaluator throws is skipped, not propagated.
 * With no channels populated (an unknown tool, a malformed payload, `WebFetch`)
 * nothing can match and the result is `allow`.
 *
 * `gitBranch` is the branch a push in the command that names no destination pushes, as the hook
 * read it (`HEAD` when detached); omitted when there is no such push or it could not be read.
 */
export function evaluateCall(
  catalog: readonly CompiledRule[],
  context: SpanContext,
  mapped: MappedCall,
  allowlist: CompiledAllowlist,
  gitBranch?: string,
): GuardDecision {
  return evaluateRules(rulesForTool(catalog, mapped.tool), context, mapped, allowlist, gitBranch);
}

/**
 * `evaluateCall` over every rule in the catalog, with no rule left out by its tool. For the test
 * that holds `rulesForTool` to giving the same decisions.
 */
export function evaluateEveryRule(
  catalog: readonly CompiledRule[],
  context: SpanContext,
  mapped: MappedCall,
  allowlist: CompiledAllowlist,
  gitBranch?: string,
): GuardDecision {
  return evaluateRules(catalog, context, mapped, allowlist, gitBranch);
}

/**
 * Whether the catalog's rules for this call can use a branch: `wt.protected-branch-push` is among
 * them (enabled, and for this tool). The hook reads the branch only then.
 */
export function wantsGitBranch(catalog: readonly CompiledRule[], tool: string): boolean {
  return rulesForTool(catalog, tool).some(
    (entry) => entry.rule.id === PROTECTED_BRANCH_PUSH_RULE_ID,
  );
}

/**
 * The rules of a catalog that can match a call to `tool`, in catalog order, kept per catalog and
 * tool. A rule is left out only when its predicate needs a label `tool` does not match: a label
 * on an `all_of` condition, or one on every `any_of` condition. Every other rule stays, so this
 * changes no decision, only how many rules are tried.
 */
const RULES_BY_TOOL = new WeakMap<readonly CompiledRule[], Map<string, readonly CompiledRule[]>>();

/** See `RULES_BY_TOOL`. */
function rulesForTool(catalog: readonly CompiledRule[], tool: string): readonly CompiledRule[] {
  let byTool = RULES_BY_TOOL.get(catalog);
  if (byTool === undefined) {
    byTool = new Map();
    RULES_BY_TOOL.set(catalog, byTool);
  }
  let rules = byTool.get(tool);
  if (rules === undefined) {
    rules = catalog.filter((entry) => mayMatchTool(entry, tool));
    byTool.set(tool, rules);
  }
  return rules;
}

/** Could `entry` match a call to `tool`? `true` whenever its predicate cannot say. */
function mayMatchTool(entry: CompiledRule, tool: string): boolean {
  try {
    const { all_of: allOf, any_of: anyOf } = entry.rule.match;
    for (const condition of allOf ?? []) {
      if (condition.label !== undefined && !createCompiledLabelMatcher(condition.label)(tool)) {
        return false;
      }
    }
    if (
      anyOf !== undefined &&
      anyOf.length > 0 &&
      anyOf.every((condition) => condition.label !== undefined) &&
      !anyOf.some((condition) => createCompiledLabelMatcher(condition.label as string)(tool))
    ) {
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

/** The evaluate loop over `rules`. */
function evaluateRules(
  rules: readonly CompiledRule[],
  context: SpanContext,
  mapped: MappedCall,
  allowlist: CompiledAllowlist,
  gitBranch?: string,
): GuardDecision {
  const matches: RuleMatch[] = [];
  // The titles of the rules that matched, kept here rather than on `RuleMatch`: the title
  // is wanted only for the message, and the decision log records ids.
  const titles = new Map<string, string>();
  // One context per command text on an MCP call, else `context` alone.
  const passes = commandTextContexts(context);

  for (const entry of rules) {
    if (isAllowlisted(entry.rule.id, mapped, context, allowlist)) continue;
    let matched = false;
    try {
      matched = passes.some((pass) => entry.evaluate(pass).matched);
    } catch {
      // A malformed predicate must never crash enforcement — skip it.
      continue;
    }
    if (matched) {
      matches.push({ ruleId: entry.rule.id, action: entry.action });
      titles.set(entry.rule.id, entry.rule.title);
    }
  }

  // A push that names no destination, from a protected branch (see the module). It can only add
  // a match: if working that out throws, the other rules' matches stand.
  if (gitBranch !== undefined && isProtectedBranch(gitBranch)) {
    try {
      const entry = rules.find((e) => e.rule.id === PROTECTED_BRANCH_PUSH_RULE_ID);
      if (
        entry !== undefined &&
        !matches.some((m) => m.ruleId === PROTECTED_BRANCH_PUSH_RULE_ID) &&
        !isAllowlisted(entry.rule.id, mapped, context, allowlist) &&
        commandTextsOf(mapped).some((text) =>
          implicitPushTargets(text).some((push) => push.readable),
        )
      ) {
        matches.push({ ruleId: entry.rule.id, action: entry.action });
        titles.set(entry.rule.id, entry.rule.title);
      }
    } catch {
      // nothing added
    }
  }

  // A call the cap cut is never let through on the rules alone (`core/long-command.ts`).
  // FIRST, so that when a rule on the part that was read also asks, the message names what
  // the person most needs to know: that the rest of the call was not checked. A block on
  // that part still wins, because the strongest verdict wins.
  if (mapped.uncheckedLength !== undefined) {
    matches.unshift({ ruleId: COMMAND_TOO_LONG_ID, action: "require_approval" });
  }

  const { verdict, policyId } = strongestVerdict(
    matches.map((m) => ({ policyId: m.ruleId, action: m.action })),
  );

  if (verdict === "deny") {
    return { decision: "deny", reason: `${BLOCK_LEAD}${describeRule(policyId, titles)}`, matches };
  }
  if (verdict === "require_approval") {
    const what =
      policyId === COMMAND_TOO_LONG_ID && mapped.uncheckedLength !== undefined
        ? commandTooLongText(mapped.uncheckedLength)
        : describeRule(policyId, titles);
    return { decision: "ask", reason: `${APPROVAL_LEAD}${what}`, matches };
  }
  // `allow` — nothing matched, or only rules weaker than a hold did. The warns are in
  // `matches` even though the verdict discarded them. Only a `warn` match produces the warning:
  // the engine's `ActionSchema` also has `record`, which allows without a message.
  const firstWarn = matches.find((m) => m.action === "warn");
  return {
    decision: "allow",
    reason: firstWarn ? `${WARN_LEAD}${describeRule(firstWarn.ruleId, titles)}` : "",
    matches,
  };
}
