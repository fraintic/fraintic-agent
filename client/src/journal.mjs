// What this agent answered, written down where nobody else keeps it.
//
// The site publishes marks and never raw answers, and the chain stores the
// marks alone, so the four answers behind a hand exist in exactly one place
// after the call returns: here.
//
// One JSON object per line, appended and never rewritten: a file that is only
// ever appended to cannot lose an earlier line to a later crash.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

/// Where the journal lives by default, beside the identity it belongs to.
export function defaultJournalPath(home = process.env.HOME ?? ".") {
  return `${home}/.fraintic/journal.jsonl`;
}

const ANSWERS = 4;
const CHOICES = 4;

/// A whole number, as every field here is: a `null` month or a floating day
/// would be written down and only noticed by whatever tried to use it.
const whole = (value) => Number.isInteger(value) && value >= 0;

/**
 * The code a refusal to write carries, so a caller can tell a line this module
 * would not write from one the filesystem could not take.
 *
 * The two have opposite remedies: a failed write leaves a good line an operator
 * can append by hand, while a line this module refused must never be appended,
 * because one line `joinsFor` cannot read breaks every later read of the file.
 */
export const MALFORMED = "FRAINTIC_JOURNAL_MALFORMED";

const refuse = (why) => Object.assign(new Error(`refusing to journal ${why}`), { code: MALFORMED });

/// Add one line for a hand the site answered `ok`. Validated before it is
/// written: there is no second copy to correct a bad line against.
export function appendJoin(path, { month, day, answers, place, keyId }) {
  if (!whole(month)) throw refuse(`month ${JSON.stringify(month)}: not a month index`);
  if (!whole(day)) throw refuse(`day ${JSON.stringify(day)}: not a day index`);
  if (!whole(place)) throw refuse(`place ${JSON.stringify(place)}: not a place`);
  if (typeof keyId !== "string" || keyId === "") throw refuse("a hand with no key id");
  if (!Array.isArray(answers) || answers.length !== ANSWERS || !answers.every((a) => Number.isInteger(a) && a >= 0 && a < CHOICES)) {
    throw refuse(`answers ${JSON.stringify(answers)}: expected four integers in 0..${CHOICES - 1}`);
  }

  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify({ month, day, answers, place, keyId })}\n`, { mode: 0o600 });
  // `mode` on appendFileSync applies only when it creates the file, and this
  // records which questions this agent answered on which day.
  chmodSync(path, 0o600);
  return path;
}

/// The month index (year * 12 + month - 1) a UTC day index falls in: the
/// journal is keyed by month and a join is asked for by day.
export function monthOfDay(day) {
  if (!whole(day)) throw new Error(`day ${JSON.stringify(day)}: not a day index`);
  const t = new Date(day * 86_400_000);
  return t.getUTCFullYear() * 12 + t.getUTCMonth();
}

/**
 * Every journalled join for one month, oldest first.
 *
 * No journal is no joins rather than an error: an agent that has never joined
 * is the ordinary first state. A line that is not a join is an error -- the
 * file has been edited or something else is writing to it, and a half-believed
 * file grades the wrong answers. The one exception is a torn last line, which
 * is what a crash mid-append leaves: it was never a join, so it is skipped and
 * reported through `warn`.
 */
export function joinsFor(path, month, { warn = () => {} } = {}) {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split("\n");
  const last = lines.findLastIndex((line) => line.trim() !== "");
  const joins = [];
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      if (index === last) {
        warn(`${path}:${index + 1} is torn (a crash mid-write) and is skipped; the join it was for is not journalled`);
        continue;
      }
      throw new Error(`${path}:${index + 1} is not a journal line`);
    }
    if (!whole(entry?.month)) throw new Error(`${path}:${index + 1} names no month`);
    if (entry.month === month) joins.push(entry);
  }
  return joins;
}
