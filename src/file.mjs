import { constants } from "node:fs";
import { open } from "node:fs/promises";

/**
 * Reads an ordinary file as text. Opening or reading something else, such as a
 * pipe, could wait without an end, so the opened file itself is checked. Returns null
 * for a file with more than `limit` bytes, which is not read to its end.
 */
export async function readTextFile(path, limit = Infinity) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("not an ordinary file");
    const chunks = [];
    let size = 0;
    // The end is the place of the last byte, so this is one byte more than the limit.
    for await (const chunk of handle.createReadStream({ autoClose: false, end: limit })) {
      size += chunk.length;
      if (size > limit) return null;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await handle.close();
  }
}
