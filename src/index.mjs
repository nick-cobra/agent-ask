import { readFileSync } from "node:fs";

/** The version in package.json, which is its only source. */
export const version = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

export { ask } from "./ask.mjs";
export { adapters } from "./adapters/index.mjs";
export { failureCodes } from "./result.mjs";
