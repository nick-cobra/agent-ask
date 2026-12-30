// Failure codes, their fixed messages, and the cleaning of an agent's error line.

const MESSAGES = {
  "not-installed": "The program of the agent was not found.",
  "version-not-supported": "This version of the agent is not known to be safe on this system.",
  "signed-out": "The agent is not signed in.",
  "limit-reached": "The usage limit of the agent is reached.",
  "model-not-available": "The requested model did not answer.",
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

/** `detail` is text of the library or of the caller's schema, never of the agent. */
export function failure(code, { detail, agentState = "never-started", ...rest } = {}) {
  return {
    code,
    agentState,
    message: detail ? `${MESSAGES[code]} ${detail.replace(/\.?$/, ".")}` : MESSAGES[code],
    agentError: "",
    uncheckedText: "",
    uncheckedTextCut: false,
    ...rest,
  };
}

const LONG_ENOUGH = 8;
const MAX_ERROR_LENGTH = 500;

// An agent often prints its input as JSON, where some characters look different.
const formsOf = (text) => [text, JSON.stringify(text).slice(1, -1)];

/** Every private text, as whole texts and as the lines of longer ones. */
function privateTexts({ question, instructions, values }) {
  const whole = [question, ...values].flatMap((item) => [item, item.trim()]).filter(Boolean);
  const parts = [question, ...instructions, ...values]
    .flatMap((item) => item.split(/\r?\n/))
    .flatMap((item) => [item, item.trim()]);
  return {
    whole,
    short: whole.filter((item) => item.length < LONG_ENOUGH).flatMap(formsOf),
    long: [...whole, ...parts].filter((item) => item.length >= LONG_ENOUGH).flatMap(formsOf),
  };
}

export function hasPrivateText(text, secrets) {
  const { short, long } = privateTexts(secrets);
  return [...short, ...long].some((form) => text.includes(form));
}

/**
 * Removes the question, passed values and longer lines of the question and the
 * instructions from the last line of an agent's error text.
 */
export function cleanError(text, secrets) {
  const { whole, short, long } = privateTexts(secrets);
  // A text with several lines must go before the last line is chosen.
  let all = String(text ?? "");
  for (const item of whole.filter((item) => item.includes("\n"))) {
    if (item.length < LONG_ENOUGH && all.includes(item)) return "";
    all = all.replaceAll(item, "[removed]");
  }
  let line = all.split(/\r?\n/).findLast((item) => item.trim() !== "") ?? "";
  // Checked before anything is replaced in the line, because a short text can be
  // part of a longer one.
  if (short.some((form) => line.includes(form))) return "";
  // Longest first, so a part never destroys a longer text that contains it.
  for (const form of [...new Set(long)].sort((a, b) => b.length - a.length)) {
    line = line.replaceAll(form, "[removed]");
  }
  return line.trim().slice(0, MAX_ERROR_LENGTH);
}
