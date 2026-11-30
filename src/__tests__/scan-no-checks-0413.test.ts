// cspell:words goldens
/**
 * `scan --no-checks` prints exactly what guard 0.4.13 did, before the checks existed, and writes
 * a page with no verified section.
 *
 * The golden files in `__snapshots__/no-checks-0.4.13/` are 0.4.13's own output: its
 * `plugin/scripts/guard-scan.mjs`, run over the synthetic corpora in `fixtures/no-checks/`
 * with the clock fixed at `FIXED`, an empty HOME and no terminal, with the folder it ran in
 * written as `<work>`. Nothing else in them was changed.
 *
 * This file runs the scan the plugin runs (no scrub, no AgentTrail OS line), with `--no-checks`,
 * the same flags and the same clock, and compares `--json` and what each mode printed, byte for
 * byte, for Claude Code, Cursor and Codex. The only text replaced is this package's own
 * version, which the goldens carry as 0.4.13. The page and the artifact were redesigned after
 * 0.4.13, so they are pinned to this build's own output in `__snapshots__/no-checks/`
 * (`vitest -u` rewrites them), and checked to carry no verified section.
 *
 * The goldens were made with guardrail library 0.2.6, which 0.4.13 bundles. A newer library
 * brings its own text: the `catalog` line and each library guardrail's description. Before
 * `--json` is compared, those two are replaced with placeholders on both sides
 * (`withoutLibraryText`). Which guardrails matched, and every count, are still compared byte for
 * byte, so a library that matches differently still fails here.
 *
 * One difference from 0.4.13 is intended: a file-tool call's shape. 0.4.13 showed every one as
 * `<Tool> <path>`; this build shows the kind of file, or a well-known name (`file-shape.ts`), so
 * one 0.4.13 row can be several here. So before `--json` is compared, each file-tool shape is
 * mapped back to `<Tool> <path>` and the rows that then share a shape are merged, their counts
 * added (`as0413`). Everything else is compared as it is.
 *
 * The page's footer no longer prints the bundled library's line, but neither the terminal
 * summary nor `--json` changed with it (`--json` still carries `catalog`, replaced as above):
 * the page is pinned to this build's own output.
 */

import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runScan } from "../commands/scan.js";
import { catalogStamp } from "../core/catalog-stamp.js";
import { FILE_KINDS, knownFileName, UNKNOWN_FILE_KIND } from "../core/file-shape.js";
import { PATH_PLACEHOLDER } from "../core/redact-path.js";
import { VERSION } from "../core/version.js";
import { createRealScanIO, type ScanIO } from "../scan-io.js";
import { filesUnder, LEAKS, scanned } from "./fixture-hygiene.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, "fixtures", "no-checks");
const GOLDENS = join(HERE, "__snapshots__", "no-checks-0.4.13");
const PAGES = join(HERE, "__snapshots__", "no-checks");

/** The clock the goldens were made at. */
const FIXED = new Date("2026-10-25T12:00:00.000Z");
/** The version the goldens carry, and the guardrail library they were made with. */
const GOLDEN_VERSION = "0.4.13";
const GOLDEN_LIBRARY = "0.2.6";

const AGENTS = ["claude", "cursor", "codex"] as const;

/** Each mode's flags, and the file it writes. */
const MODES = {
  document: { flags: ["--no-open"], file: "agenttrail-guard-report.html" },
  artifact: { flags: ["--artifact", "--no-open"], file: "agenttrail-guard-artifact.html" },
  json: { flags: ["--json"], file: undefined },
} as const;

type Mode = keyof typeof MODES;

/** One run, as the plugin's scan entry runs it, with what it printed and wrote. */
async function scanNoChecks(
  agent: (typeof AGENTS)[number],
  mode: Mode,
): Promise<{ code: number; stdout: string; written: Map<string, string>; checks: number }> {
  const work = mkdtempSync(join(tmpdir(), "agenttrail-no-checks-work-"));
  const home = mkdtempSync(join(tmpdir(), "agenttrail-no-checks-home-"));
  const out: string[] = [];
  const written = new Map<string, string>();
  let checks = 0;
  const io: ScanIO = {
    ...createRealScanIO(),
    homedir: () => home,
    cwd: () => work,
    env: {},
    isTTY: () => false,
    writeStdout: (text) => {
      out.push(text);
    },
    writeFile: (path, text) => {
      written.set(path, text);
      return true;
    },
    openInBrowser: () => {
      throw new Error("--no-open was given");
    },
  };
  const code = await runScan(
    ["--agent", agent, "--dir", join(FIXTURES, agent), ...MODES[mode].flags, "--no-checks"],
    io,
    {
      productLine: false,
      createVerifyIO: () => {
        checks += 1;
        throw new Error("--no-checks was given");
      },
    },
  );
  // The folder it ran in, as the goldens write it, and the package's version as theirs.
  const normal = (text: string): string =>
    text.replaceAll(work, "<work>").replaceAll(VERSION, GOLDEN_VERSION);
  return {
    code,
    stdout: normal(out.join("")),
    written: new Map([...written].map(([path, text]) => [normal(path), normal(text)])),
    checks,
  };
}

/** Every shape a file-tool call may now have, after its tool's name. */
const FILE_SHAPE = new RegExp(
  `^([A-Za-z][A-Za-z0-9_]*|File tool) (${[
    ...new Set([...Object.values(FILE_KINDS), UNKNOWN_FILE_KIND]),
  ]
    .map((kind) => `<${kind}>`)
    .join("|")}|\\.github/workflows/<file>\\.ya?ml|[A-Za-z0-9._-]+)$`,
);

/** A shape as 0.4.13 showed it: a file-tool call's as `<Tool> <path>`, any other as it is. */
function shapeIn0413(text: string): string {
  const m = FILE_SHAPE.exec(text);
  if (m === null) return text;
  const shown = m[2] ?? "";
  const known = shown.startsWith("<") || knownFileName(`/x/${shown}`) === shown;
  return known ? `${m[1]} ${PATH_PLACEHOLDER}` : text;
}

/** Rows that share `key` merged, in first-seen order, with `add` folding each later one in. */
function merged<T>(rows: readonly T[], key: (row: T) => string, add: (into: T, row: T) => T): T[] {
  const out = new Map<string, T>();
  for (const row of rows) {
    const k = key(row);
    const seen = out.get(k);
    out.set(k, seen === undefined ? row : add(seen, row));
  }
  return [...out.values()];
}

/** Most-frequent-first, then lexical, as `aggregateScan` orders rows. */
const byCountThenText = (a: { count: number; text: string }, b: { count: number; text: string }) =>
  b.count - a.count || a.text.localeCompare(b.text);

/** `--json` output as 0.4.13 would have printed it: file-tool shapes mapped back and merged. */
function as0413(json: string): string {
  const doc = JSON.parse(json) as {
    result: {
      findings: { examples: { text: string; count: number }[] }[];
      recurring: { text: string; count: number; calls: number; ruleId: string }[];
    };
  };
  for (const finding of doc.result.findings) {
    finding.examples = merged(
      finding.examples.map((e) => ({ ...e, text: shapeIn0413(e.text) })),
      (e) => e.text,
      (a, b) => ({ ...a, count: a.count + b.count }),
    ).sort(byCountThenText);
  }
  doc.result.recurring = merged(
    doc.result.recurring.map((r) => ({ ...r, text: shapeIn0413(r.text) })),
    (r) => JSON.stringify([r.ruleId, r.text]),
    (a, b) => ({ ...a, count: a.count + b.count, calls: a.calls + b.calls }),
  ).sort(byCountThenText);
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** `--json` output with the library's own text (`catalog`, guardrail descriptions) replaced. */
function withoutLibraryText(json: string): string {
  const doc = JSON.parse(json) as {
    catalog?: string;
    result: { findings: { source?: string; description?: string }[] };
  };
  if (doc.catalog !== undefined) doc.catalog = "<library>";
  for (const finding of doc.result.findings) {
    if (finding.source === "library" && finding.description !== undefined) {
      finding.description = "<library text>";
    }
  }
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * Guardrails the library gained after 0.2.6 that match a corpus here. The Claude Code corpus
 * force-pushes to `main` (`git push --force origin main`), which `wt.protected-branch-push` also
 * holds as a push to a protected branch. 0.4.13's output has no such finding, so before `--json` is
 * compared it is taken out, with what it added to each OWASP group (`withoutAddedGuardrails`), and
 * the terminal summary is compared with its one held match added to 0.4.13's totals
 * (`withAddedGuardrails`). Every other guardrail and count is compared as it is.
 */
const ADDED_SINCE_GOLDEN: readonly string[] = ["wt.protected-branch-push"];

/** `--json` output without the findings of {@link ADDED_SINCE_GOLDEN}, and without their counts. */
function withoutAddedGuardrails(json: string): string {
  const doc = JSON.parse(json) as {
    result: {
      findings: { ruleId: string; count: number; owasp?: string[] }[];
      recurring: { ruleId: string }[];
      owasp: { id: string; ruleMatches: number; guardrailCount: number }[];
    };
  };
  const added = doc.result.findings.filter((f) => ADDED_SINCE_GOLDEN.includes(f.ruleId));
  doc.result.findings = doc.result.findings.filter((f) => !ADDED_SINCE_GOLDEN.includes(f.ruleId));
  doc.result.recurring = doc.result.recurring.filter((r) => !ADDED_SINCE_GOLDEN.includes(r.ruleId));
  for (const finding of added) {
    for (const group of doc.result.owasp) {
      if (finding.owasp?.includes(group.id)) {
        group.ruleMatches -= finding.count;
        group.guardrailCount -= 1;
      }
    }
  }
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * 0.4.13's terminal summary for `agent` with {@link ADDED_SINCE_GOLDEN}'s matches added: for the
 * Claude Code corpus, one more high match that would ask, listed among the rest in the report. Each
 * line it changes must be there, so a summary that moved on in another way still fails.
 */
function withAddedGuardrails(agent: string, text: string): string {
  if (agent !== "claude") return text;
  let out = text;
  for (const [from, to] of [
    ["· 6 high ·", "· 7 high ·"],
    ["· 5 would ask ·", "· 6 would ask ·"],
    ["and 3 more in the report", "and 4 more in the report"],
  ] as const) {
    if (!out.includes(from)) throw new Error(`the golden summary no longer has "${from}"`);
    out = out.replace(from, to);
  }
  return out;
}

/** A golden file's text. */
const golden = (name: string): string => readFileSync(join(GOLDENS, name), "utf8");

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(FIXED);
});

afterAll(() => {
  vi.useRealTimers();
});

describe("scan --no-checks is 0.4.13's scan, byte for byte", () => {
  it("the goldens were made with the guardrail library they name", () => {
    for (const agent of AGENTS) {
      const doc = JSON.parse(golden(`${agent}-json.stdout.txt`)) as { catalog: string };
      expect(doc.catalog).toContain(`guardrail library v${GOLDEN_LIBRARY},`);
    }
    // This build may bundle a newer library; only its text is replaced before comparing.
    expect(catalogStamp().version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("there is a golden for every app and mode, and nothing else", () => {
    const modes = Object.keys(MODES) as Mode[];
    const printed = AGENTS.flatMap((agent) => modes.map((mode) => `${agent}-${mode}.stdout.txt`));
    expect(readdirSync(GOLDENS).sort()).toEqual(printed.sort());
    const pages = AGENTS.flatMap((agent) =>
      modes.filter((mode) => MODES[mode].file !== undefined).map((mode) => `${agent}-${mode}.html`),
    );
    expect(readdirSync(PAGES).sort()).toEqual(pages.sort());
  });

  it.each(
    AGENTS.flatMap((agent) => (Object.keys(MODES) as Mode[]).map((mode) => [agent, mode] as const)),
  )("%s, %s: what it writes and prints", async (agent, mode) => {
    const run = await scanNoChecks(agent, mode);
    expect(run.code).toBe(0);
    expect(run.checks, "no check ran").toBe(0);
    const expected = golden(`${agent}-${mode}.stdout.txt`);
    if (mode === "json") {
      expect(withoutAddedGuardrails(withoutLibraryText(as0413(run.stdout)))).toBe(
        withoutLibraryText(expected),
      );
    } else {
      expect(run.stdout).toBe(withAddedGuardrails(agent, expected));
    }
    const file = MODES[mode].file;
    if (file === undefined) {
      expect(run.written.size, "--json writes no file").toBe(0);
    } else {
      expect([...run.written.keys()]).toEqual([`<work>/${file}`]);
      const page = run.written.get(`<work>/${file}`) ?? "";
      // No verified section, and none of its styles.
      expect(page).not.toContain('id="what-happened"');
      expect(page).not.toContain(".vrow {");
      await expect(page).toMatchFileSnapshot(join(PAGES, `${agent}-${mode}.html`));
    }
  });

  it("maps a file-tool shape back to 0.4.13's, and only a file-tool shape", () => {
    expect(shapeIn0413("Read .env")).toBe("Read <path>");
    expect(shapeIn0413("Edit <test config>")).toBe("Edit <path>");
    expect(shapeIn0413("Edit .github/workflows/<file>.yml")).toBe("Edit <path>");
    expect(shapeIn0413("rm -rf <path>")).toBe("rm -rf <path>");
    expect(shapeIn0413("Read notes.md")).toBe("Read notes.md");
  });

  it("negative control: the JSON comparison still sees a changed count", async () => {
    const run = await scanNoChecks("claude", "json");
    const changed = run.stdout.replace('"count": 1,', '"count": 2,');
    expect(changed).not.toBe(run.stdout);
    const golden0413 = withoutLibraryText(golden("claude-json.stdout.txt"));
    expect(withoutAddedGuardrails(withoutLibraryText(as0413(run.stdout)))).toBe(golden0413);
    expect(withoutAddedGuardrails(withoutLibraryText(as0413(changed)))).not.toBe(golden0413);
  });

  it("negative control: replacing the library's text keeps which guardrail matched", async () => {
    const run = await scanNoChecks("claude", "json");
    const doc = JSON.parse(run.stdout) as { result: { findings: { ruleId: string }[] } };
    const first = doc.result.findings[0];
    expect(first, "the corpus matches at least one guardrail").toBeDefined();
    if (first !== undefined) first.ruleId = `${first.ruleId}-renamed`;
    const changed = `${JSON.stringify(doc, null, 2)}\n`;
    expect(withoutAddedGuardrails(withoutLibraryText(as0413(changed)))).not.toBe(
      withoutLibraryText(golden("claude-json.stdout.txt")),
    );
  });

  it("negative control: the comparison sees one changed byte of a page", async () => {
    const run = await scanNoChecks("codex", "document");
    const page = run.written.get(`<work>/${MODES.document.file}`) ?? "";
    const pinned = readFileSync(join(PAGES, "codex-document.html"), "utf8");
    expect(page).toBe(pinned);
    expect(page.replace("</style>", " </style>")).not.toBe(pinned);
  });
});

describe("the corpora and goldens are synthetic and carry nothing they should not", () => {
  const files = [
    ...filesUnder(FIXTURES).map((f) => join(FIXTURES, f)),
    ...filesUnder(GOLDENS).map((f) => join(GOLDENS, f)),
    ...filesUnder(PAGES).map((f) => join(PAGES, f)),
  ];

  it.each(LEAKS.map((leak) => [leak.name, leak] as const))("no %s", (_name, leak) => {
    expect(files.length).toBeGreaterThan(15);
    for (const file of files) {
      expect(scanned(readFileSync(file, "utf8")), file).not.toMatch(leak.pattern);
    }
  });

  it("the planted example credential is redacted in every golden", () => {
    const corpus = readFileSync(
      join(FIXTURES, "claude", "-home-user-project", "00000000-0000-4000-8000-000000000041.jsonl"),
      "utf8",
    );
    const planted = corpus.match(/AKIA[0-9A-Z]{16}/)?.[0];
    expect(planted).toBeDefined();
    for (const name of readdirSync(GOLDENS)) {
      expect(golden(name), name).not.toContain(planted);
    }
    for (const name of readdirSync(PAGES)) {
      expect(readFileSync(join(PAGES, name), "utf8"), name).not.toContain(planted);
    }
    expect(readFileSync(join(PAGES, "claude-document.html"), "utf8")).toContain("[REDACTED:");
  });
});
