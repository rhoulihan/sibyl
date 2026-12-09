import type { ScrubFinding } from "../core/types";

/**
 * What the scrub check looks for. Every `re` is global: use it with `String.prototype.match`,
 * `matchAll` or `replace`, never with `RegExp.test`/`exec`, which keep state on global regexes.
 * A match that `ignore` accepts is not a secret: it is neither counted nor redacted.
 */
export const SECRET_PATTERNS: Array<{
  type: string;
  re: RegExp;
  ignore?: (match: string) => boolean;
}> = [
  { type: "anthropic-key", re: /sk-ant-[A-Za-z0-9_-]{20,}/g },
  // Starts at a word boundary, or right after a JSON escape (`\nsk-…` on a JSONL line), so
  // hyphenated words such as `task-runner-integration-suite` are not keys.
  {
    type: "openai-key",
    re: /(?:(?<![A-Za-z0-9_-])|(?<=\\[nrtbf]))sk-(?!ant-)[A-Za-z0-9_-]{20,}/g,
  },
  { type: "github-token", re: /gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,}/g },
  { type: "aws-access-key", re: /AKIA[0-9A-Z]{16}/g },
  { type: "google-api-key", re: /AIza[0-9A-Za-z_-]{35}/g },
  { type: "slack-token", re: /xox[baprs]-[A-Za-z0-9-]{10,}/g },
  { type: "stripe-live-key", re: /sk_live_[0-9A-Za-z]{24,}/g },
  // Runs on to the END marker, so the key body goes too. The body never crosses a bare `"`,
  // so on a JSONL line a header with no END in its own string cannot eat the line's structure.
  // With no END (truncated output), it takes the base64 lines that follow the header, each a
  // whole line, raw or joined by `\n` escapes inside a JSON string.
  {
    type: "private-key",
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:(?:[^"\\]|\\[\s\S])*?-----END [A-Z ]*PRIVATE KEY-----|(?:(?:(?:\\r)?\\n|\r?\n)[A-Za-z0-9+/=]+(?=\\[rn]|[\r\n"]|$))*)/g,
  },
  // Redaction replaces only the value; the named group (`keepQ`, `keep` or `jsonKey`) is the key
  // and any quote before the value. A quote may be JSON-escaped (`password=\"…\"` on a JSONL line).
  // - `keepQ`: a quoted value, redacted up to its closing quote, spaces and all.
  // - `keep`: the brief's value class, so `password = a,b{c}` is redacted whole. The lookahead
  //   after the key leaves a raw value after a quoted key and `:` to the `jsonKey` branch.
  // - `jsonKey` (`"pwd":12345678,`): the value also stops at `,` `[` `]` `{` `}`, so the JSON
  //   around it survives.
  // No value can start with `[REDACTED:`, so a marker never matches again. A bare `pwd` key must
  // not follow a letter (`OLDPWD`), and a `pwd` whose value is a path is a working directory.
  {
    type: "password-assignment",
    re: /(?<keepQ>(?:password|passwd|(?<![A-Za-z])pwd)(?:\\?["'])?\s*[:=]\s*(?<q>\\?["']))(?!\[REDACTED:)(?:(?!\k<q>)(?:[^\\\n]|\\[\s\S])){6,200}?(?=\k<q>)|(?<keep>(?:password|passwd|(?<![A-Za-z])pwd)(?!\\?["']\s*:\s*[^\s"'\\])(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?)(?!\[REDACTED:)[^\s"'\\]{6,}|(?<jsonKey>(?:password|passwd|(?<![A-Za-z])pwd)\\?["']\s*:\s*)[^\s"'\\,[\]{}]{6,}/gi,
    ignore: (match) => /^pwd\W*?[:=]\s*\\?["']?[/~]/i.test(match),
  },
  // The lookbehind stops a match from starting inside a JSON string escape (`\npostgres://`,
  // `\u001bhttps://`); redacting from there would leave a dangling `\` and break the JSONL line.
  // The scheme is bounded, so a long run of lower-case letters is scanned in linear time.
  {
    type: "credential-url",
    re: /(?<!\\(?:u[0-9a-fA-F]{0,3})?)[a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@"]+:[^\s@/"]+@/g,
  },
];

/** One finding per type found: how many matches, and a preview that never holds the secret. */
export function scanForSecrets(text: string): ScrubFinding[] {
  const findings: ScrubFinding[] = [];
  for (const { type, re, ignore } of SECRET_PATTERNS) {
    const matches = [...text.matchAll(re)].map(([match]) => match).filter((m) => !ignore?.(m));
    if (matches.length > 0) {
      findings.push({ type, count: matches.length, preview: `${matches[0].slice(0, 4)}…****` });
    }
  }
  return findings;
}

// A `jsonKey` with an unescaped quote (`"password":`) holds a raw JSON value such as a number, so
// its marker must be a JSON string for the line to stay valid.
const BARE_JSON_KEY = /(?<!\\)"\s*:\s*$/;

/**
 * Replaces every match with `[REDACTED:<type>]`, leaving any `keepQ`, `keep` or `jsonKey` group
 * in place.
 */
export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce(
    (out, { type, re, ignore }) =>
      out.replace(re, (...args) => {
        const match: string = args[0];
        if (ignore?.(match)) return match;
        // The groups object comes last, and only for patterns with named groups.
        const groups = args.at(-1);
        const keep: string =
          typeof groups === "object" ? (groups.keepQ ?? groups.keep ?? groups.jsonKey ?? "") : "";
        const marker = `[REDACTED:${type}]`;
        return keep + (BARE_JSON_KEY.test(keep) ? `"${marker}"` : marker);
      }),
    text,
  );
}
