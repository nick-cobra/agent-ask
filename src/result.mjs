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

export function removeLongPrivateText(text, secrets) {
  // Longest first, so a part never destroys a longer text that contains it.
  const forms = [...new Set(privateTexts(secrets).long)].sort((a, b) => b.length - a.length);
  return forms.reduce((rest, form) => rest.replaceAll(form, "[removed]"), text);
}

const lastLine = (text) => text.split(/\r?\n/).findLast((line) => line.trim() !== "") ?? "";

/**
 * Removes the question, passed values and longer lines of the question and the
 * instructions from the last line of an agent's error text. Returns nothing when
 * a text that is too short to replace is in that line.
 */
export function cleanError(text, secrets) {
  const { whole, short } = privateTexts(secrets);
  const original = String(text ?? "").trimEnd();
  const line = lastLine(original);
  if (short.some((form) => line.includes(form))) return "";
  // A text with several lines must go before the last line is chosen.
  let rest = original;
  for (const item of whole.filter((item) => item.includes("\n"))) {
    const end = original.lastIndexOf(item) + item.length;
    const isInLastLine = original.includes(item) && end > original.length - line.length;
    if (item.length < LONG_ENOUGH && isInLastLine) return "";
    rest = rest.replaceAll(item, "[removed]");
  }
  return removeLongPrivateText(lastLine(rest), secrets).trim().slice(0, MAX_ERROR_LENGTH);
}
