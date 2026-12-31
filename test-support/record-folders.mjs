// Loaded before the program. It writes the path of every new temporary folder to the
// file RECORD_FOLDERS, so that a test can look later whether the folder is gone.
import { appendFileSync } from "node:fs";
import promises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

const { mkdtemp } = promises;
promises.mkdtemp = async (...args) => {
  const folder = await mkdtemp(...args);
  if (process.env.RECORD_FOLDERS) appendFileSync(process.env.RECORD_FOLDERS, `${folder}\n`);
  return folder;
};
syncBuiltinESMExports();
