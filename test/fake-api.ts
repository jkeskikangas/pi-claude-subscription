// A local stand-in for the Anthropic Messages API. It records every request the real Claude Code binary
// sends and answers from a function, so tests see exactly what the model would have seen without using one.
import http from "node:http";
import type { AddressInfo } from "node:net";

export type Block = { text: string } | { tool: string; id: string; args: object };
export interface FakeApi {
	url: string;
	/** Request body by the id of the response that answered it. */
	requests: Map<string, any>;
	close(): Promise<void>;
}

export async function fakeApi(answer: (body: any) => Block[]): Promise<FakeApi> {
	const requests = new Map<string, any>();
	const server = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (d) => (raw += d));
		req.on("end", () => {
			if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
				res.writeHead(404, { "content-type": "application/json" });
				res.end("{}");
				return;
			}
			const body = JSON.parse(raw);
			const id = `msg_fake_${requests.size}`;
			requests.set(id, body);
			const blocks = answer(body);
			const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
			res.writeHead(200, { "content-type": "text/event-stream" });
			const send = (data: any) => res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
			send({ type: "message_start", message: { id, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } });
			blocks.forEach((b, index) => {
				const tool = "tool" in b;
				send({ type: "content_block_start", index, content_block: tool ? { type: "tool_use", id: b.id, name: `mcp__pi__${b.tool}`, input: {} } : { type: "text", text: "" } });
				send({ type: "content_block_delta", index, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(b.args) } : { type: "text_delta", text: b.text } });
				send({ type: "content_block_stop", index });
			});
			send({ type: "message_delta", delta: { stop_reason: blocks.some((b) => "tool" in b) ? "tool_use" : "end_turn", stop_sequence: null }, usage });
			send({ type: "message_stop" });
			res.end();
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		requests,
		close: () =>
			new Promise((r) => {
				server.close(() => r());
				server.closeAllConnections();
			}),
	};
}

/** The conversation as one string per content block. */
export function flatten(messages: { role: string; content: string | any[] }[]): string[] {
	const blocks = (c: string | any[] | undefined) => (typeof c === "string" ? [{ type: "text", text: c }] : (c ?? []));
	const plain = (b: any) => (b.type === "image" ? `<image ${b.source.data}>` : b.text);
	return messages.flatMap((m) =>
		blocks(m.content).map((b: any) => {
			if (b.type === "tool_use") return `${m.role} call ${b.id}`;
			if (b.type === "tool_result") return `${m.role} result ${b.tool_use_id}${b.is_error ? " (error)" : ""}: ${blocks(b.content).map(plain).join("|")}`;
			return `${m.role}: ${plain(b)}`;
		}),
	);
}
