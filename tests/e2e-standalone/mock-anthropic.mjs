// A stand-in for the Anthropic Messages API, so a real Claude Code session can
// run in an E2E test without a model or an API key. Claude Code itself runs
// unchanged and fires its hooks exactly as for a user; only the model replies
// are canned:
//   prompt contains "RUN: <command>" -> one Bash tool call running <command>
//   anything else (or a tool result)  -> a short text reply
// Every request body is kept in memory and exposed on GET /__requests (loopback
// only) so the test can read what the hooks fed back to the model (tool results,
// injected context) without writing HTTP request data to disk.
//
//   hivemind mock-anthropic.mjs <port-file>
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";

const portFile = process.argv[2];
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const recorded = [];

function textOf(content) {
  if (typeof content === "string") return content;
  return (content ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
}

function reply(body) {
  // One prompt per session: once any tool result is back, the turn is done.
  const messages = body.messages ?? [];
  const hasToolResult = messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result"));
  const prompt = messages.filter((m) => m.role === "user").map((m) => textOf(m.content)).join("\n");
  const run = /RUN: (.+)$/m.exec(prompt);
  const hasBash = (body.tools ?? []).some((t) => t.name === "Bash");
  if (!hasToolResult && run && hasBash) {
    return { type: "tool_use", id: `toolu_${Date.now()}`, name: "Bash", input: { command: run[1].trim(), description: "run the test command" } };
  }
  return { type: "text", text: hasToolResult ? "The command finished." : "Noted." };
}

function sse(res, block, model) {
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  send("message_start", { message: { id: `msg_${Date.now()}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage } });
  if (block.type === "text") {
    send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    send("content_block_delta", { index: 0, delta: { type: "text_delta", text: block.text } });
  } else {
    send("content_block_start", { index: 0, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } });
    send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
  }
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: block.type === "tool_use" ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
  send("message_stop", {});
  res.end();
}

const server = createServer((req, res) => {
  const url = req.url ?? "";
  if (req.method === "GET" && url === "/__requests") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(recorded));
    return;
  }
  const chunks = [];
  let size = 0;
  req.on("data", (c) => {
    size += c.length;
    if (size <= MAX_BODY_BYTES) chunks.push(c);
  });
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf-8");
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { /* not JSON */ }
    recorded.push({ url, body });
    if (req.method === "POST" && url.startsWith("/v1/messages/count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ input_tokens: 10 }));
      return;
    }
    if (req.method === "POST" && url.startsWith("/v1/messages")) {
      // The final reply (after a tool result) waits longer: it is what ends the session.
      const final = (body.messages ?? []).some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result"));
      setTimeout(() => answer(req, res, body), final ? Number(process.env.MOCK_FINAL_DELAY_MS ?? 10000) : Number(process.env.MOCK_DELAY_MS ?? 3000));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
});

// A real model takes seconds to answer. Claude Code in -p mode exits right after
// the last reply and stops async hooks still running, so an instant reply would
// cut off the capture hooks this test exists to check.
function answer(req, res, body) {
      const block = reply(body);
      const model = body.model ?? "claude-mock";
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        sse(res, block, model);
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: `msg_${Date.now()}`, type: "message", role: "assistant", model, content: [block], stop_reason: block.type === "tool_use" ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } }));
      }
}

server.listen(0, "127.0.0.1", () => {
  writeFileSync(portFile, String(server.address().port));
});
