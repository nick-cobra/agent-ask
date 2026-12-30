// An adapter for an agent that is reached over HTTP. No program is started, so
// there is nothing to limit: the agent sees only what is in the request.

const LIMIT_BYTES = 64 * 1024 * 1024;

/** The library cannot see the response, so the adapter keeps the limit of 64 MB. */
async function readJson(response) {
  const parts = [];
  let size = 0;
  for await (const part of response.body) {
    size += part.length;
    if (size > LIMIT_BYTES) return null;
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8"));
}

export function httpAgent({ url, fetch = globalThis.fetch }) {
  return {
    name: "http-example",
    supports: {
      folders: false,
      images: false,
      schema: false,
      conversations: false,
      effort: false,
      reportsModel: true,
    },
    async request(call, signal) {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: call.question, model: call.model }),
        signal,
      });
      if (response.status === 401) return { error: { code: "signed-out", text: "HTTP 401" } };
      if (response.status === 429) return { error: { code: "limit-reached", text: "HTTP 429" } };
      if (!response.ok) return { error: { text: `HTTP ${response.status}` } };
      const result = await readJson(response);
      if (!result) return { error: { text: "The response is longer than 64 MB." } };
      return { text: result.answer, model: result.model };
    },
  };
}

export default httpAgent({ url: process.env.HTTP_AGENT_URL });
