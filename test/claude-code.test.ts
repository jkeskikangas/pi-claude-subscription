// The real bundled Claude Code binary against a local fake API: what it does to a transcript on resume
// decides what the model sees, and a scripted session cannot show that. Uses no login and no model.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { type AssistantMessage, type Message, type Model, normalizeContext, type ToolResultMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { AnchorRegistry } from "../src/anchors.ts";
import { assistantBlocks, readTranscript, userTurnBlocks } from "../src/convert.ts";
import { claudeModels } from "../src/models.ts";
import { API, ClaudeSdkProvider } from "../src/provider.ts";
import { type Block, type FakeApi, fakeApi, flatten } from "./fake-api.ts";

for (const k of Object.keys(process.env)) if (/^(ANTHROPIC_|CLAUDE)/.test(k)) delete process.env[k];
const home = mkdtempSync(join(tmpdir(), "home-"));
Object.assign(process.env, {
	HOME: home,
	CLAUDE_CONFIG_DIR: join(home, "claude"),
	CLAUDE_CODE_OAUTH_TOKEN: "dummy",
	// Nothing but the fake API is reachable.
	HTTPS_PROXY: "http://127.0.0.1:9",
	NO_PROXY: "127.0.0.1",
});

const sdkDir = join(import.meta.dirname, "..", "node_modules", "@anthropic-ai");
const bundled = existsSync(sdkDir) && readdirSync(sdkDir).some((d) => d.startsWith("claude-agent-sdk-"));
const skip = !bundled ? "no bundled Claude Code for this platform" : process.getuid?.() === 0 ? "Claude Code refuses bypassPermissions as root" : false;

const model = { ...claudeModels().find((m) => m.id === "claude-sonnet-5-5")!, api: API, provider: "claude-sdk", baseUrl: "" } as unknown as Model<any>;
const tool = (name: string) => ({ name, description: name, parameters: Type.Object({ path: Type.String() }) });
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 1 });
const result = (toolCallId: string, text: string, extra: Partial<ToolResultMessage> = {}): Message => ({ role: "toolResult", toolCallId, toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: 1, ...extra });
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/**
 * The conversation in a request, without what Claude Code adds to it: its environment as system messages,
 * and the source path after an image. A message typed mid-turn arrives as a system notice; it counts as the user's.
 */
function conversationOf(body: any): string[] {
	return flatten(body.messages).flatMap((b) => {
		const typed = /^system: The user sent a new message while you were working:\n(.*)\n/.exec(b);
		if (typed) return [`user: ${typed[1]}`];
		return b.startsWith("system: ") ? [] : [b.replace(/\|\[Image: source: [^\]]*\]/g, "")];
	});
}

describe("tool results through the real Claude Code", { skip }, () => {
	let api: FakeApi;
	let next: Block[] = [];
	const providers: ClaudeSdkProvider[] = [];
	const log: string[] = [];
	let calls = 0;

	before(async () => {
		// A process closed with parked calls reports them as failed and asks again; end that turn.
		api = await fakeApi((body) => (flatten(body.messages.slice(-1)).some((b) => b.includes("interrupted before a result")) ? [{ text: "closing" }] : next));
		process.env.ANTHROPIC_BASE_URL = api.url;
	});
	after(async () => {
		for (const p of providers) p.shutdown();
		await api.close();
	});

	function conversation() {
		const cwd = mkdtempSync(join(tmpdir(), "cwd-"));
		const registry = new AnchorRegistry(join(mkdtempSync(join(tmpdir(), "anch-")), "a.jsonl"));
		const start = () => {
			const p = new ClaudeSdkProvider({ registry, cwd: () => cwd, debug: (m) => log.push(m) });
			providers.push(p);
			return p;
		};
		return { start };
	}

	/** Wait until Claude Code has written the open calls to its transcript, as it has when real tools run. */
	async function persisted(toolId: string): Promise<void> {
		const root = join(home, "claude", "projects");
		for (;;) {
			const files = existsSync(root) ? readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".jsonl")) : [];
			if (files.some((f) => readFileSync(join(root, f), "utf8").includes(toolId))) return;
			await new Promise((r) => setTimeout(r, 20));
		}
	}

	/** One pi request. Asserts that the model was sent pi's transcript, block for block, and nothing else. */
	async function step(p: ClaudeSdkProvider, messages: Message[], reply: Block[], { tools = [tool("read")], systemPrompt = "SYSTEM" } = {}): Promise<AssistantMessage> {
		next = reply;
		const context = normalizeContext({ systemPrompt, tools, messages });
		const msg = (await p.streamSimple(model, context, { reasoning: "medium" as any }).result()) as AssistantMessage;
		assert.equal(msg.errorMessage, undefined);
		const body = api.requests.get(msg.responseId!);
		assert.ok(body, "the response came from the fake API");
		const expected = readTranscript(context).messages.map((m) => (m.role === "assistant" ? { role: "assistant", content: assistantBlocks(m, false) } : { role: "user", content: userTurnBlocks([m]) }));
		assert.deepEqual(conversationOf(body), flatten(expected));
		return msg;
	}

	/** A user turn answered with three parallel calls, and pi's results: one fine, one failed, one with an image. */
	async function openCalls(p: ClaudeSdkProvider): Promise<Message[]> {
		const [a, b, c] = ["a", "b", "c"].map((x) => `toolu_${calls}${x}`);
		calls++;
		const hist = [user("go")];
		hist.push(await step(p, hist, [{ text: "looking" }, ...[a, b, c].map((id) => ({ tool: "read", id, args: { path: id } }))]));
		await persisted(c);
		return [...hist, result(a, "contents of a"), result(b, "no such file", { isError: true }), result(c, "", { content: [{ type: "text", text: "a picture" }, { type: "image", data: PNG, mimeType: "image/png" }] })];
	}
	const forked = () => assert.ok(!log.some((m) => /failed|not found/.test(m)), log.join("\n"));
	const done: Block[] = [{ text: "done" }];

	it("a restart with open calls delivers every result once: parallel, failed and image", async () => {
		const c = conversation();
		const first = c.start();
		const hist = await openCalls(first);
		first.shutdown();
		const second = c.start();
		hist.push(await step(second, hist, done), user("next"));
		assert.equal(second.lastRoute, "resume");
		forked();
		await step(second, hist, done);
		assert.equal(second.lastRoute, "live");
	});

	it("a restart keeps a message typed while the tools ran", async () => {
		const c = conversation();
		const first = c.start();
		const hist = [...(await openCalls(first)), user("and hurry")];
		first.shutdown();
		const second = c.start();
		await step(second, hist, done);
		assert.equal(second.lastRoute, "resume");
		forked();
	});

	it("a live process takes the results before a message typed while the tools ran", async () => {
		const p = conversation().start();
		const hist = [...(await openCalls(p)), user("and hurry")];
		await step(p, hist, done);
		assert.equal(p.lastRoute, "live");
	});

	it("a tool-set change while calls are open", async () => {
		const p = conversation().start();
		const hist = await openCalls(p);
		await step(p, hist, done, { tools: [tool("read"), tool("extra")] });
		assert.equal(p.lastRoute, "resume");
		forked();
	});

	it("a system prompt change while calls are open", async () => {
		const p = conversation().start();
		const hist = await openCalls(p);
		await step(p, hist, done, { systemPrompt: "OTHER SYSTEM" });
		assert.equal(p.lastRoute, "synth");
	});

	it("a second provider instance takes over while the first still holds the open calls", async () => {
		const c = conversation();
		const hist = await openCalls(c.start());
		const second = c.start();
		await step(second, hist, done);
		assert.equal(second.lastRoute, "resume");
		forked();
	});

	it("an extension that keeps shortening older results in the request does not start a loop", async () => {
		const p = conversation().start();
		const hist = [user("go")];
		for (let i = 0; i < 6; i++) {
			// Each result is sent in full twice, then replaced, as a context hook does; pi's own history keeps it.
			const lastFull = hist.filter((m) => m.role === "assistant").at(-2);
			const cut = lastFull ? hist.indexOf(lastFull) : 0;
			const view = hist.map((m, k) => (m.role === "toolResult" && k < cut ? result(m.toolCallId, "(shortened)") : m));
			hist.push(await step(p, view, [{ tool: "read", id: `toolu_s${i}`, args: { path: `${i}` } }]), result(`toolu_s${i}`, `contents ${i}`));
		}
		assert.equal(p.lastRoute, "synth");
	});
});
