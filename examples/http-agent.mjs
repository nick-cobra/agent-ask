// An adapter for an agent that is reached over HTTP. No program is started, so
// there is nothing to limit: the agent sees only what is in the request.
//
// The service of this example gets the question as JSON. It answers with plain
// text and names its model in the header "x-model".

// The library refuses a longer answer, so there is no reason to read more of it.
const LONGEST_ANSWER = 8 * 1024 * 1024;

async function readText(response) {
  const decoder = new TextDecoder();
  let text = "";
  // Leaving the loop early also ends the response.
  for await (const part of response.body ?? []) {
    text += decoder.decode(part, { stream: true });
    if (text.length > LONGEST_ANSWER) break;
  }
  return text;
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
      if (response.ok) {
        return { text: await readText(response), model: response.headers.get("x-model") };
      }
      await response.body?.cancel();
      const codes = { 401: "signed-out", 429: "limit-reached" };
      return { error: { code: codes[response.status], text: `HTTP ${response.status}` } };
    },
  };
}

export default httpAgent({ url: process.env.HTTP_AGENT_URL });
