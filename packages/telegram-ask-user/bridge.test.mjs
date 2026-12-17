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

function fake(t, mode = "tui", { delivery, updates, register = registerBridge, ui } = {}) {
	const events = new EventEmitter();
	const lifecycle = new EventEmitter();
	const calls = [];
	const answers = [];
	const notices = [];
	const target = { chatId: 123, threadId: 42 };
	let unavailable = false;
	register(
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
			...delivery,
		},
		updates,
	);
	lifecycle.emit("session_start", {}, { mode, ui });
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

const multi = { ...question, multiSelect: true };

let nextReplyId = 10_000;

function phone(t, { threaded = false, sendFailure, noEdit = false, register, firstId = 100, ui } = {}) {
	let handler;
	let current;
	let updateId = 0;
	const sends = [];
	const edits = [];
	const attempts = [];
	const b = fake(t, "tui", {
		register,
		ui,
		updates: {
			registerTelegramUpdateHandler(fn, options) {
				assert.deepEqual(options, { groupChatIds: [] });
				handler = fn;
				return () => {
					handler = undefined;
				};
			},
		},
		delivery: {
			async sendTelegramView(view, { scope }) {
				attempts.push(scope);
				if (sendFailure) return sendFailure;
				const messageIds = [firstId + sends.length];
				const handle = { target: { ...b.target }, generation: "session", messageIds };
				sends.push({ view, handle });
				current = view;
				return { ok: true, value: handle };
			},
			editTelegramView: noEdit
				? undefined
				: async (handle, view) => {
						edits.push({ handle, view });
						current = view;
						return b.editResult ?? { ok: true, value: handle };
					},
		},
	});
	if (!threaded) delete b.target.threadId;
	return Object.assign(b, {
		attempts,
		sends,
		edits,
		registered: () => !!handler,
		data(label) {
			return current.replyMarkup.inline_keyboard.flat().find((button) => label.test(button.text))
				?.callback_data;
		},
		message() {
			const { messageIds, target } = sends.at(-1).handle;
			return {
				message_id: messageIds[0],
				message_thread_id: target.threadId,
				date: 1,
				chat: { id: target.chatId, type: "private" },
			};
		},
		card() {
			return { ...b.message(), text: current.text, from: { id: 777, is_bot: true } };
		},
		async dispatch(update, controller = new AbortController()) {
			const verdict = await handler(
				{ update_id: ++updateId, ...update },
				{
					updateId,
					signal: controller.signal,
					isCurrent: () => !controller.signal.aborted,
					assertCurrent: () => controller.signal.throwIfAborted(),
				},
			);
			await tick();
			return verdict;
		},
		tap(data, overrides, controller) {
			const message = b.message();
			const query = {
				id: String(updateId + 1),
				from: { id: 123, is_bot: false },
				message,
				data,
				...overrides,
			};
			return b.dispatch({ callback_query: query }, controller);
		},
		input(text, overrides) {
			return {
				...b.message(),
				message_id: ++nextReplyId,
				from: { id: 123, is_bot: false },
				text,
				reply_to_message: b.card(),
				...overrides,
			};
		},
		reply(text, overrides, controller) {
			return b.dispatch({ message: b.input(text, overrides) }, controller);
		},
	});
}

function diagnostics() {
	const lines = [];
	const ui = {
		setWidget(key, value) {
			lines.push([key, value]);
		},
	};
	return {
		ui,
		check(...expected) {
			assert.deepEqual(
				lines.splice(0),
				expected.map((stage) => ["telegram-ask-user", stage && [`[AskUser] ${stage}`]]),
			);
		},
	};
}

test("one local widget traces native replies, toggles and answer emission without payloads", async (t) => {
	const { ui, check } = diagnostics();
	const b = phone(t, { ui, threaded: true });
	b.prompt("private-call", question, multi);
	await tick();
	check("Q1 ready");
	const first = b.card();
	await b.reply("private-first");
	check("Q1 reply → accepted → editing", "Q1 reply → accepted → edit ok", "Q2 ready");
	await b.reply("old", { reply_to_message: first });
	check("Q1 reply → rejected: inactive");
	await b.tap(b.data(/亮色/));
	check("Q2 button → edit ok");
	await b.reply("private-second");
	check("Q2 reply → accepted → editing", "Q2 reply → accepted → edit ok");
	assert.deepEqual(b.answers, []);
	await b.tap(b.data(/确认/));
	check("Q2 button → edit ok", "answer → emitted");
	assert.deepEqual(b.answers, [
		{
			toolCallId: "private-call",
			answers: [
				{ questionIndex: 0, text: "private-first" },
				{ ...answer(1, 0), text: "private-second" },
			],
		},
	]);
	assert.equal(await b.reply("late"), "consume");
	check();
	b.shutdown();
	check(undefined);
});

test("only correlated reply rejections appear, including a reply during a pending edit", async (t) => {
	const { ui, check } = diagnostics();
	const b = phone(t, { ui, threaded: true });
	b.prompt("private-call", multi);
	await tick();
	check("Q1 ready");
	let read = false;
	const ordinary = b.input("chat", { reply_to_message: undefined });
	Object.defineProperty(ordinary, "text", { get: () => (read = true) });
	assert.equal(await b.dispatch({ message: ordinary }), "pass");
	assert.equal(read, false);
	check();
	const card = b.card();
	for (const [reason, overrides] of [
		["partial-reference", { reply_to_message: undefined, quote: { text: card.text } }],
		["wrong-reference", { reply_to_message: { ...card, message_id: 888 } }],
		["identity", { from: { id: 987654, is_bot: false } }],
		["edited", { edit_date: 2 }],
		["topic", { message_thread_id: 99 }],
		["unsupported-format", { caption: "private-caption" }],
	]) {
		assert.equal(await b.reply("private-answer", overrides), "consume");
		check(`Q1 reply → rejected: ${reason}`);
	}
	const message = b.input("private-answer");
	assert.equal(await b.dispatch({ message, update_id: -1 }), "consume");
	assert.equal(await b.dispatch({ message }), "consume");
	check("Q1 reply → rejected: invalid-execution", "Q1 reply → rejected: duplicate");
	const pending = Promise.withResolvers();
	b.editResult = pending.promise;
	const toggle = b.tap(b.data(/亮色/));
	assert.equal(await b.reply("during edit"), "consume");
	pending.resolve({ ok: true, value: b.sends[0].handle });
	await toggle;
	b.events.emit("rpiv:ask-user:blocked", { toolCallId: "private-call", active: false });
	check("Q1 reply → rejected: busy");
	assert.deepEqual(b.answers, []);
});

test("reply edit failures expose only allowlisted codes, never transport data or exceptions", async (t) => {
	for (const code of ["stale-handle", "rate-limited", "message-unavailable", "unknown", "exception"]) {
		const { ui, check } = diagnostics();
		const b = phone(t, { ui });
		b.prompt("private-call", multi);
		await tick();
		const pending = Promise.withResolvers();
		b.editResult = pending.promise;
		const reply = b.reply("private-answer");
		if (code === "exception") pending.reject(new Error("private-error /private/path"));
		else pending.resolve({ ok: false, reason: code === "unknown" ? "private-reason\n123" : code });
		assert.equal(await reply, "consume");
		check("Q1 ready", "Q1 reply → accepted → editing", `Q1 reply → accepted → edit failed: ${code}`);
		assert.deepEqual(b.answers, []);
	}
});

test("a throwing diagnostic widget cannot change chat routing or the phone answer", async (t) => {
	const ui = {
		setWidget() {
			throw new Error("UI unavailable");
		},
	};
	const b = phone(t, { ui });
	b.prompt("call", question);
	await tick();
	assert.equal(await b.reply("chat", { reply_to_message: undefined }), "pass");
	assert.equal(await b.reply("edited", { edit_date: 1 }), "consume");
	assert.equal(await b.reply("answer"), "consume");
	assert.deepEqual(b.answers, [{ toolCallId: "call", answers: [{ questionIndex: 0, text: "answer" }] }]);
});

function changeByte(data, offset) {
	const prefix = "telegram-ask-user:2:";
	assert.ok(data.startsWith(prefix));
	const bytes = Buffer.from(data.slice(prefix.length), "base64url");
	bytes[offset] ^= 255;
	return prefix + bytes.toString("base64url");
}

test("native replies answer single questions immediately and multi questions only on fresh confirmation", async (t) => {
	const b = phone(t, { threaded: true });
	b.prompt("q", question, multi, multi);
	await tick();
	assert.match(b.card().text, /直接回复本消息即提交/);
	const first = b.input("  private-first\nline  ", { reply_to_message: { message_id: 100 } });
	assert.equal(await b.dispatch({ message: first }), "consume");
	assert.equal(b.sends.length, 2);
	assert.equal(await b.dispatch({ message: first }), "consume");
	await b.tap(b.data(/暗色/));
	const before = b.data(/确认/);
	const draft = b.input("private-draft");
	await b.dispatch({ message: draft });
	assert.ok(b.data(/✓ 2/));
	assert.match(b.card().text, /已添加自定义答案，再次回复可修改/);
	const outdated = b.data(/已选 2 项/);
	assert.ok(outdated);
	await b.reply("private-new");
	const fresh = b.data(/已选 2 项/);
	assert.notEqual(fresh, outdated);
	await b.dispatch({ message: draft });
	await b.tap(before);
	await b.tap(outdated);
	assert.equal(b.sends.length, 2);
	await b.tap(fresh);
	assert.equal(b.data(/确认/), undefined);
	await b.reply("private-only");
	await b.tap(b.data(/亮色/));
	await b.tap(b.data(/亮色/));
	const done = b.data(/已选 1 项/);
	assert.deepEqual(b.answers, []);
	await b.tap(done);
	await b.tap(done);
	await b.reply("private-late");
	const answers = [
		{ questionIndex: 0, text: "private-first\nline" },
		{ questionIndex: 1, optionIndexes: [1], text: "private-new" },
		{ questionIndex: 2, text: "private-only" },
	];
	assert.deepEqual(b.answers, [{ toolCallId: "q", answers }]);
	assert.doesNotMatch(JSON.stringify([...b.sends, ...b.edits]), /private-/);
	assert.equal(b.calls.length, 0);
});

test("ordinary chat passes; only a fresh direct private text reply can answer", async (t) => {
	const b = phone(t, { threaded: true });
	b.prompt("q", question);
	await tick();
	const card = b.card();
	const ordinary = { ...card, message_id: 800, text: "[问卷·看起来很像]" };
	assert.equal(await b.reply(card.text, { reply_to_message: undefined }), "pass");
	assert.equal(await b.reply("chat", { reply_to_message: ordinary }), "pass");
	const copy = { ...ordinary, text: card.text, from: { id: 123, is_bot: false } };
	assert.equal(await b.reply("chat", { reply_to_message: copy }), "pass");
	for (const invalid of [
		{ from: { id: 456, is_bot: false } },
		{ from: { id: 123, is_bot: true } },
		{ chat: { id: 123, type: "group" } },
		{ chat: { id: 456, type: "private" } },
		{ message_thread_id: 43 },
		{ message_thread_id: undefined },
		{ message_id: 0 },
		{ text: "   " },
		{ text: undefined, caption: "no" },
		{ rich_message: {} },
		{ forward_origin: {} },
		{ via_bot: {} },
		{ edit_date: 1 },
		{ external_reply: {} },
		{ reply_to_message: { ...card, text: b.sends[0].view.text } },
		{ reply_to_message: { ...card, message_thread_id: 43 } },
		{ reply_to_message: { ...card, chat: { id: 555, type: "private" } } },
		{ reply_to_message: { ...card, from: { id: 123, is_bot: false } } },
		{ reply_to_message: { ...card, reply_to_message: ordinary } },
	]) {
		assert.equal(await b.reply("not an answer", invalid), "consume");
	}
	assert.equal(await b.dispatch({ edited_message: b.input("edit") }), "consume");
	assert.equal(await b.dispatch({ update_id: -1, message: b.input("stale") }), "consume");
	assert.equal(b.edits.length, 1);
	await b.reply("valid");
	assert.deepEqual(b.answers, [{ toolCallId: "q", answers: [{ questionIndex: 0, text: "valid" }] }]);
});

test("concurrent questions bind replies to the original message and topic, not the last prompt", async (t) => {
	const b = phone(t, { threaded: true });
	b.prompt("a", question);
	await tick();
	const a = b.card();
	b.target.threadId++;
	b.prompt("b", question);
	await tick();
	const other = b.card();
	assert.equal(await b.reply("wrong", { reply_to_message: { message_id: a.message_id } }), "consume");
	await b.reply("a", { reply_to_message: a, message_thread_id: a.message_thread_id });
	await b.reply("b", { reply_to_message: other });
	assert.deepEqual(
		b.answers,
		["a", "b"].map((text) => ({ toolCallId: text, answers: [{ questionIndex: 0, text }] })),
	);
});

test("the leader passes live foreign replies, but not a cross-topic or expired reference", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1700000000000 });
	// Model the independent JS global of another instance without a Telegram client.
	const keys = ["route:v2", "history:v1"].map((name) => Symbol.for(`telegram-ask-user:${name}`));
	const saved = keys.map((key) => globalThis[key]);
	for (const key of keys) delete globalThis[key];
	const { registerBridge: register } = await import("./index.ts?other").finally(() => {
		keys.forEach((key, i) => {
			globalThis[key] = saved[i];
		});
	});
	const { ui, check } = diagnostics();
	const leader = phone(t, { threaded: true, register, ui, firstId: 900 });
	leader.prompt("local", multi);
	await tick();
	check("Q1 ready");
	const owner = phone(t, { threaded: true });
	owner.prompt("q", question);
	await tick();
	const message = owner.input("foreign");
	const partial = { ...owner.card(), text: undefined, reply_markup: owner.edits[0].view.replyMarkup };
	const keyboardOnly = owner.input("wrong", { message_thread_id: 43, reply_to_message: partial });
	assert.equal(await leader.dispatch({ message: keyboardOnly }), "consume");
	const quoted = owner.input("indirect", {
		reply_to_message: undefined,
		external_reply: {},
		quote: { text: owner.card().text },
	});
	assert.equal(await leader.dispatch({ message: quoted }), "consume");
	const wrong = owner.input("wrong", { message_thread_id: 43 });
	assert.equal(await leader.dispatch({ message: wrong }), "consume");
	assert.equal(await leader.dispatch({ message }), "pass");
	check();
	assert.equal(await owner.dispatch({ message }), "consume");
	assert.equal(owner.answers.length, 1);
	const edited_message = { ...message, reply_to_message: undefined };
	assert.equal(await leader.dispatch({ edited_message }), "consume");
	t.mock.timers.tick(900_000);
	assert.equal(await leader.dispatch({ message: owner.input("expired") }), "consume");
});

test("reload protects retired cards, edits and secondary references without retaining drafts", async (t) => {
	const a = phone(t);
	a.prompt("a", multi);
	await tick();
	const draft = a.input("private-draft");
	await a.dispatch({ message: draft });
	a.shutdown();
	const { registerBridge: register } = await import("./index.ts?reload-replies");
	const b = phone(t, { register, firstId: 101 });
	b.prompt("b", multi);
	await tick();
	const parent = { ...draft, reply_to_message: undefined };
	assert.equal(await b.dispatch({ edited_message: parent }), "consume");
	for (const reply_to_message of [draft.reply_to_message, { message_id: 100 }, parent]) {
		assert.equal(await b.reply("private-late", { reply_to_message }), "consume");
	}
	const external = { reply_to_message: undefined, external_reply: parent };
	assert.equal(await b.reply("private-late", external), "consume");
	assert.equal(b.edits.length, 1);
	assert.equal(b.data(/确认/), undefined);
	assert.deepEqual(b.answers, []);
});

test("late native replies cannot win a race against the TUI, a lost fence or a rebound delivery", async (t) => {
	for (const winner of ["tui", "fence", "delivery"]) {
		const { ui, check } = diagnostics();
		const b = phone(t, { ui });
		b.prompt("q", question);
		await tick();
		const edit = Promise.withResolvers();
		b.editResult = edit.promise;
		const controller = new AbortController();
		const button = b.data(/亮色/);
		const reply = b.reply("private-late", {}, controller);
		check("Q1 ready", "Q1 reply → accepted → editing");
		await b.tap(button);
		assert.equal(b.edits.length, 2);
		if (winner === "tui") b.events.emit("rpiv:ask-user:blocked", { toolCallId: "q", active: false });
		if (winner === "fence") controller.abort();
		const handle = b.sends[0].handle;
		edit.resolve({ ok: true, value: winner === "delivery" ? { ...handle, generation: "other" } : handle });
		assert.equal(await reply, "consume");
		assert.equal(await b.reply("private-retry"), "consume");
		if (winner === "tui") check();
		if (winner === "fence") check("Q1 reply → accepted → edit ok → invalid-execution");
		if (winner === "delivery") check("Q1 reply → accepted → edit failed: binding-changed");
		assert.deepEqual(b.answers, []);
		assert.doesNotMatch(JSON.stringify(b.edits), /private-/);
	}
});

test("status and footer fit one card at the prompt limit; an oversized prompt stays local", async (t) => {
	const b = phone(t);
	b.prompt("base", multi);
	await tick();
	const length = b.card().text.split("\n\n已选")[0].length;
	const prompt = { ...multi, question: multi.question + "x".repeat(4000 - length) };
	b.prompt("limit", prompt);
	await tick();
	await b.reply("private-only");
	assert.ok(b.data(/确认/));
	assert.ok(b.card().text.length <= 4096);
	b.prompt("long", { ...prompt, question: `${prompt.question}x` });
	await tick();
	assert.doesNotMatch(b.sends.at(-1).view.text, /主题|xxx|直接回复/);
});

test("Classic multi-select edits one message, undoes, and confirms before the next question", async (t) => {
	const b = phone(t);
	b.prompt("private-tool-id", multi, question);
	await tick();
	assert.deepEqual(b.attempts, [{ kind: "instance" }]);
	assert.match(b.sends[0].view.text, /准备/);
	assert.match(b.edits[0].view.text, /已选 0 项/);
	assert.equal(b.sends[0].view.replyMarkup, undefined);
	assert.equal(b.data(/确认/), undefined);
	for (const { callback_data: data } of b.edits[0].view.replyMarkup.inline_keyboard.flat()) {
		assert.equal(Buffer.byteLength(data), 64);
		assert.doesNotMatch(data, /private-tool-id|主题|亮色|暗色/);
	}
	const first = b.data(/亮色/);
	assert.equal(await b.tap(changeByte(first, 32)), "consume");
	assert.equal(b.edits.length, 1);
	assert.equal(await b.tap(first, { id: "toggle" }), "consume");
	assert.ok(b.data(/✓ 1/));
	assert.ok(b.data(/已选 1 项/));
	assert.equal(await b.tap(first), "consume");
	assert.equal(await b.tap(b.data(/确认/), { id: "toggle" }), "consume");
	assert.equal(b.edits.length, 2);
	await b.tap(b.data(/亮色/));
	assert.equal(b.data(/确认/), undefined);
	await b.tap(b.data(/暗色/));
	await b.tap(b.data(/亮色/));
	const done = b.data(/已选 2 项/);
	await Promise.all([b.tap(done), b.tap(done)]);
	assert.equal(b.edits.length, 7);
	assert.equal(b.sends.length, 2);
	for (const { view, handle } of b.edits.slice(0, -1)) {
		assert.equal(handle, b.sends[0].handle);
		assert.match(view.text, /选择主题？/);
	}
	assert.equal(b.edits.at(-2).view.replyMarkup, undefined);
	assert.equal(b.calls.length, 0);
	assert.deepEqual(b.answers, []);
	await b.tap(b.data(/暗色/));
	assert.deepEqual(b.answers, [{ toolCallId: "private-tool-id", answers: [answer(0, 0, 1), answer(1, 1)] }]);
});

test("a final Classic confirmation completes the questionnaire exactly once", async (t) => {
	const b = phone(t);
	b.prompt("q", question, multi);
	await tick();
	await b.tap(b.data(/亮色/));
	await b.tap(b.data(/暗色/));
	const done = b.data(/确认/);
	await b.tap(done);
	await b.tap(done);
	assert.deepEqual(b.answers, [{ toolCallId: "q", answers: [answer(0, 0), answer(1, 1)] }]);
});

test("only live operator callbacks on the exact private message can act; stale controls stay consumed", async (t) => {
	const b = phone(t);
	b.prompt("q", multi);
	await tick();
	const cancel = b.data(/取消整份/);
	assert.equal(await b.tap("other:cancel"), "pass");
	const message = { message_id: 100, date: 1, chat: { id: 123, type: "private" } };
	for (const invalid of [
		{ id: " " },
		{ id: 1 },
		{ message: null },
		{ message: { ...message, message_id: 100n } },
		{ from: { id: 999, is_bot: false } },
		{ from: { id: 123, is_bot: true } },
		{ message: { ...message, message_id: 101 } },
		{ message: { ...message, message_thread_id: 42 } },
		{ message: { ...message, chat: { id: 999, type: "private" } } },
		{ message: { ...message, chat: { id: 123, type: "group" } } },
		{ message: { ...message, date: 0 } },
	]) {
		assert.equal(await b.tap(cancel, invalid), "consume");
	}
	const stale = new AbortController();
	stale.abort();
	assert.equal(await b.tap(cancel, {}, stale), "consume");
	assert.equal(b.edits.length, 1);
	await b.tap(cancel);
	assert.equal(await b.tap(cancel), "consume");
	assert.deepEqual(b.answers, [{ toolCallId: "q", cancel: true }]);
	assert.equal(b.edits.length, 2);
});

test("Threaded multi-select binds one editable instance message per question", async (t) => {
	const b = phone(t, { threaded: true });
	b.prompt("q", multi, multi);
	await tick();
	for (const label of [/暗色/, /亮色/]) {
		const { handle, view } = b.sends.at(-1);
		assert.equal(view.replyMarkup, undefined);
		assert.equal(b.edits.at(-1).handle, handle);
		await b.tap(b.data(label));
		await b.tap(b.data(/确认/));
	}
	assert.deepEqual(b.attempts, [{ kind: "instance" }, { kind: "instance" }]);
	assert.equal(b.sends.length, 2);
	assert.equal(b.calls.length, 0);
	assert.deepEqual(b.answers, [{ toolCallId: "q", answers: [answer(0, 1), answer(1, 0)] }]);
});

test("foreign controls pass only on their original thread and message; concurrent calls stay separate", async (t) => {
	const b = phone(t, { threaded: true });
	b.prompt("a", multi);
	await tick();
	const a = b.data(/亮色/);
	const message = b.message();
	const foreign = changeByte(a, 0);
	assert.equal(await b.tap(foreign), "pass");
	assert.equal(await b.tap("telegram-ask-user:legacy:0"), "pass");
	assert.equal(await b.tap("telegram-ask-user:2:bad"), "consume");
	for (const data of [a, foreign]) {
		assert.equal(await b.tap(data, { message: { ...message, message_thread_id: 43 } }), "consume");
		assert.equal(await b.tap(data, { message: { ...message, message_id: 101 } }), "consume");
	}
	b.target.threadId++;
	b.prompt("b", multi);
	await tick();
	const cancel = b.data(/取消整份/);
	assert.equal(await b.tap(a), "consume");
	assert.equal(await b.tap(foreign), "consume");
	assert.equal(await b.tap(a, { message, from: { id: 999, is_bot: false } }), "consume");
	assert.equal(b.edits.length, 2);
	await b.tap(a, { message });
	const done = b.data(/确认/);
	await b.tap(cancel);
	await b.tap(done, { message });
	assert.deepEqual(b.answers, [
		{ toolCallId: "b", cancel: true },
		{ toolCallId: "a", answers: [answer(0, 0)] },
	]);
});

test("reloading in the same JS global retires old buttons without affecting a new question", async (t) => {
	const a = phone(t, { threaded: true });
	a.prompt("q", multi);
	await tick();
	await a.tap(a.data(/亮色/));
	const old = a.data(/确认/);
	const message = a.message();
	a.shutdown();
	const { registerBridge: register } = await import("./index.ts?reload");
	const b = phone(t, { threaded: true, register, firstId: 101 });
	b.prompt("q", multi);
	await tick();
	assert.equal(await b.tap(old, { message }), "consume");
	assert.equal(await b.tap(old), "consume");
	assert.equal(b.edits.length, 1);
	assert.equal(b.data(/确认/), undefined);
	await b.tap(b.data(/暗色/));
	const done = b.data(/确认/);
	await b.tap(done);
	assert.equal(await b.tap(done), "consume");
	assert.deepEqual(a.answers, []);
	assert.deepEqual(b.answers, [{ toolCallId: "q", answers: [answer(0, 1)] }]);
});

test("the original questionnaire deadline survives page changes and edits even without timer delivery", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1700000000000 });
	const b = phone(t, { threaded: true });
	b.prompt("q", question, multi);
	await tick();
	t.mock.timers.tick(300_000);
	await b.tap(b.data(/亮色/));
	t.mock.timers.tick(599_999);
	await b.tap(b.data(/亮色/));
	const done = b.data(/确认/);
	const foreign = changeByte(done, 0);
	assert.equal(await b.tap(foreign), "pass");
	t.mock.timers.tick(1);
	assert.equal(await b.tap(foreign), "consume");
	assert.equal(await b.tap(done), "consume");
	assert.equal(await b.reply("late"), "consume");
	assert.equal(b.edits.length, 4);
	assert.deepEqual(b.answers, []);
});

test("missing edit or a definite pre-publication rejection retains Choice", async (t) => {
	for (const reason of ["target-unavailable", "invalid-view"]) {
		const unavailable = phone(t, { sendFailure: { ok: false, reason } });
		unavailable.prompt("q", multi);
		await tick();
		assert.equal(unavailable.calls.length, 1);
		assert.equal(unavailable.sends.length, 0);
	}
	const legacy = phone(t, { noEdit: true });
	legacy.prompt("q", multi);
	legacy.prompt("single", question);
	await tick();
	assert.equal(legacy.attempts.length, 0);
	assert.equal(legacy.calls.length, 2);
	for (const call of legacy.calls) assert.doesNotMatch(call.question, /直接回复/);
});

test("uncertain send, partial publication, or lost delivery authority never retries or answers", async (t) => {
	for (const sendFailure of [
		{ ok: false, reason: "commit-unknown" },
		{ ok: false, reason: "target-unavailable", partial: {} },
		{ ok: false, reason: "runtime-unavailable" },
	]) {
		const b = phone(t, { sendFailure });
		b.prompt("q", multi);
		await tick();
		assert.equal(b.attempts.length, 1);
		assert.equal(b.calls.length + b.answers.length, 0);
	}
	for (const reason of ["stale-handle", "transport-failed", "changed-generation"]) {
		const b = phone(t);
		b.prompt("q", multi);
		await tick();
		await b.tap(b.data(/亮色/));
		const done = b.data(/确认/);
		b.editResult =
			reason === "changed-generation"
				? { ok: true, value: { ...b.sends[0].handle, generation: "other" } }
				: { ok: false, reason };
		await b.tap(done);
		await b.tap(done);
		assert.equal(b.edits.length, 3);
		assert.equal(b.sends.length, 1);
		assert.equal(b.calls.length + b.answers.length, 0);
	}
});

test("a failed or rebound initial edit never arms controls or resends the question", async (t) => {
	for (const change of [null, { generation: "other" }, { messageIds: [101] }, { target: { chatId: 123 } }]) {
		const b = phone(t, { threaded: true });
		b.prompt("q", multi);
		b.editResult = change
			? { ok: true, value: { ...b.sends[0].handle, ...change } }
			: { ok: false, reason: "stale-handle" };
		await tick();
		assert.equal(await b.tap(b.data(/取消整份/)), "consume");
		assert.equal(b.attempts.length, 1);
		assert.equal(b.edits.length, 1);
		assert.equal(b.calls.length + b.answers.length, 0);
	}
});

test("new and old controls remain inert during edits and a late keyboard closes after TUI wins", async (t) => {
	const b = phone(t, { threaded: true });
	const initial = Promise.withResolvers();
	b.editResult = initial.promise;
	b.prompt("q", multi);
	await tick();
	const first = b.data(/亮色/);
	assert.equal(await b.tap(first), "consume");
	assert.equal(await b.tap(changeByte(first, 0)), "pass");
	assert.equal(b.edits.length, 1);
	const result = { ok: true, value: b.sends[0].handle };
	initial.resolve(result);
	await tick();
	const next = Promise.withResolvers();
	b.editResult = next.promise;
	const toggle = b.tap(first);
	const done = b.data(/确认/);
	assert.equal(await b.tap(first), "consume");
	assert.equal(await b.tap(done), "consume");
	b.events.emit("rpiv:ask-user:blocked", { toolCallId: "q", active: false });
	assert.equal(b.edits.length, 2);
	next.resolve(result);
	assert.equal(await toggle, "consume");
	assert.equal(await b.tap(done), "consume");
	assert.equal(b.edits.length, 3);
	assert.equal(b.edits.at(-1).view.replyMarkup, undefined);
	assert.deepEqual(b.answers, []);
});

test("a late terminal edit cannot win after TUI completion or execution invalidation", async (t) => {
	for (const winner of ["tui", "invalidation"]) {
		const b = phone(t);
		b.prompt("q", multi);
		await tick();
		const edit = Promise.withResolvers();
		b.editResult = edit.promise;
		const execution = new AbortController();
		const cancel = b.data(/取消整份/);
		const tap = b.tap(cancel, {}, execution);
		assert.equal(b.edits.length, 2);
		if (winner === "tui") b.events.emit("rpiv:ask-user:blocked", { toolCallId: "q", active: false });
		else execution.abort();
		edit.resolve({ ok: true, value: b.sends[0].handle });
		assert.equal(await tap, "consume");
		assert.equal(await b.tap(cancel), "consume");
		assert.equal(b.edits.length, 2);
		assert.deepEqual(b.answers, []);
	}
});

test("desktop handoff, timeout and shutdown retire the keyboard without submitting", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (const action of ["local", "tui", "timeout", "shutdown"]) {
		const b = phone(t);
		b.prompt("q", multi);
		await tick();
		const cancel = b.data(/取消整份/);
		if (action === "local") await b.tap(b.data(/回电脑/));
		if (action === "tui") b.events.emit("rpiv:ask-user:blocked", { toolCallId: "q", active: false });
		if (action === "timeout") t.mock.timers.tick(900_000);
		if (action === "shutdown") b.shutdown();
		await tick();
		if (action === "shutdown") assert.equal(b.registered(), false);
		else assert.equal(await b.tap(cancel), "consume");
		assert.equal(b.edits.length, 2);
		assert.equal(b.edits[1].view.replyMarkup, undefined);
		assert.deepEqual(b.answers, []);
	}
});
