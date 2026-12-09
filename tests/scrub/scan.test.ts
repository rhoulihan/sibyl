import { describe, expect, it } from "vitest";
import { redactSecrets, SECRET_PATTERNS, scanForSecrets } from "../../src/scrub/scan";

// Fake secrets, assembled from pieces so no secret-shaped literal sits in the source
// (keeps secret scanners and push protection quiet). One per SECRET_PATTERNS type.
const SAMPLES: Record<string, string> = {
  "anthropic-key": ["sk-", "ant-", "api03-FAKEfakeFAKEfake0123456789"].join(""),
  "openai-key": ["sk-", "proj-FAKEfakeFAKEfake0123456789"].join(""),
  "github-token": ["gh", "p_", "FAKEfakeFAKEfake01234567890123456789"].join(""),
  "aws-access-key": ["AK", "IA", "FAKEFAKE01234567"].join(""),
  "google-api-key": ["AI", "za", "FAKEfakeFAKEfake0123456789_-ABCDEFG"].join(""),
  "slack-token": ["xo", "xb-", "0123456789-FAKEfake"].join(""),
  "stripe-live-key": ["sk_", "live_", "FAKEfakeFAKEfake01234567"].join(""),
  "private-key": ["-----BEGIN ", "RSA PRIVATE KEY-----"].join(""),
  "password-assignment": 'password = "hunter2hunter2"',
  "credential-url": ["postgres://", "admin:", "s3cr3tpass@"].join(""),
};

const GITHUB_PAT = ["github_", "pat_", "FAKEfakeFAKEfake_0123456789_FAKEfakeFAKEfake"].join("");

const PASSWORD = "hunter2hunter2";
const PRIVATE_KEY_BLOCK = [
  SAMPLES["private-key"],
  "MIIEFAKEfakeFAKEfake0123456789FAKEfakeFAKEfake",
  "FAKEfakeFAKEfake0123456789abcdFAKEfakeFAKE==",
  ["-----END ", "RSA PRIVATE KEY-----"].join(""),
].join("\n");
// Quoted assignments as they appear in code, shell and config files.
const QUOTED_PASSWORDS = `PGPASSWORD="${PASSWORD}" psql; password: "${PASSWORD}"; {"password": "${PASSWORD}"}`;
// Generated passwords with punctuation that is also JSON syntax: early (no 6-character run
// without it) and late (after a clean run that could be redacted alone, leaving the tail).
const PUNCTUATED_PASSWORDS = ["a,b{c}[d]e", "hunter2,{x}[y]9"];
const ASSIGNMENT_SHAPES: Record<string, (value: string) => string> = {
  "a quoted value": (v) => `password = "${v}"`,
  "an unquoted value": (v) => `PGPASSWORD=${v} psql`,
  "a JSON string value": (v) => JSON.stringify({ password: v }),
  "a quoted value in a JSONL string": (v) => JSON.stringify({ text: `password = "${v}"` }),
};
const PUNCTUATED_CASES = PUNCTUATED_PASSWORDS.flatMap((pw) =>
  Object.entries(ASSIGNMENT_SHAPES).map(([shape, of]) => [pw, shape, of] as const),
);

const allMatches = (text: string) =>
  SECRET_PATTERNS.flatMap(({ type, re }) => (text.match(re) ?? []).map((m) => `${type}: ${m}`));

describe("SECRET_PATTERNS", () => {
  it("has exactly one test sample per type", () => {
    const types = SECRET_PATTERNS.map((p) => p.type);
    expect(new Set(types).size).toBe(types.length);
    expect([...types].sort()).toEqual(Object.keys(SAMPLES).sort());
  });
});

describe("scanForSecrets", () => {
  it.each(Object.entries(SAMPLES))("detects a %s, and only that", (type, sample) => {
    expect(scanForSecrets(`before ${sample} after`)).toEqual([
      { type, count: 1, preview: `${sample.slice(0, 4)}…****` },
    ]);
  });

  it.each(Object.entries(SAMPLES))("never puts the full %s in the preview", (_type, sample) => {
    const [finding] = scanForSecrets(sample);
    expect(finding.preview).not.toContain(sample);
    expect(finding.preview).toMatch(/^.{4}…\*{4}$/);
  });

  it("reports one finding per type, counting every match and previewing the first", () => {
    const text = `push with ${GITHUB_PAT}, then ${SAMPLES["github-token"]}; aws ${SAMPLES["aws-access-key"]}`;
    expect(scanForSecrets(text)).toEqual([
      { type: "github-token", count: 2, preview: "gith…****" },
      { type: "aws-access-key", count: 1, preview: "AKIA…****" },
    ]);
  });

  it("finds quoted passwords inside a JSON string, as on a raw JSONL line", () => {
    const line = JSON.stringify({ text: QUOTED_PASSWORDS });

    expect(scanForSecrets(line)).toEqual([
      { type: "password-assignment", count: 3, preview: "PASS…****" },
    ]);
  });

  it("finds nothing in ordinary prose that mentions a password", () => {
    expect(scanForSecrets("set a strong password for the account")).toEqual([]);
  });

  it("does not take hyphenated words that contain sk- for OpenAI keys", () => {
    const words = [
      "docs/task-runner-integration-suite-long.md",
      "risk-assessment-matrix-for-q3-planning",
      "disk-usage-report-generator-tool-v2",
      JSON.stringify({ path: "src/task-scheduler-retry-backoff-policy.ts" }),
    ];
    for (const text of words) {
      expect(scanForSecrets(text), text).toEqual([]);
      expect(redactSecrets(text)).toBe(text);
    }
  });

  it("still finds an OpenAI key at a word boundary or right after a JSON escape", () => {
    const key = SAMPLES["openai-key"];
    for (const text of [
      key,
      `KEY=${key}`,
      `"${key}"`,
      JSON.stringify({ text: `export:\n${key}` }),
      JSON.stringify({ text: `a\t${key}` }),
    ]) {
      expect(scanForSecrets(text), text).toMatchObject([{ type: "openai-key", count: 1 }]);
    }
  });

  it("does not take a working-directory variable for a password", () => {
    for (const text of [
      "PWD=/home/user/project",
      "OLDPWD=/tmp/build",
      JSON.stringify({ env: "PWD=/home/user/project\nOLDPWD=/tmp" }),
      JSON.stringify({ pwd: "/home/user/project" }),
      "pwd: ~/projects/sibyl",
    ]) {
      expect(scanForSecrets(text), text).toEqual([]);
    }
    expect(scanForSecrets("pwd=hunter2hunter2")).toMatchObject([
      { type: "password-assignment", count: 1 },
    ]);
  });

  it("scans a long run of lower-case letters in linear time", () => {
    const started = performance.now();
    scanForSecrets(`${"a".repeat(200_000)} done`);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("redactSecrets", () => {
  it("replaces each match with a [REDACTED:<type>] marker", () => {
    expect(redactSecrets(`key ${SAMPLES["aws-access-key"]} end`)).toBe(
      "key [REDACTED:aws-access-key] end",
    );
  });

  it("keeps the key and its quotes, replacing only the password", () => {
    expect(redactSecrets(SAMPLES["password-assignment"])).toBe(
      'password = "[REDACTED:password-assignment]"',
    );
  });

  it("redacts a private key through its END marker, body included", () => {
    const text = `key:\n${PRIVATE_KEY_BLOCK}\ndone`;
    const expected = "key:\n[REDACTED:private-key]\ndone";

    expect(redactSecrets(text)).toBe(expected);
    expect(JSON.parse(redactSecrets(JSON.stringify({ text }))).text).toBe(expected);
  });

  it("redacts the body of a private key that has no END marker", () => {
    // Truncated tool output: the base64 lines after the header are the key.
    const [begin, line1, line2] = PRIVATE_KEY_BLOCK.split("\n");
    const text = `key:\n${begin}\n${line1}\n${line2}\n(output truncated)`;
    const expected = "key:\n[REDACTED:private-key]\n(output truncated)";

    expect(redactSecrets(text)).toBe(expected);
    const line = JSON.stringify({ text });
    expect(JSON.parse(redactSecrets(line)).text).toBe(expected);
    expect(JSON.parse(redactSecrets(JSON.stringify({ text: `${begin}\n${line1}` }))).text).toBe(
      "[REDACTED:private-key]",
    );
  });

  it("never runs a private-key redaction past the end of its JSON string", () => {
    const [begin, , , end] = PRIVATE_KEY_BLOCK.split("\n");
    const line = JSON.stringify({ a: `${begin} cut off`, b: ["x", `${end} y`] });

    expect(JSON.parse(redactSecrets(line))).toEqual({
      a: "[REDACTED:private-key] cut off",
      b: ["x", `${end} y`],
    });
  });

  it("leaves zero matches for every pattern", () => {
    const text = [...Object.values(SAMPLES), GITHUB_PAT].join("\nand ");
    expect(allMatches(text)).toHaveLength(Object.keys(SAMPLES).length + 1);

    const redacted = redactSecrets(text);

    expect(allMatches(redacted)).toEqual([]);
    for (const type of Object.keys(SAMPLES)) expect(redacted).toContain(`[REDACTED:${type}]`);
  });

  it("keeps a JSONL line parseable when the token sits inside a JSON string", () => {
    const line = JSON.stringify({
      type: "user",
      message: { role: "user", content: `push with ${SAMPLES["github-token"]} please` },
    });

    const parsed = JSON.parse(redactSecrets(line));

    expect(parsed.message.content).toBe("push with [REDACTED:github-token] please");
  });

  it("keeps a JSONL line parseable when a secret follows a JSON escape", () => {
    const url = SAMPLES["credential-url"];
    const line = JSON.stringify({ text: `connect:\n${url}db\tor\u001b${url}db` });

    const parsed = JSON.parse(redactSecrets(line));

    expect(parsed.text).toBe(
      "connect:\n[REDACTED:credential-url]db\tor\u001b[REDACTED:credential-url]db",
    );
  });

  it("keeps a JSONL line parseable when password is a JSON key", () => {
    const line = JSON.stringify({
      type: "tool_use",
      input: { password: PASSWORD, pwd: 12345678, x: 1 },
    });

    const redacted = redactSecrets(line);

    expect(JSON.parse(redacted).input).toEqual({
      password: "[REDACTED:password-assignment]",
      pwd: "[REDACTED:password-assignment]",
      x: 1,
    });
    expect(scanForSecrets(redacted)).toEqual([]);
  });

  it.each(PUNCTUATED_CASES)("finds and redacts all of %s as %s", (pw, _shape, of) => {
    const text = of(pw);

    expect(scanForSecrets(text)).toMatchObject([{ type: "password-assignment", count: 1 }]);
    expect(redactSecrets(text)).toBe(of("[REDACTED:password-assignment]"));
  });

  it("redacts a quoted password with spaces up to its closing quote", () => {
    const phrase = "correct horse battery staple";
    for (const of of [
      (v: string) => `password: "${v}"`,
      (v: string) => `password='${v}'`,
      (v: string) => JSON.stringify({ password: v }),
      (v: string) => JSON.stringify({ text: `db password = "${v}" here` }),
    ]) {
      const redacted = redactSecrets(of(phrase));
      expect(redacted).toBe(of("[REDACTED:password-assignment]"));
      expect(scanForSecrets(redacted)).toEqual([]);
    }
  });

  it("redacts quoted passwords inside a JSONL string", () => {
    const line = JSON.stringify({ text: QUOTED_PASSWORDS });

    const redacted = redactSecrets(line);

    expect(JSON.parse(redacted).text).toBe(
      QUOTED_PASSWORDS.replaceAll(PASSWORD, "[REDACTED:password-assignment]"),
    );
    expect(scanForSecrets(redacted)).toEqual([]);
  });

  it("keeps a JSONL line parseable with every sample inside it", () => {
    const line = JSON.stringify({ text: Object.values(SAMPLES).join("\n") });

    const redacted = redactSecrets(line);

    expect(() => JSON.parse(redacted)).not.toThrow();
    expect(scanForSecrets(redacted)).toEqual([]);
    for (const type of Object.keys(SAMPLES)) expect(redacted).toContain(`[REDACTED:${type}]`);
  });
});
