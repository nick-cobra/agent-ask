#!/usr/bin/env node
import { version } from "../src/index.mjs";

const args = process.argv.slice(2);

if (args.length === 1 && args[0] === "--version") {
  console.log(version);
} else if (args.length === 1 && args[0] === "--help") {
  console.log("agent-ask: ask an AI coding agent for an opinion, without letting it change anything.");
} else {
  console.error("agent-ask: asking an agent is not available in this version yet.");
  process.exitCode = 2;
}
