// Failure codes, their fixed messages, and what must not be shown after a failure.

const MESSAGES = {
  "not-installed": "The program of the agent was not found.",
  "version-not-supported": "This version of the agent is not known to be safe on this system.",
  "signed-out": "The agent is not signed in.",
  "limit-reached": "The usage limit of the agent is reached.",
  "model-not-available": "The requested model did not answer, or another one answered too.",
  "timed-out": "The agent did not answer in time.",
  cancelled: "The call was cancelled.",
  "schema-not-supported": "The schema cannot be used.",
  "schema-mismatch": "The answer does not match the schema.",
  "answer-too-large": "The answer is too large.",
  "conversation-not-found": "The agent does not know this conversation.",
  "option-not-supported": "The agent does not support an option of this call.",
  other: "The agent failed.",
};

export const failureCodes = Object.freeze(Object.keys(MESSAGES));

/** What the command prints about a failure. */
export function failureText({ code, message, agentError }) {
  const first = `agent-ask: ${code}: ${message}`;
  return agentError ? `${first}\nThe agent said: ${agentError}` : first;
}

/** For the command: the text of an agent must not control the terminal. */
export function withoutControl(text) {
  return text.replace(
    /[\0-\x1f\x7f-\x9f]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * `detail` is text of the library or of the caller's schema, never of the agent. It is
 * left out when it is private, and so is the error of the agent. Each can also become
 * private together with the words before it. These words alone are not private.
 */
export function failure(
  code,
  { detail, isPrivate, agentError = "", agentState = "never-started", ...rest } = {},
) {
  const fixed = MESSAGES[code];
  const complete = detail ? `${fixed} ${detail.replace(/\.?$/, ".")}` : fixed;
  const print = (message, error) => failureText({ code, message, agentError: error });
  const isHidden = detail && isPrivate(print(complete), print(fixed));
  const message = isHidden ? fixed : complete;
  // The command prints it in another way than "--json".
  const isErrorHidden = [agentError, withoutControl(agentError)].some(
    (error) => error && isPrivate(print(message, error), print(message, " ")),
  );
  return {
    code,
    agentState,
    message,
    agentError: isErrorHidden ? "" : agentError,
    uncheckedText: "",
    uncheckedTextCut: false,
    ...rest,
  };
}

const LONG_ENOUGH = 8;
// Some texts end a line with a carriage return alone.
const LINE_END = /[\n\v\f\r\u0085\u2028\u2029]+/;
const MAX_ERROR_LENGTH = 500;
const MAX_CHECKED_LENGTH = 64_000;
const MAX_CHECK_MS = 100;

// A character such as an emoji can count twice in `length`.
const isLong = (text) => text.length >= 2 * LONG_ENOUGH || [...text].length >= LONG_ENOUGH;

/** The whole question and values, and the longer lines of every text. */
function listPrivateTexts({ question, instructions, values }) {
  const whole = [question, ...values].map((text) => text.trim());
  const lines = [question, ...instructions, ...values]
    .flatMap((text) => text.split(LINE_END))
    .map((line) => line.trim())
    .filter(isLong);
  return [...new Set([...whole, ...lines])].filter(Boolean);
}

/** The text as it stands between the quotes of a JSON string. */
const insideJson = (text) => JSON.stringify(text).slice(1, -1);

/** Reads the escapes of JSON once. */
function readEscapes(text) {
  const controls = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
  return text.replace(/\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g, (_, code, character) =>
    code ? String.fromCharCode(Number.parseInt(code, 16)) : (controls[character] ?? character),
  );
}

function countIn(text, part) {
  let count = 0;
  for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + 1)) count++;
  return count;
}

/**
 * Returns a function that says whether a text contains private text, also as JSON inside
 * of JSON. A text that is too long to check, or takes too long, counts as private. What
 * stands in `words`, the part that the library wrote, does not count.
 */
export function privacyCheck(secrets) {
  let texts;
  return (text, words = "") => {
    if (text.length > 2 * MAX_CHECKED_LENGTH || [...text].length > MAX_CHECKED_LENGTH) return true;
    const end = performance.now() + MAX_CHECK_MS;
    texts ??= listPrivateTexts(secrets);
    // The first layer is the text as "--json" prints it.
    let known = insideJson(words);
    for (let layer = insideJson(text); ;) {
      for (const item of texts) {
        if (layer.includes(item) && countIn(layer, item) > countIn(known, item)) return true;
        if (performance.now() > end) return true;
      }
      const inner = readEscapes(layer);
      if (inner === layer) return performance.now() > end;
      layer = inner;
      known = readEscapes(known);
    }
  };
}

/** The last line of an agent's error text, or nothing when it contains private text. */
export function lastErrorLine(text, isPrivate) {
  const line = text.split(LINE_END).findLast((item) => item.trim()) ?? "";
  if (isPrivate(line)) return "";
  // A character can count twice in "length".
  return [...line.slice(0, 2 * MAX_ERROR_LENGTH)].slice(0, MAX_ERROR_LENGTH).join("");
}
