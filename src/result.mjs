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

/**
 * Removes the question, passed values and longer lines of the question and the
 * instructions from the last line of an agent's error text.
 */
export function cleanError(text, { question, instructions, values }) {
  const lines = String(text ?? "").split(/\r?\n/);
  let line = lines.findLast((item) => item.trim() !== "")?.trim() ?? "";
  const whole = [question.trim(), ...values.map((value) => value.trim())].filter(Boolean);
  const parts = [question, ...instructions]
    .flatMap((item) => item.split(/\r?\n/))
    .map((item) => item.trim())
    .filter((item) => item.length >= LONG_ENOUGH);
  // Longest first, so a part never destroys a longer text that contains it.
  const secrets = [...new Set([...whole, ...parts])].sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    // An agent often prints its input as JSON, where some characters look different.
    for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1)])) {
      if (!line.includes(form)) continue;
      if (secret.length < LONG_ENOUGH) return "";
      line = line.replaceAll(form, "[removed]");
    }
  }
  return line.slice(0, MAX_ERROR_LENGTH);
}
