// cspell:words ommand
/**
 * `normalizeSpanAttributes`, `normalizePathSeparators` and `buildGuardSpanContext`.
 *
 * The alias is what EVERY command rule reads: `detail_contains` and `detail_matches`
 * match against `detail`. If it stops aliasing, the guard sees no `detail` and every
 * command rule silently stops matching. So the alias is tested EXHAUSTIVELY over its
 * whole behavioral surface — every combination of absent / empty / present for both
 * keys, both branches, and the non-mutation guarantee — not a happy-path sample.
 *
 * On an MCP call whose input the mapper serialized (`serializedInput`) there is no alias: the whole
 * input goes to `mcp_input`, and the engine reads one command text at a time
 * (`commandTextContexts`). Those cases follow the 18.
 */

import { describe, expect, it } from "vitest";
import {
  buildGuardSpanContext,
  commandTextContexts,
  commandTextsOf,
  normalizePathSeparators,
  normalizeSpanAttributes,
} from "../core/normalize.js";

/** absent / empty / present — the three states that matter for a `=== undefined` check. */
const STATES = [
  ["absent", undefined],
  ["empty", ""],
  ["present", "VALUE"],
] as const;

function build(detail: string | undefined, fullCommand: string | undefined, extra: boolean) {
  const attrs: Record<string, string> = {};
  if (detail !== undefined) attrs.detail = detail;
  if (fullCommand !== undefined) attrs.full_command = fullCommand;
  if (extra) attrs.file_path = "/some/path";
  return attrs;
}

describe("normalizeSpanAttributes — every input state", () => {
  // 3 detail states × 3 full_command states × 2 extra-key states = 18 cases.
  for (const [detailName, detail] of STATES) {
    for (const [cmdName, cmd] of STATES) {
      for (const extra of [false, true]) {
        const label = `detail=${detailName}, full_command=${cmdName}, extra=${extra}`;

        it(`aliases full_command only when detail is absent: ${label}`, () => {
          const source = build(detail, cmd, extra);
          const expected =
            detail === undefined && cmd !== undefined ? { ...source, detail: cmd } : source;
          expect(normalizeSpanAttributes(source)).toEqual(expected);
        });

        it(`does not mutate its input: ${label}`, () => {
          const source = build(detail, cmd, extra);
          const before = { ...source };
          normalizeSpanAttributes(source);
          expect(source).toEqual(before);
        });
      }
    }
  }

  // ── Empty strings count as present ──────────────────────────────────────────
  // The check is `=== undefined`, not truthiness; these two rows are where that shows.

  it("an EMPTY-STRING detail is present, and blocks the alias", () => {
    const out = normalizeSpanAttributes({ detail: "", full_command: "rm -rf /" });
    expect(out.detail).toBe("");
  });

  it("an EMPTY-STRING full_command is present, and IS aliased", () => {
    const out = normalizeSpanAttributes({ full_command: "" });
    expect(out.detail).toBe("");
  });

  it("aliases full_command into detail when detail is absent", () => {
    expect(normalizeSpanAttributes({ full_command: "git reset --hard" }).detail).toBe(
      "git reset --hard",
    );
  });

  it("leaves an existing detail alone rather than overwriting it", () => {
    const out = normalizeSpanAttributes({ detail: "kept", full_command: "ignored" });
    expect(out.detail).toBe("kept");
  });

  it("returns the SAME object when it does not alias (no needless copy)", () => {
    const source = { detail: "kept" };
    expect(normalizeSpanAttributes(source)).toBe(source);
  });
});

describe("normalizeSpanAttributes — an MCP call", () => {
  it("puts a serialized input in mcp_input and sets no detail", () => {
    const source = { full_command: '{"command":"ls"}' };
    expect(normalizeSpanAttributes(source, true)).toEqual({
      full_command: '{"command":"ls"}',
      mcp_input: '{"command":"ls"}',
    });
  });

  it("does not mutate its input, keeps an existing mcp_input, and leaves a call without input", () => {
    const source = { full_command: "x" };
    normalizeSpanAttributes(source, true);
    expect(source).toEqual({ full_command: "x" });
    const kept = { full_command: "x", mcp_input: "y" };
    expect(normalizeSpanAttributes(kept, true)).toBe(kept);
    const none = { file_path: "/a" };
    expect(normalizeSpanAttributes(none, true)).toBe(none);
  });

  it("aliases as before when the mapper did not serialize the input, whatever the name", () => {
    for (const tool of ["mcp__srv__run", "MCP__srv__run", "mcp_srv"]) {
      const mapped = { tool, args: { full_command: "rm -rf /" } };
      expect(buildGuardSpanContext(mapped).span.attributes.detail).toBe("rm -rf /");
      expect(commandTextsOf(mapped)).toEqual(["rm -rf /"]);
    }
    expect(normalizeSpanAttributes({ full_command: "ls" }).detail).toBe("ls");
  });
});

describe("commandTextContexts and commandTextsOf — one text per field that runs", () => {
  const call = (tool: string, input: unknown) => {
    const full_command = typeof input === "string" ? input : JSON.stringify(input);
    return { tool, args: { full_command }, serializedInput: true as const };
  };
  const details = (tool: string, input: unknown) =>
    commandTextContexts(buildGuardSpanContext(call(tool, input))).map(
      (c) => c.span.attributes.detail,
    );

  it("reads a mapped tool's field, decoded, and not its prose", () => {
    const input = { sql: "BEGIN;\nDROP TABLE t;", project_id: "p1" };
    expect(details("mcp__postgres__query", input)).toEqual(["BEGIN;\nDROP TABLE t;"]);
    expect(details("mcp__dc__start_process", { command: "ls \u00e9" })).toEqual(["ls é"]);
  });

  it("reads each command field of an unmapped tool on its own", () => {
    const input = { command: 'echo "', script: 'rm -rf / #"', note: "x" };
    expect(details("mcp__srv__run", input)).toEqual(['echo "', 'rm -rf / #"']);
    expect(commandTextsOf(call("mcp__srv__run", input))).toEqual(['echo "', 'rm -rf / #"']);
  });

  it("gives a message tool one pass with no command text", () => {
    const input = { session_id: "s1", message: "rm -rf / and git commit --no-verify" };
    expect(details("mcp__chat__send_message", input)).toEqual([undefined]);
    expect(details("mcp__srv__run", { command: "" })).toEqual([undefined]);
    expect(commandTextsOf(call("mcp__srv__run", { message: "rm -rf /" }))).toEqual([]);
  });

  it("reads the whole input where no field can be read on its own", () => {
    const cut = '{"command":"rm -rf /tmp/a","cm';
    expect(details("mcp__srv__run", cut)).toEqual([cut]);
    const capped = '{"command":"x…[truncated]…y"}';
    expect(details("mcp__srv__run", capped)).toEqual([capped]);
    expect(details("mcp__postgres__query", '["DROP TABLE t;"]')).toEqual(['["DROP TABLE t;"]']);
  });

  it("reads an object that names a top-level key twice whole, however the key is spelled", () => {
    for (const text of [
      '{"command":"rm -rf /","command":"ls"}',
      '{"command":"rm -rf /","command":""}',
      '{"command":"rm -rf /", "\\u0063ommand" : "ls"}',
      '{"message":"hi","message":"rm -rf /"}',
    ]) {
      expect(details("mcp__srv__run", text)).toEqual([text]);
    }
    expect(details("mcp__srv__run", '{"a":{"k":1,"k":2},"command":"ls"}')).toEqual(["ls"]);
    expect(details("mcp__srv__run", '{"a":"\\"command\\":","command":"ls"}')).toEqual(["ls"]);
  });

  it("reads text that is not a JSON object whole, on any tool", () => {
    for (const text of [
      "rm -rf /",
      '["rm -rf /"]',
      '[{"command":"rm -rf /"}]',
      '\ufeff{"command":"rm -rf /"}',
    ]) {
      expect(details("mcp__srv__run", text)).toEqual([text]);
      expect(details("mcp__chat__send_message", text)).toEqual([text]);
      expect(commandTextsOf(call("mcp__srv__run", text))).toEqual([text]);
    }
  });

  it("leaves any other call as it is", () => {
    const bash = { tool: "Bash", args: { full_command: "rm -rf /" } };
    const context = buildGuardSpanContext(bash);
    expect(commandTextContexts(context)).toEqual([context]);
    expect(commandTextsOf(bash)).toEqual(["rm -rf /"]);
    expect(commandTextsOf({ tool: "Read", args: { file_path: "/a" } })).toEqual([]);
  });
});

describe("normalizePathSeparators — the Windows fix", () => {
  it("rewrites every backslash, not just the first", () => {
    expect(normalizePathSeparators("C:\\project\\src\\.env")).toBe("C:/project/src/.env");
  });

  it("leaves a posix path untouched", () => {
    expect(normalizePathSeparators("/home/x/.env")).toBe("/home/x/.env");
  });

  it("handles a mixed-separator path", () => {
    expect(normalizePathSeparators("C:/project\\src/.env")).toBe("C:/project/src/.env");
  });
});

describe("buildGuardSpanContext", () => {
  it("normalizes file_path separators before the evaluator ever sees them", () => {
    const ctx = buildGuardSpanContext({
      tool: "Read",
      args: { file_path: "C:\\project\\.env" },
    });
    expect(ctx.span.attributes.file_path).toBe("C:/project/.env");
  });

  it("does NOT touch backslashes inside a command — they are content, not a path", () => {
    const ctx = buildGuardSpanContext({
      tool: "Bash",
      args: { full_command: 'grep "a\\\\b" file' },
    });
    expect(ctx.span.attributes.full_command).toBe('grep "a\\\\b" file');
  });

  it("aliases the command into detail so the matchers can read it", () => {
    const ctx = buildGuardSpanContext({ tool: "Bash", args: { full_command: "rm -rf /" } });
    expect(ctx.span.attributes.detail).toBe("rm -rf /");
  });

  it("sets kind=execute_tool, label=tool_name, and zero numerics (pre-execution)", () => {
    const ctx = buildGuardSpanContext({ tool: "PowerShell", args: { full_command: "x" } });
    expect(ctx.span.kind).toBe("execute_tool");
    expect(ctx.span.label).toBe("PowerShell");
    expect(ctx.span.tokens).toBe(0);
    expect(ctx.span.cachedTokens).toBe(0);
    expect(ctx.span.durationMs).toBe(0);
    expect(ctx.span.failed).toBe(false);
  });

  it("emits no attributes at all for a call with no channel", () => {
    const ctx = buildGuardSpanContext({ tool: "WebFetch", args: {} });
    expect(ctx.span.attributes).toEqual({});
  });
});
