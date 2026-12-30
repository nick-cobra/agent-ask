import { constants } from "node:fs";
import { open } from "node:fs/promises";

/**
 * Reads an ordinary file as text. Opening or reading something else, such as a
 * pipe, could wait without an end, so the opened file itself is checked.
 */
export async function readTextFile(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("not an ordinary file");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}
