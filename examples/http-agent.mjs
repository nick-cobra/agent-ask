// An adapter for an agent that is reached over HTTP. No program is started, so
// there is nothing to limit: the agent sees only what is in the request.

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
      const { answer, model } = await response.json();
      return { text: answer, model };
    },
  };
}

export default httpAgent({ url: process.env.HTTP_AGENT_URL });
