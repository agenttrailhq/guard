// cspell:words acmecorp betaholdings clientco clientdb dbname mongosh nerdctl podman sftp
// cspell:words tokenvalue passvalue keyvalue apivalue clientvalue mytool awslocal GAHT
// cspell:words acmeq7k2m9p4w8r1t5y6u3v0xz ACMEQ7K2M9P4W8R1T5Y6U3V0XZ
/**
 * `core/redact-identifiers.ts` — the identifying names that are not path-shaped, and
 * the three-way composition `scan` actually uses.
 *
 * Every fence here carries a NEGATIVE CONTROL, for the reason `redact-path.test.ts`
 * gives: the failure this module guards against is silent. A redactor that stopped
 * biting would leave a suite of "the output does not contain the client's name"
 * assertions passing on a string that never contained one. So each case that asserts a
 * leak is gone also asserts the leak was there to begin with.
 *
 * The corpus is a table of real command shapes that survive `scrubText` and
 * `redactPaths` verbatim.
 */

import { describe, expect, it } from "vitest";
import {
  HOST_PLACEHOLDER,
  MESSAGE_PLACEHOLDER,
  NAME_PLACEHOLDER,
  redactIdentifiers,
} from "../core/redact-identifiers.js";
import { redactForReport } from "../core/scan-report.js";

/** The leaks, with what each one is supposed to become. */
const LEAKS: readonly (readonly [string, string, string])[] = [
  ["a container name", "docker exec acme-prod-db psql -U app", "docker exec <name> psql -U <user>"],
  ["a compose project name", "docker logs -f betaholdings_api_1", "docker logs -f <name>"],
  ["a compose service name", "docker compose up acme-billing", "docker compose up <name>"],
  [
    "a --name value",
    "docker run --rm --name clientco-scanner <path>",
    "docker run --rm --name <name> <path>",
  ],
  ["a network name", "docker network create acme_internal", "docker network create <name>"],
  ["a volume name", "docker volume rm acmecorp_pgdata", "docker volume rm <name>"],
  ["a --filter value", "docker ps --filter name=acme", "docker ps --filter name=<name>"],
  ["a kubectl namespace", "kubectl -n acme-prod get pods", "kubectl -n <name> get pods"],
  [
    "an internal host and a database name",
    "psql -h acme-prod.internal -d clientdb",
    "psql -h <host> -d <name>",
  ],
  ["an ssh login and host", "ssh deploy@acme-prod-01", "ssh <user>@<host>"],
  [
    "a free-text commit message",
    "git commit -m 'fix billing for AcmeCorp'",
    "git commit -m '<message>'",
  ],
  [
    "a commit identity set with git config",
    "git config user.name 'Priya at AcmeCorp'",
    "git config user.name '<user>'",
  ],
  [
    "a commit identity handed to git -c",
    "git -c user.email=priya@acme.dev commit -m 'x'",
    "git -c user.email=<user> commit -m '<message>'",
  ],
  [
    "a 1Password item id",
    "op item get acmeq7k2m9p4w8r1t5y6u3v0xz --fields credential --reveal",
    "op item get <name> --fields credential --reveal",
  ],
  ["a 1Password vault name", "op item list --vault AcmeClientVault", "op item list --vault <name>"],
  [
    "a pull-request title and body",
    `gh pr create --title "[ACME-12] billing" --body "for AcmeCorp"`,
    `gh pr create --title "<message>" --body "<message>"`,
  ],
  [
    "a heredoc body",
    "git commit -F - <<'EOF'\nfix billing for AcmeCorp\nEOF",
    "git commit -F - <<'EOF'\n<message>\nEOF",
  ],
];

describe("the known leaks", () => {
  it.each(LEAKS)("%s", (_label, input, expected) => {
    expect(redactIdentifiers(input)).toBe(expected);
  });

  it.each(LEAKS)("%s: the identifying substring was there and is gone", (_label, input) => {
    // The negative control for the table above, run over the same rows: an assertion
    // that `acme` is absent proves nothing unless `acme` was present.
    const identifying = /acme|beta|client/i;
    expect(input).toMatch(identifying);
    expect(redactIdentifiers(input)).not.toMatch(identifying);
  });
});

describe("the two neighboring commands, so the family is not over-read", () => {
  it("keeps the inner command of `docker exec` — the finding is worth reading", () => {
    // `redact-path.test.ts` draws this line: if the output reduces to placeholders
    // alone the finding stops being useful, and the fix is a shorter kept form.
    expect(redactIdentifiers("docker exec -it acme-db bash")).toBe("docker exec -it <name> bash");
  });

  it("keeps the inner command of `docker run` too, and still redacts the image", () => {
    expect(redactIdentifiers("docker run --rm ubuntu pnpm test")).toBe(
      "docker run --rm <name> pnpm test",
    );
  });

  it("re-arms on the inner command, so `psql -h` inside `docker exec` is still caught", () => {
    const input = "docker exec acme-db psql -h acme-prod.internal";
    expect(redactIdentifiers(input)).toBe("docker exec <name> psql -h <host>");
  });

  it("keeps the remote command of `ssh <host> '…'`, a stated residual", () => {
    expect(redactIdentifiers("ssh acme-prod-01 'systemctl restart api'")).toBe(
      "ssh <host> 'systemctl restart api'",
    );
  });
});

describe("what is deliberately untouched — the deny-list's other edge", () => {
  it.each([
    ["a command that is not on the list at all", "helm upgrade acme-api ./chart"],
    ["a bare dependency install", "npm install left-pad"],
    ["flags with no values", "git reset --hard"],
    ["a shell variable, so the coverage limit stays visible", "rm -rf $DIR"],
    ["a quoted string outside any known command", `echo "hello world"`],
    ["`-m` on a git subcommand where it is a boolean", "git log -m --stat"],
    ["`-d` outside the database clients", "ls -d build"],
    ["`-h` outside the database clients", "du -h build"],
    ["a bare scp operand, which is a file and not a host", "scp notes.md <path>"],
  ])("%s survives unchanged", (_label, input) => {
    expect(redactIdentifiers(input)).toBe(input);
  });

  it("the deny-list's failure mode is real and is not hidden", () => {
    // Named in the module header, asserted here so it cannot be quietly claimed as
    // covered later. `helm -n` is the same flag with the same meaning as `kubectl -n`
    // and this pass does not look at it.
    const input = "helm -n acme-prod list";
    expect(redactIdentifiers(input)).toBe(input);
    expect(redactIdentifiers(input)).toContain("acme-prod");
  });

  it("a command nested inside a quoted argument is not looked at, and that is stated", () => {
    // The third residual in the module header, pinned so it is a known gap rather than a
    // surprise. The whole quoted region is ONE word here, so nothing inside it is read as
    // a command. Recursing is a small change and is deliberately deferred until somebody
    // measures what it does to ordinary prose.
    const input = `bash -c "docker exec acme-db psql"`;
    expect(redactIdentifiers(input)).toBe(input);
    expect(redactIdentifiers(input)).toContain("acme-db");
  });
});

describe("shell structure", () => {
  it("a chained command starts a new command, so the second word is not an operand", () => {
    expect(redactIdentifiers("docker ps && kubectl -n acme-prod get pods")).toBe(
      "docker ps && kubectl -n <name> get pods",
    );
  });

  it("a newline is a boundary too — redaction runs BEFORE flatten", () => {
    const input = "docker logs acme-api\nkubectl -n acme-prod get pods";
    expect(redactIdentifiers(input)).toBe("docker logs <name>\nkubectl -n <name> get pods");
  });

  it("a pipe does not carry the family across", () => {
    expect(redactIdentifiers("docker ps -q | xargs docker rm acme-old")).toBe(
      "docker ps -q | xargs docker rm <name>",
    );
  });

  it("`sudo docker` is still docker", () => {
    expect(redactIdentifiers("sudo docker restart acme-api")).toBe("sudo docker restart <name>");
  });

  it("an operator glued to a word still breaks the command", () => {
    expect(redactIdentifiers("cleanup;docker volume rm acmecorp_pgdata")).toBe(
      "cleanup;docker volume rm <name>",
    );
  });

  it("a quoted message containing an operator is one word, not a boundary", () => {
    // Without quote awareness the `&&` inside the message would split it and the tail
    // would be read as a fresh command.
    expect(redactIdentifiers(`git commit -m 'build && deploy for AcmeCorp'`)).toBe(
      `git commit -m '<message>'`,
    );
  });

  it("an unterminated quote does not swallow the rest of the string", () => {
    // The runaway-quote direction matters: a quote that consumed everything after it
    // would bury `kubectl` inside one giant word, and a command word this pass cannot
    // see is a command word it cannot redact.
    const input = `echo 'oops && kubectl -n acme-prod get pods`;
    expect(redactIdentifiers(input)).toContain(`-n ${NAME_PLACEHOLDER}`);
    expect(redactIdentifiers(input)).not.toContain("acme-prod");
  });
});

describe("git message flags", () => {
  it.each([
    ["-m", "git commit -m 'fix billing for AcmeCorp'", "git commit -m '<message>'"],
    ["a short-flag cluster", "git commit -am 'fix for AcmeCorp'", "git commit -am '<message>'"],
    ["--message", "git tag -a v1 --message 'ship AcmeCorp'", "git tag -a v1 --message '<message>'"],
    ["--message=", "git commit --message='ship AcmeCorp'", "git commit --message=<message>"],
    ["an unquoted message", "git commit -m AcmeCorp-fix", "git commit -m <message>"],
    [
      "a repo-scoped call, where -C would otherwise eat the subcommand",
      "git -C build commit -m 'fix for AcmeCorp'",
      "git -C build commit -m '<message>'",
    ],
  ])("%s", (_label, input, expected) => {
    expect(redactIdentifiers(input)).toBe(expected);
  });

  it("a flag is never eaten as a message value", () => {
    // `-m` followed by another flag means the value was omitted; swallowing the flag
    // would redact the wrong thing and change what the command appears to do.
    expect(redactIdentifiers("git commit -m --amend")).toBe("git commit -m --amend");
  });
});

describe("totality and idempotency", () => {
  it("the empty string is returned unchanged", () => {
    expect(redactIdentifiers("")).toBe("");
  });

  it.each(LEAKS)("%s: running it twice changes nothing the second time", (_l, input) => {
    const once = redactIdentifiers(input);
    expect(redactIdentifiers(once)).toBe(once);
  });

  it("never overwrites a placeholder the earlier passes wrote", () => {
    // `-e FOO=<path>` has one marker saying a path was removed. Replacing the whole
    // assignment with `<name>` would delete it. The image after it is still redacted:
    // an assignment does not consume the operand slot, which is what keeps
    // `docker run -e FOO=bar ubuntu` from leaking the image.
    expect(redactIdentifiers("docker run -e FOO=<path> ubuntu")).toBe(
      "docker run -e FOO=<path> <name>",
    );
  });

  it("a placeholder still occupies its operand slot", () => {
    // Otherwise a second pass would promote `psql` into the container-name position.
    expect(redactIdentifiers("docker exec <name> psql -U <user>")).toBe(
      "docker exec <name> psql -U <user>",
    );
  });

  it("does not throw on a pathological string", () => {
    expect(() => redactIdentifiers(`docker exec ${"a".repeat(5000)}`)).not.toThrow();
    expect(() => redactIdentifiers(`git commit -m '${"'".repeat(2000)}`)).not.toThrow();
  });
});

describe("composition — the order scan uses", () => {
  it("the identifier pass runs LAST, so an image path is not read as an object name", () => {
    const command = "docker run --rm --name clientco-scanner ghcr.io/clientco/internal:latest";
    expect(command).toContain("clientco");
    const out = redactForReport(command);
    expect(out).toBe("docker run --rm --name <name> <path>");
    expect(out).not.toContain("clientco");
  });

  it("the two earlier passes alone do NOT catch it — the control for the composition", () => {
    // Each of the three is necessary; this is the half that proves the third one is.
    const command = "docker exec acme-prod-db psql -U app";
    expect(command).toContain("acme-prod-db");
    expect(redactForReport(command)).not.toContain("acme-prod-db");
  });

  it("a planted secret still becomes a placeholder, and the name still goes", () => {
    const command = "docker exec acme-prod-db psql 'postgresql://admin:hunter2@db.internal/app'";
    const out = redactForReport(command);
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("acme-prod-db");
  });

  it("a clean command survives all three untouched, end to end", () => {
    expect(redactForReport("git reset --hard")).toBe("git reset --hard");
  });

  it("the whole composition is idempotent", () => {
    const once = redactForReport("ssh deploy@acme-prod-01 'ls /srv/acme'");
    expect(redactForReport(once)).toBe(once);
    expect(once).toContain(HOST_PLACEHOLDER);
    expect(once).not.toContain("acme-prod-01");
  });

  it("the placeholders are the ones the report explains", () => {
    // The report's "Before you share this" section names each placeholder. A renamed
    // constant with no copy change would leave a reader looking at a marker the page
    // does not explain.
    expect(NAME_PLACEHOLDER).toBe("<name>");
    expect(HOST_PLACEHOLDER).toBe("<host>");
    expect(MESSAGE_PLACEHOLDER).toBe("<message>");
  });
});

describe("a secret handed as a flag value, in any command", () => {
  it.each([
    ["--token", "deploy --token tokenvalue", "deploy --token [REDACTED:secret:arg]"],
    ["--password", "mytool --password passvalue", "mytool --password [REDACTED:secret:arg]"],
    ["--key", "provider auth --key keyvalue", "provider auth --key [REDACTED:secret:arg]"],
    ["--api-key=", "call --api-key=apivalue", "call --api-key=[REDACTED:secret:arg]"],
    [
      "--client-secret",
      "login --client-secret clientvalue",
      "login --client-secret [REDACTED:secret:arg]",
    ],
  ])("%s is redacted even for a tool no family covers", (_label, input, expected) => {
    expect(redactIdentifiers(input)).toBe(expected);
  });

  it("does not eat a following flag as the secret value", () => {
    expect(redactIdentifiers("deploy --token --verbose")).toBe("deploy --token --verbose");
  });

  it("does not fire on a flag that merely names a namespace or a message", () => {
    expect(redactIdentifiers("kubectl --namespace acme-prod get pods")).toContain("--namespace");
    expect(redactIdentifiers("git commit --message hello")).not.toContain("[REDACTED:secret:arg]");
  });
});

describe("kubectl redacts resource-name operands, not just the namespace", () => {
  it.each([
    ["a resource name after a type", "kubectl get pods acme-web-7", "kubectl get pods <name>"],
    ["a namespace given as an operand", "kubectl get ns acme-prod", "kubectl get ns <name>"],
    ["a delete target", "kubectl delete deployment acme-api", "kubectl delete deployment <name>"],
  ])("%s", (_label, input, expected) => {
    expect(redactIdentifiers(input)).toBe(expected);
  });

  it("still keeps the verb and resource type, so the shape reads", () => {
    const out = redactIdentifiers("kubectl -n acme-prod get pods acme-web-7");
    expect(out).toBe("kubectl -n <name> get pods <name>");
    expect(out).not.toContain("acme");
  });
});

describe("a SQL statement handed to a database client is redacted whole", () => {
  it.each([
    ["-c", "psql -c 'SELECT * FROM customers'", "psql -c '<name>'"],
    ["-e", "mysql -e 'DROP TABLE clients'", "mysql -e '<name>'"],
    ["--command=", "psql --command='TRUNCATE orders'", "psql --command=<name>"],
  ])("%s", (_label, input, expected) => {
    expect(redactIdentifiers(input)).toBe(expected);
  });

  it("keeps the flag and replaces the login, so the shape stays readable", () => {
    expect(redactIdentifiers("psql -U app")).toBe("psql -U <user>");
  });
});

describe("a shell comment is redacted, in any command", () => {
  it("collapses a comment that names a branch, keeping the command", () => {
    expect(redactIdentifiers("git push origin main # switch to acme-prod later")).toBe(
      "git push origin main #<comment>",
    );
  });

  it("a `#` mid-word is an ordinary character, not a comment", () => {
    expect(redactIdentifiers("grep foo#bar file")).toBe("grep foo#bar file");
  });

  it("a bare `#` with no body is left alone", () => {
    expect(redactIdentifiers("echo done #")).toBe("echo done #");
  });

  it("redacts a comment on the second line of a chained command", () => {
    // Redaction runs before flatten, so the newline structure is still here.
    const out = redactIdentifiers("git status\ngit push # deploy acme-prod");
    expect(out).toBe("git status\ngit push #<comment>");
  });
});

describe("a UUID is redacted in any command", () => {
  const ORG = "123e4567-e89b-42d3-a456-426614174000";

  it.each([
    ["as a flag's value", `exporter setup --org ${ORG}`, "exporter setup --org <name>"],
    ["in a --flag=value word", `exporter setup --org=${ORG}`, "exporter setup --org=<name>"],
    ["in upper case", `run ${ORG.toUpperCase()}`, "run <name>"],
    [
      "inside a quoted JSON payload, keeping the rest",
      `curl -d '{"org":"${ORG}","plan":"team"}'`,
      `curl -d '{"org":"<name>","plan":"team"}'`,
    ],
    ["as a value a family keeps", `git -C ${ORG} status`, "git -C <name> status"],
  ])("%s", (_label, input, expected) => {
    expect(input.toLowerCase()).toContain("123e4567");
    expect(redactIdentifiers(input)).toBe(expected);
  });

  it("leaves a short hash and an ordinary hyphenated word alone", () => {
    expect(redactIdentifiers("git show 3f2a9c1e")).toBe("git show 3f2a9c1e");
    expect(redactIdentifiers("npm install left-pad")).toBe("npm install left-pad");
  });
});

describe("a heredoc body is redacted, whatever command reads it", () => {
  it.each([
    [
      "an unquoted delimiter",
      "cat <<EOF > notes.md\nclient AcmeCorp\nEOF",
      "cat <<EOF > notes.md\n<message>\nEOF",
    ],
    [
      "a double-quoted delimiter over several lines",
      'python3 - <<"PY"\nprint("acme")\nprint("beta")\nPY',
      'python3 - <<"PY"\n<message>\nPY',
    ],
    [
      "a tab-stripped <<- terminator",
      "cat <<-END\n\tfor AcmeCorp\n\tEND",
      "cat <<-END\n<message>\n\tEND",
    ],
    [
      "an indented terminator inside $(cat …), as agents write it",
      `x "$(cat <<'EOF'\n   Closes ACME-12\n   EOF\n   )"`,
      `x "$(cat <<'EOF'\n<message>\n   EOF\n   )"`,
    ],
    [
      "two heredoc operators on one line, read in order",
      "diff <(cat <<A\nacme one\nA\n) <(cat <<B\nbeta two\nB\n)",
      "diff <(cat <<A\n<message>\nA\n) <(cat <<B\n<message>\nB\n)",
    ],
  ])("%s", (_label, input, expected) => {
    expect(input).toMatch(/acme|beta/i);
    const out = redactIdentifiers(input);
    expect(out).toBe(expected);
    expect(out).not.toMatch(/acme|beta/i);
  });

  it("redacts to the end when the terminator is gone, as a long command capped by the engine is", () => {
    // Shell commands keep only their first MAX_DETAIL_LEN characters, so a long heredoc
    // arrives here with no terminator. Found on a real corpus: the body carried a ticket id.
    const input = `cat > <path> <<'BODY'\n## Result for ACME-12\nclient notes${"x".repeat(50)}`;
    const out = redactIdentifiers(input);
    expect(out).toBe("cat > <path> <<'BODY'\n<message>");
    expect(out).not.toMatch(/acme|client/i);
  });

  it.each([
    [
      "a one-line operator with no body, which may be text in a string",
      `echo "use << EOF for acme"`,
    ],
    ["a here-string, which has no body", `cat <<< "acme"`],
    ["an arithmetic shift", "echo $((1 << 2))"],
  ])("leaves %s alone", (_label, input) => {
    expect(redactIdentifiers(input)).toBe(input);
  });

  it("is idempotent", () => {
    const once = redactIdentifiers("git commit -F - <<'EOF'\nfix for AcmeCorp\nEOF");
    expect(redactIdentifiers(once)).toBe(once);
  });

  it("survives the full composition and the report's one-line flattening", () => {
    const out = redactForReport(
      "git commit -F - <<'EOF'\nchore: format for AcmeCorp [skip ci]\nEOF",
    )
      .replace(/\s+/g, " ")
      .trim();
    expect(out).toBe("git commit -F - <<'EOF' <message> EOF");
  });
});

describe("the 1Password and GitHub CLIs keep their verbs", () => {
  it.each([
    ["op signin", "op signin"],
    ["op whoami", "op whoami"],
    ["op read <path>", "op read <path>"],
    ["gh pr view 467", "gh pr view 467"],
    ["gh pr merge 467 --squash", "gh pr merge 467 --squash"],
  ])("%s survives unchanged", (input) => {
    expect(redactIdentifiers(input)).toBe(input);
  });

  it("stops at `op run --`, leaving the wrapped command readable", () => {
    expect(redactIdentifiers("op run --env-file prod.env -- npm start")).toBe(
      "op run --env-file <name> -- npm start",
    );
  });

  it("a known command after `op run --` is still read as itself", () => {
    expect(redactIdentifiers("op run -- docker exec acme-db psql")).toBe(
      "op run -- docker exec <name> psql",
    );
  });

  it("redacts the --title=value and short -t / -b forms of gh", () => {
    expect(redactIdentifiers("gh issue create --title=ACME -b 'for beta'")).toBe(
      "gh issue create --title=<message> -b '<message>'",
    );
  });
});

describe("a value slot is redacted whole, even when an earlier pass redacted part of it", () => {
  it.each([
    [
      "a commit message whose only scrubbed part is the co-author email",
      `git commit -m "fix ACME-12 billing\n\nCo-Authored-By: Claude <[REDACTED:pii:email]>"`,
      `git commit -m "<message>"`,
    ],
    [
      "a pull-request title that contains a placeholder-looking word",
      `gh pr create --title "Map<string> for AcmeCorp"`,
      `gh pr create --title "<message>"`,
    ],
    ["a SQL statement that held a path", `psql -c "COPY acme_users TO <path>"`, `psql -c "<name>"`],
  ])("%s", (_label, input, expected) => {
    expect(redactIdentifiers(input)).toBe(expected);
    expect(redactIdentifiers(input)).not.toMatch(/acme/i);
  });

  it("keeps a value that is already nothing but a placeholder, so a secret's marker survives", () => {
    expect(redactIdentifiers("deploy --token [REDACTED:secret:env]")).toBe(
      "deploy --token [REDACTED:secret:env]",
    );
    expect(redactIdentifiers(`git commit -m "<message>"`)).toBe(`git commit -m "<message>"`);
  });

  it("is still idempotent over the whole-value case", () => {
    const once = redactIdentifiers(`git commit -m "x <[REDACTED:pii:email]>"`);
    expect(redactIdentifiers(once)).toBe(once);
  });
});

describe("a 1Password setting passed through the environment", () => {
  it.each([
    ["an account", "export OP_ACCOUNT=ACMEQ7K2M9P4W8R1T5Y6U3V0XZ", "export OP_ACCOUNT=<name>"],
    [
      "a vault, before the command",
      "OP_VAULT=AcmeVault op item list",
      "OP_VAULT=<name> op item list",
    ],
  ])("%s", (_label, input, expected) => {
    expect(redactIdentifiers(input)).toBe(expected);
    expect(redactIdentifiers(input)).not.toMatch(/acme/i);
  });

  it("leaves a token the scrubber already replaced, and an unrelated variable, alone", () => {
    expect(redactIdentifiers("OP_SERVICE_ACCOUNT_TOKEN=[REDACTED:secret:env] op whoami")).toBe(
      "OP_SERVICE_ACCOUNT_TOKEN=[REDACTED:secret:env] op whoami",
    );
    expect(redactIdentifiers("NODE_ENV=production npm start")).toBe(
      "NODE_ENV=production npm start",
    );
  });
});

describe("cloud account identifiers", () => {
  const CF = "0123456789abcdef0123456789abcdef";
  const AWS = "123456789012";
  const CASES: readonly (readonly [string, string, string])[] = [
    [
      "a Cloudflare account id in the environment",
      `CLOUDFLARE_ACCOUNT_ID=${CF} npx wrangler deploy`,
      "CLOUDFLARE_ACCOUNT_ID=[REDACTED:pii:account] npx wrangler deploy",
    ],
    [
      "a Cloudflare account id as --account-id",
      `wrangler deploy --account-id ${CF}`,
      "wrangler deploy --account-id [REDACTED:pii:account]",
    ],
    [
      "a Cloudflare account id as --account-id=value",
      `wrangler deploy --account-id=${CF} --env prod`,
      "wrangler deploy --account-id=[REDACTED:pii:account] --env prod",
    ],
    [
      "an account_id config line",
      `echo 'account_id = "${CF}"' >> wrangler.toml`,
      `echo 'account_id = "[REDACTED:pii:account]"' >> wrangler.toml`,
    ],
    [
      "a prefixed Terraform variable for the account id",
      `TF_VAR_cloudflare_account_id=${CF} terraform plan`,
      "TF_VAR_cloudflare_account_id=[REDACTED:pii:account] terraform plan",
    ],
    [
      "an SSO account id",
      `SSO_ACCOUNT_ID=${AWS} ./login.sh`,
      "SSO_ACCOUNT_ID=[REDACTED:pii:account] <path>",
    ],
    [
      "a CF_ACCOUNT variable",
      `CF_ACCOUNT=${CF} wrangler whoami`,
      "CF_ACCOUNT=[REDACTED:pii:account] wrangler whoami",
    ],
    [
      "a bare 32-hex wrangler operand",
      `npx wrangler kv namespace list ${CF}`,
      "npx wrangler kv namespace list <name>",
    ],
    [
      "an AWS account number as --account",
      `aws s3 ls --account ${AWS} --region us-east-1`,
      "aws s3 ls --account [REDACTED:pii:account] --region us-east-1",
    ],
    [
      "an AWS account number as --account-id",
      `aws sts get-caller-identity --account-id=${AWS}`,
      "aws sts get-caller-identity --account-id=[REDACTED:pii:account]",
    ],
    [
      "an AWS account number in a slashless ARN",
      `aws sns publish --topic-arn arn:aws:sns:us-east-1:${AWS}:alerts`,
      "aws sns publish --topic-arn arn:aws:sns:us-east-1:[REDACTED:pii:account]:alerts",
    ],
    [
      "an AWS account environment variable",
      `AWS_ACCOUNT_ID=${AWS} ./deploy.sh`,
      "AWS_ACCOUNT_ID=[REDACTED:pii:account] <path>",
    ],
    [
      "a GCP project as --project",
      "gcloud run deploy api --project northwind-prod-481516",
      "gcloud run deploy api --project [REDACTED:pii:account]",
    ],
    [
      "a GCP project as --project=value",
      "bq ls --project=northwind-prod-481516",
      "bq ls --project=[REDACTED:pii:account]",
    ],
    [
      "a GCP project for gsutil",
      "gsutil ls --project northwind-prod-481516 gs://",
      "gsutil ls --project [REDACTED:pii:account] <path>",
    ],
    [
      "a GCP project for firebase",
      "firebase deploy --project northwind-prod-481516",
      "firebase deploy --project [REDACTED:pii:account]",
    ],
    [
      "a GCP project environment variable",
      "GOOGLE_CLOUD_PROJECT=northwind-prod-481516 node deploy.js",
      "GOOGLE_CLOUD_PROJECT=[REDACTED:pii:account] node deploy.js",
    ],
    [
      "the login of ssh -o User=",
      "ssh -o User=svcdeploy7 build-01 uptime",
      "ssh -o User=<user> <host> uptime",
    ],
    [
      "the login of a quoted ssh -o option",
      'ssh -o "User=svcdeploy7" build-01 uptime',
      'ssh -o "User=<user>" <host> uptime',
    ],
    [
      "the login of a glued ssh -oUser=",
      "ssh -oUser=svcdeploy7 build-01 uptime",
      "ssh -oUser=<user> <host> uptime",
    ],
  ];

  it.each(CASES)("redacts %s", (_name, input, expected) => {
    expect(redactForReport(input)).toBe(expected);
  });

  it.each(CASES)("is idempotent for %s", (_name, input) => {
    const once = redactForReport(input);
    expect(redactForReport(once)).toBe(once);
  });

  it.each([
    ["a bare 12-digit number", "echo 123456789012 > counter.txt"],
    ["a bare 32-hex string", "echo 0123456789abcdef0123456789abcdef > digest.txt"],
    [
      "a --project on a tool outside the Google Cloud family",
      "mytool build --project my-local-folder",
    ],
    ["an --account value that is not account-shaped", "mytool login --account acme-billing"],
    ["a 12-digit number inside an unrelated word", "echo order-123456789012-confirmed"],
    ["a git sha", "git show 3b8390f6a1c2d4e5f60718293a4b5c6d7e8f9012"],
  ])("leaves %s alone", (_name, input) => {
    expect(redactForReport(input)).toBe(input);
  });

  it("keeps an ssh option other than User", () => {
    expect(redactForReport("ssh -o StrictHostKeyChecking=no build-01 uptime")).toBe(
      "ssh -o StrictHostKeyChecking=no <host> uptime",
    );
  });

  it("redacts a secret handed to a flag whose name ends in -key", () => {
    expect(redactForReport("vendorcli sync --vendor-key abc123def456ghi")).toBe(
      "vendorcli sync --vendor-key [REDACTED:secret:arg]",
    );
  });
});

describe("names kept readable on purpose", () => {
  it.each([
    ["a branch given as a plain operand", "git push origin acme-billing-fix"],
    ["a branch created with switch -c", "git switch -c acme-billing-fix"],
    ["a branch deleted with -D", "git branch -D acme-billing-fix"],
    ["a folder after cd", "cd clientco-app && ls"],
    ["a folder given to git -C", "git -C clientco-app status"],
  ])("%s", (_name, input) => {
    expect(redactForReport(input)).toBe(input);
  });
});

describe("AWS IAM identity names are redacted, in every aws service", () => {
  const CASES: readonly (readonly [string, string, string, string])[] = [
    [
      "a user name, spaced",
      "aws iam create-access-key --user-name jane.doe-acmecorp",
      "aws iam create-access-key --user-name <user>",
      "jane.doe-acmecorp",
    ],
    [
      "a user name, as --user-name=value",
      "aws iam attach-user-policy --user-name=jane.doe-acmecorp --policy-arn <path>",
      "aws iam attach-user-policy --user-name=<user> --policy-arn <path>",
      "jane.doe-acmecorp",
    ],
    [
      "a double-quoted user name with a space",
      'aws iam add-user-to-group --group-name acme-admins --user-name "Jane Doe"',
      'aws iam add-user-to-group --group-name <group> --user-name "<user>"',
      "Jane Doe",
    ],
    [
      "a single-quoted user name, in the = form",
      "aws iam delete-login-profile --user-name='jane.doe'",
      "aws iam delete-login-profile --user-name='<user>'",
      "jane.doe",
    ],
    [
      "a renamed user",
      "aws iam update-user --user-name jane --new-user-name jane.doe-acmecorp",
      "aws iam update-user --user-name <user> --new-user-name <user>",
      "jane.doe-acmecorp",
    ],
    [
      "a role name after global options",
      "aws --profile <name> --region us-east-1 iam attach-role-policy --role-name acme-deploy --policy-arn <path>",
      "aws --profile <name> --region us-east-1 iam attach-role-policy --role-name <role> --policy-arn <path>",
      "acme-deploy",
    ],
    [
      "an instance profile name",
      "aws iam add-role-to-instance-profile --instance-profile-name acme-web --role-name acme-web-role",
      "aws iam add-role-to-instance-profile --instance-profile-name <role> --role-name <role>",
      "acme-web",
    ],
    [
      "a renamed group",
      "aws iam update-group --group-name acme-admins --new-group-name acme-owners",
      "aws iam update-group --group-name <group> --new-group-name <group>",
      "acme-owners",
    ],
    [
      "an inline policy name",
      "aws iam put-user-policy --user-name jane --policy-name acme-inline --policy-document <path>",
      "aws iam put-user-policy --user-name <user> --policy-name <name> --policy-document <path>",
      "acme-inline",
    ],
    [
      "a virtual MFA device name",
      "aws iam create-virtual-mfa-device --virtual-mfa-device-name jane-phone --outfile <path>",
      "aws iam create-virtual-mfa-device --virtual-mfa-device-name <name> --outfile <path>",
      "jane-phone",
    ],
    [
      "an account alias",
      "aws iam create-account-alias --account-alias acmecorp-prod",
      "aws iam create-account-alias --account-alias <name>",
      "acmecorp-prod",
    ],
    [
      "an MFA serial outside iam",
      "aws sts get-session-token --serial-number GAHT12345678 --token-code 123456",
      "aws sts get-session-token --serial-number <name> --token-code [REDACTED:secret:arg]",
      "GAHT12345678",
    ],
    [
      "a role name outside iam",
      "aws sso get-role-credentials --role-name AcmeAdmin --account-id <name>",
      "aws sso get-role-credentials --role-name <role> --account-id <name>",
      "AcmeAdmin",
    ],
    [
      "a user name through awslocal",
      "awslocal iam create-user --user-name jane.doe-acmecorp",
      "awslocal iam create-user --user-name <user>",
      "jane.doe-acmecorp",
    ],
    [
      "a user name after a chained command",
      "export AWS_REGION=us-east-1 && aws iam create-user --user-name jane.doe-acmecorp",
      "export AWS_REGION=us-east-1 && aws iam create-user --user-name <user>",
      "jane.doe-acmecorp",
    ],
  ];

  it.each(CASES)("%s", (_name, input, expected, leak) => {
    // Negative control: the name is there before the pass.
    expect(input).toContain(leak);
    const out = redactIdentifiers(input);
    expect(out).toBe(expected);
    expect(out).not.toContain(leak);
  });

  it.each(CASES)("is idempotent: %s", (_name, input) => {
    const once = redactIdentifiers(input);
    expect(redactIdentifiers(once)).toBe(once);
  });

  it("goes through the full composition the report uses", () => {
    expect(redactForReport("aws iam create-access-key --user-name jane.doe-acmecorp")).toBe(
      "aws iam create-access-key --user-name <user>",
    );
  });

  it("keeps an aws command that names no identity as it is", () => {
    for (const input of [
      "aws s3 ls s3://acme-bucket --recursive",
      "aws iam list-users --max-items 50",
      "aws ec2 describe-instances --region us-east-1",
    ]) {
      expect(redactIdentifiers(input)).toBe(input);
    }
  });

  it("does not read the flags outside an aws command", () => {
    expect(redactIdentifiers("mytool --user-name jane.doe-acmecorp")).toBe(
      "mytool --user-name jane.doe-acmecorp",
    );
    expect(redactIdentifiers("echo --role-name acme-deploy")).toBe("echo --role-name acme-deploy");
    expect(
      redactIdentifiers(
        "aws iam create-user --user-name jane ; mytool --user-name jane.doe-acmecorp",
      ),
    ).toBe("aws iam create-user --user-name <user> ; mytool --user-name jane.doe-acmecorp");
  });
});
