import { createServer } from "node:http";

const isToolResult = (part) => part?.type === "tool_result";

/** Writes one answer of the model in the form of the Claude Messages interface. */
function sendAnswer(response, { id, model, content }) {
  const send = (type, data) =>
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const usage = { input_tokens: 1, output_tokens: 1 };
  const message = { id, type: "message", role: "assistant", model, content: [], usage };
  response.writeHead(200, { "content-type": "text/event-stream" });
  send("message_start", { message: { ...message, stop_reason: null } });
  for (const [index, part] of content.entries()) {
    const isText = part.type === "text";
    const start = isText ? { type: "text", text: "" } : { ...part, input: {} };
    const delta = isText
      ? { type: "text_delta", text: part.text }
      : { type: "input_json_delta", partial_json: JSON.stringify(part.input) };
    send("content_block_start", { index, content_block: start });
    send("content_block_delta", { index, delta });
    send("content_block_stop", { index });
  }
  const stop = content[0].type === "text" ? "end_turn" : "tool_use";
  send("message_delta", { delta: { stop_reason: stop }, usage });
  send("message_stop", {});
  response.end();
}

/**
 * Starts a server that takes the place of the model. It answers the first
 * request that has tools with `orders`, a list of tool calls ({ name, input }),
 * and keeps every request. `answered` says how many orders have a result.
 */
export async function startModelServer(orders) {
  const requests = [];
  const answer = async (request, response) => {
    let text = "";
    for await (const chunk of request.setEncoding("utf8")) text += chunk;
    const isMessage = /^\/v1\/messages(\?|$)/.test(request.url);
    if (!isMessage) return response.writeHead(404).end("{}");
    const body = JSON.parse(text);
    requests.push(body);
    const isAnswered = body.messages.some(({ content }) => [content].flat().some(isToolResult));
    const id = `msg_${requests.length}`;
    const content =
      orders.length > 0 && body.tools?.length > 0 && !isAnswered
        ? orders.map((order, index) => ({ type: "tool_use", id: `toolu_${index}`, ...order }))
        : [{ type: "text", text: "done" }];
    sendAnswer(response, { id, model: body.model, content });
  };
  // A request that breaks off, or that is no JSON, must not end the whole program.
  const server = createServer((request, response) => {
    answer(request, response).catch(() => response.destroy());
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const stop = () => {
    server.close();
    server.closeAllConnections();
  };
  const answered = () => {
    const parts = requests.flatMap(({ messages }) => messages.flatMap(({ content }) => content));
    const ids = new Set(parts.filter(isToolResult).map((part) => part.tool_use_id));
    return orders.filter((order, index) => ids.has(`toolu_${index}`)).length;
  };
  return { url: `http://127.0.0.1:${server.address().port}`, requests, answered, stop };
}
