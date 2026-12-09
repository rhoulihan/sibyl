/** Control characters, line breaks included. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

/**
 * `text` as one line of at most `max` characters: control characters and line breaks become
 * spaces, runs of spaces collapse, and a cut ends with `…`. Card text is written by a model and
 * shown to other sessions, so a line break in it must not pass for a line of Sibyl's own.
 */
export function oneLine(text: string, max: number): string {
  const flat = text.replace(CONTROL, " ").replace(/ {2,}/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The calendar date (YYYY-MM-DD) of the ISO instant `iso` in the local time zone. Times are
 * stored in UTC, but a date shown to the user must be the one on their calendar: an evening in
 * the Americas is already the next day in UTC.
 */
export function localDate(iso: string): string {
  const date = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
