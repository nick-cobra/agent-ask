#!/usr/bin/env node
import { main } from "../src/cli.mjs";

const code = await main(process.argv.slice(2));
// What an adapter left open must not hold the command, but everything is printed first.
process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));
