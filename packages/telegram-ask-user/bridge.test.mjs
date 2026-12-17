// Run with Node 22.19+ from this directory: node --test bridge.test.mjs
// No Telegram client, token, network, or real Pi session is used.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { registerBridge } from "./index.ts";

const question = {
	header: "主题",
	question: "选择主题？",
	multiSelect: false,
	options: ["亮色", "暗色"].map((label) => ({ label, description: `${label}说明`, hasPreview: false })),
};
const selected = (index) => ({ status: "selected", choiceId: `option:${index}` });
const answer = (index, ...options) => ({ questionIndex: index, optionIndexes: options });

function fake(t, mode = "tui") {
	const events = new EventEmitter();
	const lifecycle = new EventEmitter();
	const calls = [];
	const answers = [];
	const notices = [];
	const target = { chatId: 123, threadId: 42 };
	let unavailable = false;
	registerBridge(
		{
			on: lifecycle.on.bind(lifecycle),
			events: {
				on(name, fn) {
					events.on(name, fn);
					return () => events.off(name, fn);
				},
				emit: events.emit.bind(events),
			},
		},
		{
			async openTelegramChoice(request) {
				const { promise, resolve } = Promise.withResolvers();
				calls.push({ ...request, reply: resolve });
				if (unavailable) return { ok: false, reason: "target-unavailable" };
				return { ok: true, handle: { result: promise, generation: "session", target: { ...target } } };
			},
			async sendTelegramView(view, options) {
				notices.push({ view, options });
			},
		},
	);
	lifecycle.emit("session_start", {}, { mode });
	events.on("rpiv:ask-user:answer", (result) => answers.push(result));
	const shutdown = () => lifecycle.emit("session_shutdown");
	t.after(shutdown);
	return {
		calls,
		answers,
		notices,
		events,
		target,
		shutdown,
		offline() {
			unavailable = true;
		},
		prompt(toolCallId, ...questions) {
			events.emit("rpiv:ask-user:prompt", { toolCallId, questions });
		},
		async click(decision) {
			calls.at(-1).reply(decision);
			await tick();
		},
	};
}

test("one tap answers the original tool call in its instance, without a chat turn", async (t) => {
	const b = fake(t);
	b.prompt("q1", question);
	const [req] = b.calls;
	assert.deepEqual(req.scope, { kind: "instance" });
	assert.match(req.question, /选择主题？/);
	assert.match(req.question, /暗色说明/);
	assert.equal(req.choices[1].id, "option:1");
	assert.ok(req.timeoutMs > 0 && req.timeoutMs <= 900_000);
	await b.click(selected(1));
	assert.deepEqual(b.answers, [{ toolCallId: "q1", answers: [answer(0, 1)] }]);
	assert.ok(req.signal.aborted);
});

test("multi-select can toggle and undo; multi-question submits once in original order", async (t) => {
	const b = fake(t);
	b.prompt("q", question, { ...question, multiSelect: true });
	await b.click(selected(1));
	assert.match(b.calls.at(-1).question, /2\/2/);
	assert.ok(!b.calls.at(-1).choices.some((o) => o.id === "done"));
	await b.click(selected(0));
	assert.match(b.calls.at(-1).choices[0].label, /✓/);
	await b.click(selected(0));
	assert.doesNotMatch(b.calls.at(-1).choices[0].label, /✓/);
	await b.click(selected(1));
	await b.click(selected(0));
	assert.deepEqual(b.answers, []);
	await b.click({ status: "selected", choiceId: "done" });
	assert.deepEqual(b.answers, [{ toolCallId: "q", answers: [answer(0, 1), answer(1, 0, 1)] }]);
});

test("only an explicit phone cancellation declines a questionnaire", async (t) => {
	const b = fake(t);
	b.prompt("q", question, question);
	await b.click(selected(0));
	await b.click({ status: "cancelled" });
	assert.deepEqual(b.answers, [{ toolCallId: "q", cancel: true }]);
});

test("timeout, invalid choice, desktop handoff and offline transport leave the TUI open", async (t) => {
	const b = fake(t);
	for (const decision of [
		{ status: "expired" },
		{ status: "invalidated" },
		{ status: "aborted" },
		selected(99),
		{ status: "selected", choiceId: "local" },
		{ status: "selected", choiceId: "done" },
	]) {
		b.prompt("q", { ...question, multiSelect: true });
		await b.click(decision);
	}
	b.offline();
	b.prompt("offline", question);
	await tick();
	assert.deepEqual(b.answers, []);
});

test("TUI wins, duplicate prompts are ignored and concurrent calls stay separate", async (t) => {
	const b = fake(t);
	b.prompt("a", question);
	b.prompt("a", question);
	b.prompt("b", question);
	assert.equal(b.calls.length, 2);
	b.events.emit("rpiv:ask-user:blocked", { toolCallId: "a", active: false });
	assert.ok(b.calls[0].signal.aborted);
	assert.ok(!b.calls[1].signal.aborted);
	b.calls[0].reply(selected(0));
	await b.click(selected(1));
	assert.deepEqual(b.answers, [{ toolCallId: "b", answers: [answer(0, 1)] }]);
});

test("shutdown retires pending buttons and detaches listeners", async (t) => {
	const b = fake(t);
	b.prompt("q", question);
	b.shutdown();
	assert.ok(b.calls[0].signal.aborted);
	await b.click(selected(0));
	b.prompt("late", question);
	assert.equal(b.calls.length, 1);
	assert.deepEqual(b.answers, []);
});

test("a changed thread cannot submit part of an earlier questionnaire", async (t) => {
	const b = fake(t);
	b.prompt("q", question, question);
	b.target.threadId++;
	await b.click(selected(0));
	assert.ok(b.calls.at(-1).signal.aborted);
	await b.click(selected(1));
	assert.deepEqual(b.answers, []);
});

test("previews and oversized prompts only send a generic instance notice", async (t) => {
	const b = fake(t);
	const preview = { ...question.options[0], hasPreview: true };
	b.prompt("q", question, { ...question, options: [preview, question.options[1]] });
	b.prompt("long", { ...question, question: "x".repeat(5000) });
	await tick();
	assert.equal(b.calls.length, 0);
	assert.equal(b.notices.length, 2);
	for (const { view, options } of b.notices) {
		assert.deepEqual(options.scope, { kind: "instance" });
		assert.doesNotMatch(view.text, /主题|亮色|xxx/);
	}
	assert.deepEqual(b.answers, []);
});

test("malformed prompts, unrelated events and RPC dialogs are never forwarded", async (t) => {
	const b = fake(t);
	b.prompt("", question);
	b.prompt("q", { ...question, options: [null, null] });
	b.events.emit("permissions:ui_prompt", { toolCallId: "p", questions: [question] });
	const rpc = fake(t, "rpc");
	rpc.prompt("rpc", question);
	await tick();
	assert.equal(b.calls.length + rpc.calls.length + b.notices.length + rpc.notices.length, 0);
});
