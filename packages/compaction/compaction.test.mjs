import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { estimateTokens, SessionManager, Theme } from "@earendil-works/pi-coding-agent";
import register from "./index.ts";

const { MouseRegion, Text, visibleWidth } = createRequire(
	import.meta.resolve("@earendil-works/pi-coding-agent"),
)("@earendil-works/pi-tui");
function theme(appearance) {
	return new Theme({ text: "", muted: "", dim: "", thinkingXhigh: "" }, { selectedBg: "" }, "256color", {
		appearance,
	});
}

const current = { provider: "session", id: "active", reasoning: true };
const alternate = { provider: "other", id: "org/model:high", reasoning: true };
const usage = {
	input: 3,
	output: 1,
	totalTokens: 4,
	cacheRead: 0,
	cacheWrite: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "pi-compaction-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(dir, { recursive: true });
	});
	const handlers = {};
	const responses = [];
	const session = SessionManager.inMemory(dir);
	const entries = [];
	let renderer;
	const pi = {
		registerEntryRenderer(customType, render) {
			assert.equal(customType, "compaction-stats");
			renderer = render;
		},
		appendEntry(customType, data) {
			const id = session.appendCustomEntry(customType, data);
			entries.push(session.getEntry(id));
		},
		on(name, fn) {
			handlers[name] = fn;
		},
	};
	register(pi);
	function rawRender(entry = entries.at(-1), width = 1024) {
		assert.equal(entry.customType, "compaction-stats");
		return renderer(entry, {}, ctx.ui.theme).render(width);
	}
	function render(entry, width) {
		return rawRender(entry, width).map((line) => stripVTControlCharacters(line).slice(1).trimEnd());
	}
	function stats(entry) {
		const lines = render(entry);
		return lines.slice(lines.findIndex((line) => line.startsWith("上下文估算：")));
	}
	const { session_start: start, session_before_compact: handler } = handlers;
	const branchEntries = [];
	const messages = [];
	const calls = [];
	const warnings = [];
	const info = [];
	const notices = [];
	const controller = new AbortController();
	const preparation = {
		firstKeptEntryId: "kept",
		tokensBefore: 900,
		messagesToSummarize: [{ role: "user", content: "early conversation" }],
		turnPrefixMessages: [],
		isSplitTurn: false,
		fileOps: { read: new Set(["a"]), edited: new Set(["b"]), written: new Set() },
	};
	const ctx = {
		cwd: mkdtempSync(join(dir, "project-")),
		isProjectTrusted: () => false,
		model: current,
		thinkingLevel: "low",
		mode: "tui",
		sessionManager: {
			getSessionId: () => "../session",
			getLeafEntry: () => session.getLeafEntry(),
			getSessionFile: () => join(dir, "test.jsonl"),
			getBranch: () => branchEntries,
			buildSessionProjection: () => ({ messages }),
		},
		ui: {
			theme: theme("dark"),
			addAutocompleteProvider() {},
			notify(message, level) {
				if (level === "info") {
					notices.push(message);
					info.push(stripVTControlCharacters(message));
				} else warnings.push([message, level]);
			},
		},
		modelRegistry: {
			find(provider, id) {
				return [current, alternate, { ...alternate, id: "org/model" }].find(
					(m) => m.provider === provider && m.id === id,
				);
			},
			streamSimple(model, context, options) {
				assert.equal(this, ctx.modelRegistry);
				calls.push({ model, prompt: JSON.stringify(context.messages), options });
				return {
					result: () => ({
						stopReason: "stop",
						content: [{ type: "text", text: responses.shift() ?? `summary ${calls.length}` }],
						usage,
					}),
				};
			},
		},
	};
	return {
		dir,
		responses,
		branchEntries,
		messages,
		pi,
		session,
		entries,
		rawRender,
		render,
		stats,
		renderer,
		completed: (reason, compactionEntry, fromExtension = true) =>
			handlers.session_compact(
				{ reason, compactionEntry, fromExtension, willRetry: reason === "overflow" },
				ctx,
			),
		input: (source) => handlers.input?.({ source, text: "next" }, ctx),
		failed: (reason) => handlers.session_compact_failed({ reason }, ctx),
		shutdown: () => handlers.session_shutdown({ reason: "switch" }, ctx),
		calls,
		warnings,
		info,
		notices,
		controller,
		ctx,
		preparation,
		start: (mode) => start({}, { ...ctx, mode }),
		settings: (settings) => writeFileSync(join(dir, "settings.json"), JSON.stringify(settings)),
		configure: (config) => writeFileSync(join(dir, "compaction.json"), JSON.stringify(config)),
		run: (reason, customInstructions) =>
			handler({ branchEntries, preparation, reason, customInstructions, signal: controller.signal }, ctx),
	};
}

test("manual compaction uses the latest matching entry and estimates the summary plus retained messages", (t) => {
	const f = fixture(t);
	const summary = "s".repeat(40000);
	const old = { type: "compaction", summary, tokensBefore: 1 };
	f.branchEntries.push(old, {
		...old,
		tokensBefore: 120000,
		usage: { input: 80000, output: 2000, cacheRead: 10000, cacheWrite: 0, cost: { total: 0.024 } },
	});
	f.messages.push({ role: "compactionSummary", summary }, { role: "user", content: "u".repeat(80000) });
	f.completed("manual", old);
	assert.deepEqual(f.render(), [
		"上下文估算：120,000 → 30,000 tokens｜减少 90,000（75%）｜压缩比 4:1",
		"上下文构成：摘要 10,000（33.3%）｜其余消息 20,000（66.7%）",
		"压缩用量：输入 80,000｜输出 2,000｜缓存读 10,000｜缓存写 0｜费用 $0.024",
		"保留消息分析：1 条｜20,000 tokens",
		"用户：1 条｜20,000 tokens（100.0%）",
	]);
});

test("Pi rebuilds one scrollable entry without projecting it or persisting instructions", async (t) => {
	const f = fixture(t);
	const { session } = f;
	f.ctx.sessionManager = session;
	f.preparation.firstKeptEntryId = session.appendMessage({ role: "user", content: "retained", timestamp: 0 });
	f.configure({ prompt: "private supplement\nsecond line" });
	const { compaction } = await f.run("manual", "--model other/org/model:high --thinking high private focus");
	assert.deepEqual(f.entries, []);
	assert.equal(
		f.info[0],
		"压缩模型：other/org/model:high\n思考级别：high\n提示词：Pi 内置摘要模板\n补充：private supplement\nsecond line\n手动追加：private focus",
	);
	const { summary, firstKeptEntryId, tokensBefore, details, usage } = compaction;
	const id = session.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, true, usage);
	const before = session.buildSessionProjection().messages;
	f.completed("manual", session.getEntry(id));
	assert.deepEqual(session.buildSessionProjection().messages, before);
	const rebuilt = session
		.buildContextEntries()
		.slice(1)
		.filter((entry) => entry.type === "custom");
	assert.equal(rebuilt.length, 1);
	const lines = f.render(rebuilt[0]);
	assert.deepEqual(lines, [...f.info[0].split("\n"), "", ...f.stats()]);
	assert.ok(f.render(rebuilt[0], 32).length > lines.length);
	assert.doesNotMatch(JSON.stringify(rebuilt), /private|second line|提示词|补充|手动追加|--model|summary 1/);
	f.input("interactive");
	session.appendMessage({ role: "user", content: "next", timestamp: 1 });
	assert.deepEqual(f.render(), lines);
	const saved = JSON.parse(JSON.stringify([session.getHeader(), ...session.getEntries()]));
	const restored = SessionManager.inMemory(f.ctx.cwd, undefined, saved);
	const replay = restored.buildContextEntries().filter((entry) => entry.type === "custom");
	assert.equal(replay.length, 1);
	assert.deepEqual(restored.buildSessionProjection().messages, session.buildSessionProjection().messages);
	const expected = [lines[0], lines[1], "", ...f.stats()];
	f.shutdown();
	assert.deepEqual(f.render(), expected);
	register(f.pi);
	assert.deepEqual(f.render(replay[0]), expected);
	assert.equal(f.entries.length, 1);
});

test("TUI shades the live notice and both wrapped history blocks, leaving one unshaded row", async (t) => {
	const f = fixture(t);
	const prompt = "private \x1b[0m补充内容".repeat(5);
	f.configure({ prompt });
	for (const [appearance, background] of [
		["dark", 236],
		["light", 254],
	]) {
		f.ctx.ui.theme = theme(appearance);
		const { compaction } = await f.run("manual", "private focus");
		const notice = f.notices.at(-1);
		const bg = `\x1b[48;5;${background}m`;
		for (const line of notice.split("\n")) {
			assert.ok(line.includes(bg));
			assert.ok(line.endsWith("\x1b[49m\x1b[39m"));
		}
		assert.ok(!notice.includes("\x1b[0m"));
		const live = new Text(f.ctx.ui.theme.fg("dim", notice), 1, 0).render(26);
		assert.ok(live.length > notice.split("\n").length);
		// Pi combines the active foreground and background into one SGR on wrapped rows.
		for (const line of live) assert.ok(line.includes(`48;5;${background}m`));
		assert.ok(f.calls.at(-1).prompt.includes(JSON.stringify(prompt).slice(1, -1)));
		assert.ok(!f.calls.at(-1).prompt.includes("[48;5;"));
		f.completed("manual", compaction);
		assert.equal(f.notices.length, f.entries.length);
		const rows = f.rawRender(undefined, 26);
		assert.equal(rows.filter((row) => row === "").length, 1);
		const gap = rows.indexOf("");
		assert.match(rows[gap - 1], /private focus/);
		assert.match(rows[gap + 1], /上下文估算/);
		for (const row of rows) {
			if (row === "") continue;
			assert.equal(visibleWidth(row), 26);
			assert.ok(row.includes(`${bg} `));
			assert.ok(row.endsWith(" \x1b[49m\x1b[39m"));
		}
		assert.doesNotMatch(JSON.stringify(f.entries), /private|\\u001b|提示词/);
	}
});

test("fullscreen Pi entry forwards plain title clicks after wrapping, reflow and mode changes", async (t) => {
	const f = fixture(t);
	const { CustomEntryComponent } = await import(
		new URL(
			"./modes/interactive/components/custom-entry.js",
			import.meta.resolve("@earendil-works/pi-coding-agent"),
		)
	);
	const tui = { mode: "fullscreen" };
	const widgets = [];
	f.ctx.ui.setWidget = (key, factory) => widgets.push([key, factory?.(tui).render(20)]);
	f.start("rpc");
	assert.equal(widgets.length, 0);
	f.start("tui");
	assert.deepEqual(widgets, [
		[widgets[0][0], []],
		[widgets[0][0], undefined],
	]);
	f.configure({ prompt: "secret supplement" });
	const { compaction } = await f.run("threshold", "private focus");
	f.completed("threshold", compaction);
	const [entry] = f.entries;
	const saved = JSON.stringify(entry);
	const host = new CustomEntryComponent(entry, (entry, opts) => f.renderer(entry, opts, f.ctx.ui.theme));
	let width = 25;
	const rows = () => host.render(width).map((line) => stripVTControlCharacters(line).trim());
	const text = () => rows().join("");
	const press = (y, overrides) =>
		host.handleMouse({
			type: "press",
			button: "left",
			x: 1,
			y,
			width,
			height: rows().length,
			screenX: 1,
			screenY: y,
			shift: false,
			alt: false,
			ctrl: false,
			...overrides,
		});
	function click(y) {
		const result = press(y);
		assert.equal(result.handled, true);
		assert.equal(result.render, false);
		const { component } = result.target;
		assert.ok(component instanceof MouseRegion);
		assert.equal(component.handleMouse({ type: "release", button: "left" }), undefined);
		assert.deepEqual(component.handleMouse({ type: "click", button: "left" }), {
			handled: true,
			render: true,
		});
	}
	assert.match(text(), /▸ 压缩模型：session\/active，思考级别：medium▾ 上下文估算：.*耗时.*上下文构成/);
	assert.doesNotMatch(text(), /提示词|private/);
	assert.equal(rows().filter((line) => !line).length, 2); // Host spacer and the inter-block spacer.
	for (const overrides of [
		{ shift: true },
		{ ctrl: true },
		{ alt: true },
		{ button: "right" },
		{ type: "wheel" },
	]) {
		assert.equal(press(1, overrides), undefined);
	}
	click(2); // Wrapped part of the first title.
	assert.match(text(), /▾ 压缩模型：.*提示词.*private focus.*上下文构成/);
	const gap = rows().lastIndexOf("");
	assert.equal(press(gap), undefined);
	assert.equal(press(gap - 1), undefined);
	assert.equal(press(rows().length - 1), undefined);
	click(gap + 1);
	assert.match(text(), /private focus▸ 上下文估算：.*耗时/);
	assert.doesNotMatch(text(), /上下文构成/);
	width = 120;
	host.invalidate();
	assert.match(text(), /private focus▸ 上下文估算/);
	click(1);
	assert.doesNotMatch(text(), /提示词|上下文构成/);
	click(rows().lastIndexOf("") + 1);
	assert.match(text(), /▸ 压缩模型.*▾ 上下文估算.*上下文构成/);
	assert.equal(JSON.stringify(entry), saved);
	assert.doesNotMatch(saved, /secret|private|▾|▸/);
	tui.mode = "regular";
	host.invalidate();
	assert.match(text(), /提示词.*private focus.*上下文构成/);
	assert.doesNotMatch(text(), /▾|▸/);
	assert.equal(press(1), undefined);
	f.shutdown();
	tui.mode = "fullscreen";
	f.start("tui");
	host.invalidate();
	assert.equal(press(1), undefined); // Expired instructions: no empty click target.
	assert.doesNotMatch(text(), /private|提示词/);
	assert.match(text(), /▾ 上下文估算/);
});

test("failed mode capture removes the probe and leaves regular history expanded", async (t) => {
	const f = fixture(t);
	let removed = false;
	f.ctx.ui.setWidget = (_, factory) => {
		if (factory) throw new Error("unsupported");
		removed = true;
	};
	f.start("tui");
	const { compaction } = await f.run("manual", "focus");
	f.completed("manual", compaction);
	assert.equal(removed, true);
	assert.match(f.render().join(""), /手动追加：focus.*上下文构成/);
});

test("legacy stats remain readable without exposing obsolete paths", (t) => {
	const f = fixture(t);
	const data = [
		"压缩模型：session/active",
		"上下文估算：120,000 → 30,000 tokens｜减少 90,000（75%）｜压缩比 4:1｜耗时 8.3 秒",
		"上下文构成：摘要 10,000（33.3%）｜其余消息 20,000（66.7%）",
		"归档：已保存 36,500 B｜摘要估算 8,989 → 7,235 tokens｜额外减少 1,754",
		"路径：/private/old.md",
	];
	const entry = { id: "old", customType: "compaction-stats", data: Object.freeze(data) };
	assert.deepEqual(f.render(entry), [data[0], "", data[1], data[2]]);
	assert.deepEqual(f.render({ ...entry, data: data.slice(1) }), [data[1], data[2]]);
});

test("identical summaries keep distinct bounded session prompts", async (t) => {
	const f = fixture(t);
	for (let i = 0; i < 33; i++) {
		f.responses.push("same");
		const { compaction } = await f.run("manual", `focus ${i}`);
		f.completed("manual", compaction);
	}
	assert.doesNotMatch(f.render(f.entries[0]).join("\n"), /手动追加/);
	assert.equal(f.render(f.entries[1])[4], "手动追加：focus 1");
	assert.equal(f.render()[4], "手动追加：focus 32");
	assert.doesNotMatch(JSON.stringify(f.entries), /focus|2,000–4,000/);
});

test("malformed metadata is ignored and an append failure does not undo success", async (t) => {
	const f = fixture(t);
	const estimate = "上下文估算：0 → 0 tokens｜无变化";
	const composition = "上下文构成：摘要 0（0.0%）｜其余消息 0（0.0%）";
	for (const data of [
		null,
		{},
		[],
		[estimate, 1],
		[estimate, "手动追加：unexpected"],
		[estimate, "路径：b\n"],
		[estimate, "路径：\x1b]8;;bad"],
		[estimate, `路径：${"x".repeat(8193)}`],
		Array(7).fill(estimate),
		[estimate, composition, ...Array(16).fill("用户：0 条｜0 tokens（0.0%）")],
		[estimate, composition, "工具结果 TOP 1：/private/path｜1 条｜1 tokens（100.0%）"],
		[estimate, composition, "工具结果 TOP 1：bad\u202e｜1 条｜1 tokens（100.0%）"],
		[estimate, composition, `工具结果 TOP 1：${"a".repeat(65)}｜1 条｜1 tokens（100.0%）`],
		[estimate, composition, "用户：\x1b]8;;bad"],
	]) {
		assert.equal(f.renderer({ id: "untrusted", data }), undefined);
	}
	f.pi.appendEntry = () => {
		throw new Error("secret");
	};
	const { compaction } = await f.run("threshold");
	f.completed("threshold", compaction);
	assert.deepEqual(f.warnings, [["压缩已完成，无法记录压缩统计。", "warning"]]);
	assert.equal(f.calls.length, 1);
	assert.deepEqual(f.entries, []);
});

test("manual timing starts anew and is consumed by the first success", async (t) => {
	const f = fixture(t);
	let now = 0;
	t.mock.method(performance, "now", () => now);
	await f.run("manual");
	now = 1000;
	const { compaction } = await f.run("manual");
	now = 9280;
	f.completed("manual", compaction);
	f.completed("manual", compaction);
	assert.equal(f.stats(f.entries[0])[0], `${f.stats()[0]}｜耗时 8.3 秒`);
	assert.doesNotMatch(f.stats()[0], /耗时/);
});

test("failure, cancellation and mismatched attempts discard timing, target and private notice", async (t) => {
	const f = fixture(t);
	f.preparation.settings = { keepRecentTokens: 20000 };
	const { compaction } = await f.run("manual");
	f.failed("manual");
	assert.deepEqual(f.entries, []);
	f.completed("manual", compaction);
	await f.run("manual");
	f.shutdown();
	f.completed("manual", compaction);
	await f.run("manual");
	f.completed("threshold", compaction);
	await f.run("manual");
	f.completed("manual", compaction, false);
	await f.run("manual");
	f.ctx.sessionManager.getSessionId = () => "another";
	f.completed("manual", compaction);
	await f.run("manual");
	f.controller.abort();
	f.completed("manual", compaction);
	for (const entry of f.entries)
		assert.doesNotMatch(f.render(entry).join("\n"), /耗时|压缩模型|提示词|未精简|保留目标/);
});

test("a failed override retries with the actual native model and keeps only its successful notice", async (t) => {
	const f = fixture(t);
	f.configure({ model: "other/org/model:high", prompt: "private prompt" });
	assert.deepEqual(await f.run("manual", "--thinking invalid"), { cancel: true });
	f.ctx.modelRegistry.streamSimple = () => {
		throw new Error("provider failed");
	};
	let now = 0;
	t.mock.method(performance, "now", () => now);
	assert.equal(await f.run("manual", "private focus"), undefined);
	now = 2000;
	assert.deepEqual(f.entries, []);
	assert.match(f.info[0], /other\/org\/model:high.*private prompt/s);
	const entry = { tokensBefore: 4, summary: "test" };
	f.messages.push({ role: "compactionSummary", summary: entry.summary });
	f.completed("manual", entry, false);
	assert.deepEqual(f.render(), [
		"压缩模型：session/active",
		"思考级别：low",
		"提示词：Pi 内置摘要模板",
		"补充：已禁用",
		"手动追加：private focus",
		"",
		"上下文估算：4 → 1 tokens｜减少 3（75%）｜压缩比 4:1｜耗时 2.0 秒",
		"上下文构成：摘要 1（100.0%）｜其余消息 0（0.0%）",
		"未精简：已回退到 Pi 默认压缩",
		"保留消息分析：0 条｜0 tokens",
	]);
	assert.doesNotMatch(JSON.stringify(f.entries), /private|other\/org/);
	assert.equal(f.entries.length, 1);
});

test("projected estimates split the same total between compaction summaries and all other messages", (t) => {
	const f = fixture(t);
	f.messages.push({ role: "user", content: "u".repeat(39206 * 4 - 1) });
	const entry = { tokensBefore: 120000, summary: "not projected" };
	f.completed("threshold", entry);
	assert.equal(f.stats()[1], "上下文构成：摘要 0（0.0%）｜其余消息 39,206（100.0%）");
	f.messages.unshift({ role: "compactionSummary", summary: "s".repeat(2202 * 4) });
	f.completed("overflow", entry);
	assert.match(f.stats()[0], /→ 41,408 tokens/);
	assert.equal(f.stats()[1], "上下文构成：摘要 2,202（5.3%）｜其余消息 39,206（94.7%）");
});

test("retained breakdown rounds once per message and ranks aggregated tool results, not calls", async (t) => {
	const f = fixture(t);
	f.preparation.settings = { keepRecentTokens: 20000 };
	const { compaction } = await f.run("overflow");
	const result = (toolName, tokens) => ({
		role: "toolResult",
		toolName,
		toolCallId: "hidden-id",
		content: [{ type: "text", text: "body".repeat(tokens) }],
	});
	f.messages.push(
		{ role: "compactionSummary", summary: "s".repeat(400) },
		{ role: "user", content: "user".repeat(10) },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "secret" },
				{ type: "text", text: "reply" },
				{ type: "text", text: "x" },
				{ type: "thinking", thinking: "!" },
				{ type: "toolCall", id: "hidden-id", name: "write", arguments: { arg: "private" } },
				{ type: "toolCall", name: "read", arguments: {} },
			],
		},
		{
			role: "assistant",
			content: [
				{ type: "text", text: "hi" },
				{ type: "thinking", thinking: "x" },
			],
		},
		result("edit", 15),
		result("read", 14),
		result("grep", 10),
		result("bash", 15),
		result("read", 14),
		{ role: "system", content: "1234", sections: { test: "instructions" } },
		{ role: "branchSummary", summary: "hidden" },
		{ role: "bashExecution", command: "echo", output: "private data" },
		{ role: "bashExecution", command: "hidden", output: "private", excludeFromContext: true },
	);
	assert.equal(
		f.messages.slice(1).reduce((total, message) => total + estimateTokens(message), 0),
		100,
	);
	f.completed("overflow", compaction);
	assert.equal(f.stats()[1], "上下文构成：摘要 100（50.0%）｜其余消息 100（50.0%）");
	assert.deepEqual(f.stats().slice(4), [
		"保留消息分析：12 条｜100 tokens｜保留目标 20,000",
		"用户：1 条｜10 tokens（10.0%）",
		"Agent：2 条｜12 tokens（12.0%）",
		"  正文回复：2 条｜3 tokens（3.0%）",
		"  思考内容：2 条｜2 tokens（2.0%）",
		"  工具调用：1 条｜7 tokens（7.0%）",
		"工具结果：5 条｜68 tokens（68.0%）",
		"其他消息：4 条｜10 tokens（10.0%）",
		"工具结果 TOP 1：read｜2 条｜28 tokens（28.0%）",
		"工具结果 TOP 2：bash｜1 条｜15 tokens（15.0%）",
		"工具结果 TOP 3：edit｜1 条｜15 tokens（15.0%）",
	]);
	assert.doesNotMatch(
		JSON.stringify(f.entries),
		/body|secret|user|private|hidden|instructions|reply|write|grep/,
	);
});

test("images count once per containing message, with invalid names grouped and zero estimates safe", (t) => {
	const f = fixture(t);
	const image = { type: "image", data: "private" };
	const entry = { tokensBefore: 1, summary: "not projected" };
	f.messages.push({ role: "custom", content: [image, image] }, { role: "user", content: [image] });
	for (const toolName of ["/private/file", "a".repeat(65), "bad\x1b[0m", "x\u202ey", undefined]) {
		f.messages.push({ role: "toolResult", toolName, content: [image] });
	}
	f.completed("threshold", entry);
	assert.deepEqual(f.stats().slice(2), [
		"保留消息分析：7 条｜9,600 tokens",
		"用户：1 条｜1,200 tokens（12.5%）",
		"工具结果：5 条｜6,000 tokens（62.5%）",
		"其他消息：1 条｜2,400 tokens（25.0%）",
		"其中图片：7 条｜9,600 tokens（100.0%）",
		"工具结果 TOP 1：未知工具｜5 条｜6,000 tokens（62.5%）",
	]);
	assert.doesNotMatch(JSON.stringify(f.entries), /private|bad|aaaa/);
	f.messages.splice(0, f.messages.length, { role: "unknown" }, { role: "assistant", content: [] });
	f.completed("manual", entry);
	assert.deepEqual(f.stats().slice(2), [
		"保留消息分析：2 条｜0 tokens",
		"Agent：1 条｜0 tokens（0.0%）",
		"其他消息：1 条｜0 tokens（0.0%）",
	]);
});

test("stats handle growth, equal and zero counts and preserve tiny costs", (t) => {
	const f = fixture(t);
	const stats = (tokensBefore, cost) => {
		f.completed("manual", { tokensBefore, summary: "test", usage: { ...usage, cost } });
		return f.stats();
	};
	assert.deepEqual(stats(0), [
		"上下文估算：0 → 0 tokens｜无变化",
		"上下文构成：摘要 0（0.0%）｜其余消息 0（0.0%）",
		"压缩用量：输入 3｜输出 1｜缓存读 0｜缓存写 0",
		"保留消息分析：0 条｜0 tokens",
	]);
	assert.equal(stats(1)[0], "上下文估算：1 → 0 tokens｜减少 1（100%）");
	f.messages.push({ role: "compactionSummary", summary: "test test" });
	assert.equal(stats(0)[0], "上下文估算：0 → 3 tokens｜增加 3｜压缩比 0:1");
	assert.equal(stats(2)[0], "上下文估算：2 → 3 tokens｜增加 1（50%）｜压缩比 0.6667:1");
	assert.equal(stats(3)[0], "上下文估算：3 → 3 tokens｜无变化（0%）｜压缩比 1:1");
	assert.match(stats(3, { total: 0.00000012 })[2], /费用 \$0\.00000012$/);
});

test("non-TUI modes never add compaction history", async (t) => {
	const f = fixture(t);
	for (const mode of ["rpc", "print"]) {
		f.ctx.mode = mode;
		const { compaction } = await f.run("manual");
		assert.equal(f.notices.at(-1), f.info.at(-1));
		assert.match(f.notices.at(-1), /^压缩模型：session\/active\n思考级别：medium\n提示词：/);
		f.completed("manual", compaction);
		f.input("interactive");
	}
	assert.deepEqual(f.entries, []);
});

function autocomplete(t) {
	const f = fixture(t);
	let provider;
	const native = {
		triggerCharacters: ["@"],
		getSuggestions(...args) {
			assert.equal(this, native);
			return args;
		},
		shouldTriggerFileCompletion(lines, row, col) {
			assert.equal(this, native);
			const text = lines[row].slice(0, col).trim();
			return !text.startsWith("/") || text.includes(" ");
		},
		applyCompletion([line], _row, col, item, prefix) {
			assert.equal(this, native);
			return line.slice(0, col - prefix.length) + item.value + line.slice(col);
		},
	};
	f.ctx.ui.addAutocompleteProvider = (factory) => {
		provider = factory(native);
	};
	f.start("rpc");
	f.start("print");
	assert.equal(provider, undefined);
	f.start("tui");
	const options = { signal: f.controller.signal };
	async function values(args, force = false) {
		const line = `/compact ${args}`;
		const result = await provider.getSuggestions([line], 0, line.length, { ...options, force });
		return result.items.map((item) => item.value);
	}
	return { ...f, provider, options, values };
}

test("Tab after /compact and a space reaches flag suggestions without changing other commands", async (t) => {
	const { provider, values } = autocomplete(t);
	const allowsTab = (text) => provider.shouldTriggerFileCompletion([text], 0, text.length);
	assert.equal(allowsTab("/compact "), true);
	assert.equal(allowsTab("/compact   "), true);
	assert.deepEqual(await values("", true), ["--model", "--thinking"]);
	assert.equal(allowsTab("/compact"), false);
	assert.equal(allowsTab("/other "), false);
	assert.equal(allowsTab("/compact --model "), true);
});

test("compact completes leading flags once in either order and filters live models", async (t) => {
	const { ctx, values, provider, options } = autocomplete(t);
	assert.deepEqual(await values("--mo"), ["--model"]);
	assert.deepEqual(await values("--th"), ["--thinking"]);
	assert.deepEqual(await values("--model other/org/model:high --"), ["--thinking"]);
	assert.deepEqual(await values("--thinking low --"), ["--model"]);
	ctx.modelRegistry.getAvailable = () => [alternate];
	assert.deepEqual(await values("--model ", true), ["other/org/model:high"]);
	ctx.modelRegistry.getAvailable = () => [alternate, { provider: "deepseek", id: "deepseek-flash" }];
	const before = "/compact --thinking low --model FLASH";
	const lines = [`${before} keep this`];
	const { items, prefix } = await provider.getSuggestions(lines, 0, before.length, options);
	assert.equal(prefix, "FLASH");
	assert.equal(items.length, 1);
	assert.equal(
		provider.applyCompletion(lines, 0, before.length, items[0], prefix),
		"/compact --thinking low --model deepseek/deepseek-flash keep this",
	);
});

test("compact suggests levels for manual, configured and current models", async (t) => {
	const { ctx, configure, values } = autocomplete(t);
	const defaults = ["off", "minimal", "low", "medium", "high"];
	assert.deepEqual(await values("--thinking ", true), defaults);
	assert.deepEqual(await values("--thinking mi"), ["minimal"]);
	configure({ prompt: false });
	assert.deepEqual(await values("--thinking ", true), defaults);
	configure({ model: "other/org/model" });
	ctx.modelRegistry.find = (_, id) =>
		id === "org/model"
			? { reasoning: false }
			: { reasoning: true, thinkingLevelMap: { low: null, max: "max" } };
	assert.deepEqual(await values("--thinking ", true), ["off"]);
	assert.deepEqual(await values("--model other/org/model:high --thinking ", true), [
		"off",
		"minimal",
		"medium",
		"high",
		"max",
	]);
});

test("compact delegates native completion outside options and honors aborts", async (t) => {
	const { provider, options, controller } = autocomplete(t);
	assert.deepEqual(provider.triggerCharacters, ["@"]);
	assert.ok(provider.shouldTriggerFileCompletion(["@file"], 0, 5));
	for (const text of [
		"/compact",
		"/compact ",
		"/compact focus --mo",
		"/compact -- --mo",
		"/compact --thinking low --thinking ",
		"/compact --model other/org/model @file",
		"/model --mo",
		"text /compact --mo",
	]) {
		const args = [[text], 0, text.length, options];
		assert.deepEqual(await provider.getSuggestions(...args), args);
	}
	controller.abort();
	assert.equal(await provider.getSuggestions(["/compact --mo"], 0, 13, options), null);
});

test("threshold uses current model and medium by default, Pi summary and metadata", async (t) => {
	const f = fixture(t);
	const { compaction } = await f.run("threshold");
	const [call] = f.calls;
	assert.equal(call.model, current);
	assert.equal(call.options.reasoning, "medium");
	assert.equal(call.options.signal, f.controller.signal);
	assert.match(call.prompt, /early conversation/);
	assert.match(
		f.info[0],
		/session\/active.*medium.*Pi 内置摘要模板.*Aim for 2,000–4,000 tokens.*important details/s,
	);
	assert.doesNotMatch(f.info[0], /early conversation/);
	assert.match(call.prompt, /## Goal.*## Critical Context.*2,000–4,000 tokens/s);
	assert.match(
		call.prompt,
		/user requests.*decisions.*failed attempts.*tests and results.*unverified hypotheses.*code references.*across sections/,
	);
	assert.equal(compaction.firstKeptEntryId, "kept");
	assert.equal(compaction.tokensBefore, 900);
	assert.deepEqual(compaction.details, { readFiles: ["a"], modifiedFiles: ["b"] });
	assert.deepEqual(compaction.usage, usage);
});

test("second compaction retains prior files and gives modifications precedence over reads", async (t) => {
	const f = fixture(t);
	f.preparation.fileOps.read.add("c");
	f.responses.push(history, history);
	const { compaction: first } = await f.run("threshold");
	f.branchEntries.push({ type: "compaction", fromHook: true, ...first });
	f.preparation.previousSummary = first.summary;
	f.preparation.fileOps = { read: new Set(["d"]), edited: new Set(), written: new Set(["c"]) };
	const original = structuredClone(f.preparation.fileOps);
	const { compaction: second } = await f.run("manual");
	assert.deepEqual(second.details, { readFiles: ["a", "d"], modifiedFiles: ["b", "c"] });
	assert.doesNotMatch(f.calls[1].prompt, /Earlier change|<read-files>/);
	assert.doesNotMatch(second.summary, /Earlier change|<read-files>/);
	assert.deepEqual(f.preparation.fileOps, original);
});

test("only matching, valid hook details from the latest compaction are carried forward", async (t) => {
	const f = fixture(t);
	f.preparation.previousSummary = "prior";
	const prior = {
		type: "compaction",
		fromHook: true,
		summary: "prior",
		details: { readFiles: ["old"], modifiedFiles: [] },
	};
	f.branchEntries.push(prior);
	for (const override of [
		{ summary: "unrelated" },
		{ fromHook: false },
		{ details: { readFiles: ["old"], modifiedFiles: [42] } },
	]) {
		f.branchEntries.push({ ...prior, ...override });
		const { compaction } = await f.run("manual");
		assert.deepEqual(compaction.details, { readFiles: ["a"], modifiedFiles: ["b"] });
	}
});

test("manual preserves instructions, prefers exact IDs and only overrides thinking per request", async (t) => {
	const f = fixture(t);
	f.configure({ model: "other/org/model:high", prompt: "" });
	await f.run("manual", "manual focus");
	f.configure({ model: "other/org/model:high:minimal", prompt: "custom focus" });
	await f.run("manual", "manual focus");
	assert.deepEqual(
		f.calls.map((c) => c.options.reasoning),
		["medium", "minimal"],
	);
	for (const call of f.calls) {
		assert.equal(call.model, alternate);
		assert.match(call.prompt, /manual focus/);
		assert.doesNotMatch(call.prompt, /2,000–4,000|failed attempts/);
	}
	assert.ok(f.calls[1].prompt.includes("custom focus\\n\\nmanual focus"));
	assert.equal(f.ctx.model, current);
	assert.equal(f.ctx.thinkingLevel, "low");
});

test("manual overrides respect exact IDs, suffix precedence and expire after one request", async (t) => {
	const f = fixture(t);
	f.configure({ model: "other/org/model:medium", prompt: "配置补充" });
	const focus = '保留  "失败原因"\n以及 --thinking high';
	await f.run("manual", `--model other/org/model:high ${focus}`);
	await f.run("manual", "--model other/org/model:high:off");
	await f.run("manual", "--thinking high --model other/org/model:low");
	await f.run("manual", "--model other/org/model:low --thinking minimal");
	await f.run("manual", "--thinking low 保留测试结果");
	await f.run("manual");
	assert.deepEqual(
		f.calls.map((call) => call.options.reasoning),
		["medium", undefined, "high", "minimal", "low", "medium"],
	);
	assert.equal(f.calls[0].model, alternate);
	assert.equal(f.calls[5].model.id, "org/model");
	assert.equal(f.ctx.model, current);
	assert.equal(f.ctx.thinkingLevel, "low");
	assert.match(f.info[0], /other\/org\/model:high\n思考级别：medium\n提示词：/);
	assert.ok(f.info[0].endsWith(`补充：配置补充\n手动追加：${focus}`));
	assert.equal(f.calls[0].prompt.split(JSON.stringify(focus).slice(1, -1)).length, 2);
	assert.doesNotMatch(f.calls[0].prompt, /--model/);
	assert.doesNotMatch(f.calls[4].prompt, /--thinking/);
});

test("manual --model follows Pi startup defaults below explicit thinking and suffix", async (t) => {
	const f = fixture(t);
	f.ctx.thinkingLevel = "max";
	f.settings({ defaultThinkingLevel: "high", modelThinkingLevels: { "other/org/model:high": "minimal" } });
	await f.run("manual", "--model other/org/model:high");
	await f.run("manual", "--model other/org/model:high:medium");
	await f.run("manual", "--model other/org/model:high:medium --thinking low");
	await f.run("manual", "--model session/active");
	f.settings({ defaultThinkingLevel: "minimal", modelThinkingLevels: { "session/active": "invalid" } });
	await f.run("manual", "--model session/active");
	f.settings({ defaultThinkingLevel: "invalid" });
	await f.run("manual", "--model session/active");
	await f.run("manual");
	assert.deepEqual(
		f.calls.map((call) => call.options.reasoning),
		["minimal", "medium", "low", "high", "minimal", "medium", "medium"],
	);
	assert.match(f.info[0], /other\/org\/model:high\n思考级别：minimal/);
	assert.match(f.info[3], /session\/active\n思考级别：high\n提示词：/);
});

test("manual --model clamps Flash defaults before streaming but preserves explicit requests", async (t) => {
	const f = fixture(t);
	const flash = {
		provider: "deepseek",
		id: "deepseek-flash",
		api: "openai-completions",
		reasoning: true,
		compat: { thinkingFormat: "deepseek" },
		thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", max: "max" },
	};
	f.ctx.modelRegistry.find = () => flash;
	const { compaction } = await f.run("manual", "--model deepseek/deepseek-flash --thinking medium");
	f.completed("manual", compaction);
	assert.equal(f.entries[0].data[0], "压缩模型：deepseek/deepseek-flash，思考级别：high");
	await f.run("manual", "--model deepseek/deepseek-flash");
	await f.run("manual", "--model deepseek/deepseek-flash --thinking off");
	await f.run("manual", "--thinking max");
	f.ctx.model = { ...flash, thinkingLevelMap: { off: null } };
	await f.run("manual", "--thinking off");
	assert.deepEqual(
		f.calls.map((call) => call.options.reasoning),
		["medium", "high", undefined, "max", undefined],
	);
	assert.match(f.info[0], /思考级别：high/);
	assert.match(f.info[1], /思考级别：high/);
	assert.match(f.info[2], /思考级别：off/);
	assert.match(f.info[3], /思考级别：high/);
	assert.doesNotMatch(f.info[4], /思考级别/);
});

test("default medium applies to current and configured models without inheriting session level", async (t) => {
	const f = fixture(t);
	const flash = {
		provider: "deepseek",
		id: "deepseek-flash",
		api: "openai-completions",
		reasoning: true,
		compat: { thinkingFormat: "deepseek" },
		thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", max: "max" },
	};
	f.ctx.model = flash;
	f.ctx.thinkingLevel = "max";
	f.ctx.modelRegistry.find = (provider, id) =>
		provider === "deepseek" && id === "deepseek-flash" ? flash : undefined;
	await f.run("threshold");
	f.configure({ model: "deepseek/deepseek-flash" });
	await f.run("threshold");
	f.configure({ model: "deepseek/deepseek-flash:low" });
	await f.run("threshold");
	await f.run("manual", "--thinking max");
	assert.deepEqual(
		f.calls.map((call) => call.options.reasoning),
		["high", "high", "low", "max"],
	);
	assert.match(f.info[0], /deepseek\/deepseek-flash\n思考级别：high\n/);
	assert.match(f.info[2], /deepseek\/deepseek-flash\n思考级别：low\n/);
});

test("manual --model disables reasoning for non-reasoning models", async (t) => {
	const f = fixture(t);
	f.ctx.modelRegistry.find = () => ({ ...current, reasoning: false });
	await f.run("manual", "--model session/active");
	assert.equal(f.calls[0].options.reasoning, undefined);
	assert.match(f.info[0], /思考级别：off/);
});

test("manual --model respects project trust for saved thinking levels", async (t) => {
	const f = fixture(t);
	const project = join(f.ctx.cwd, ".pi");
	mkdirSync(project);
	writeFileSync(
		join(project, "settings.json"),
		JSON.stringify({ modelThinkingLevels: { "session/active": "high" } }),
	);
	await f.run("manual", "--model session/active");
	f.ctx.isProjectTrusted = () => true;
	await f.run("manual", "--model session/active");
	assert.deepEqual(
		f.calls.map((call) => call.options.reasoning),
		["medium", "high"],
	);
});

test("literal and legacy text survive; non-reasoning model reports off before streaming", async (t) => {
	const f = fixture(t);
	f.configure({ prompt: "" });
	f.ctx.model = { ...current, reasoning: false };
	const stream = f.ctx.modelRegistry.streamSimple.bind(f.ctx.modelRegistry);
	f.ctx.modelRegistry.streamSimple = (...args) => {
		assert.equal(f.info.length, f.calls.length + 1);
		return stream(...args);
	};
	for (const text of ["-- --model literal", "--unknown  focus", "focus --thinking low"]) {
		await f.run("manual", text);
		const focus = text.replace(/^-- /, "");
		assert.ok(f.calls.at(-1).prompt.includes(focus));
		assert.match(f.info.at(-1), /session\/active.*off.*补充：已禁用/s);
		assert.ok(f.info.at(-1).endsWith(`手动追加：${focus}`));
	}
});

test("invalid manual options warn and cancel before sending", async (t) => {
	const f = fixture(t);
	for (const text of [
		"--model",
		"--thinking",
		"--model --thinking low",
		"--model unknown/id",
		"--thinking invalid",
		"--thinking=high",
		"--model=other/org/model",
		"--thinking high --thinking low",
	]) {
		assert.deepEqual(await f.run("manual", text), { cancel: true });
		assert.equal(f.warnings.pop()[1], "warning");
	}
	assert.deepEqual(f.calls, []);
	assert.deepEqual(f.info, []);
});

test("raw flags never reach Pi fallback; bare instructions still do", async (t) => {
	const f = fixture(t);
	f.configure({ prompt: "configured" });
	f.ctx.modelRegistry.streamSimple = () => {
		throw new Error("secret");
	};
	for (const text of ["--thinking medium", "-- --model literal"]) {
		assert.deepEqual(await f.run("manual", text), { cancel: true });
		assert.match(f.warnings.pop()[0], /已取消/);
	}
	assert.equal(await f.run("manual", "bare focus"), undefined);
	assert.match(f.info.at(-1), /session\/active.*low.*补充：已禁用.*bare focus/s);
	assert.doesNotMatch(f.info.at(-1), /configured|secret/);
	f.ctx.thinkingLevel = "max";
	assert.equal(await f.run("manual", "bare focus"), undefined);
	assert.match(f.info.at(-1), /思考级别：high/);
	f.ctx.model = undefined;
	assert.equal(await f.run("manual"), undefined);
	assert.match(f.info.at(-1), /未选择模型\n提示词：/);
});

const oldTask = `- [x] Earlier change ${"旧".repeat(500)}\n  earlier details`;
const history = `## Goal
Deliver
## Constraints & Preferences
- Offline
## Progress
### Done
${oldTask}
- [x] Trial
  failed: wrong target
- [x] First recent
  extra details
- [x] Second recent
- [x] Third recent
### In Progress
- [ ] Current task
### Blocked
- Waiting
## Key Decisions
- Keep tests
## Next Steps
1. Verify
## Critical Context
- Important`;
const modified = "\n\n<modified-files>\nb\n</modified-files>";
const footer = `\n\n<read-files>\na\n</read-files>${modified}`;

test("shortening does not need a session file or tools and ignores obsolete switches without I/O", async (t) => {
	const f = fixture(t);
	delete f.ctx.sessionManager.getSessionFile;
	for (const config of [undefined, { archive: true }, { archive: false }]) {
		if (config) f.configure(config);
		f.responses.push(history);
		const { compaction } = await f.run("manual", "--thinking high");
		assert.equal(compaction.summary, history.replace(`${oldTask}\n`, "") + modified);
		assert.deepEqual(compaction.details, { readFiles: ["a"], modifiedFiles: ["b"] });
		f.completed("manual", compaction);
	}
	assert.equal(f.calls.length, 3);
	assert.deepEqual(f.warnings, []);
	assert.doesNotMatch(JSON.stringify(f.entries), /归档|路径|archive|Earlier change/);
	assert.deepEqual(readdirSync(f.dir).sort(), ["compaction.json", f.ctx.cwd.slice(f.dir.length + 1)]);
});

test("overflow shortens history only and reports estimates without changing the split turn or SDK fields", async (t) => {
	const f = fixture(t);
	split(f.preparation);
	const turn = "### Done\n```\n## Goal\n```\nturn details\n\n\n\n~~~unclosed";
	const continuation = `\n\n---\n\n**Turn Context (split turn):**\n\n${turn}`;
	f.responses.push(history, turn);
	const { compaction } = await f.run("overflow");
	assert.equal(f.calls.length, 2);
	assert.equal(compaction.usage.totalTokens, 8);
	assert.equal(compaction.summary, history.replace(`${oldTask}\n`, "") + continuation + modified);
	assert.deepEqual(compaction.details, { readFiles: ["a"], modifiedFiles: ["b"] });
	f.messages.push({ role: "compactionSummary", summary: compaction.summary });
	f.completed("overflow", compaction);
	const before = Math.ceil((history + continuation + footer).length / 4);
	const after = Math.ceil(compaction.summary.length / 4);
	const lines = f.stats();
	assert.ok(lines[0].startsWith(`上下文估算：900 → ${after} tokens`));
	assert.equal(lines[1], `上下文构成：摘要 ${after}（100.0%）｜其余消息 0（0.0%）`);
	assert.equal(lines[2], "压缩用量：输入 6｜输出 2｜缓存读 0｜缓存写 0");
	assert.equal(lines[3], `摘要估算：${before} → ${after} tokens｜额外减少 ${before - after}`);
	f.shutdown();
	assert.deepEqual(f.render(), ["压缩模型：session/active", "思考级别：medium", "", ...lines]);
});

test("fenced examples protect their whole Done item without hiding unrelated older work", async (t) => {
	const f = fixture(t);
	const task = [
		"- [x] Document examples",
		"  before code",
		"    ````md",
		"```",
		"### In Progress",
		"- [x] example",
		"<!-- comment -->",
		"\n---\n\n**Turn Context (split turn):**\n",
		"~~~",
		"    `````  ",
		"  after code",
	].join("\n");
	const body = history.replace(oldTask, `${task}\n${oldTask}`).replace("Deliver", "Deliver ``` inline ~~~");
	f.responses.push(body);
	const { compaction } = await f.run("threshold");
	assert.ok(compaction.summary.startsWith(body.replace(`${oldTask}\n`, "")));
	assert.ok(compaction.summary.endsWith(modified));
	assert.doesNotMatch(compaction.summary, /<read-files>/);
});

test("only the exact SDK read footer is removed when all Done items are recent", async (t) => {
	const f = fixture(t);
	const recent = history.slice(0, history.indexOf(oldTask)) + history.slice(history.indexOf("- [x] First"));
	const body = `${recent}\n~~~xml${footer}\n~~~~\n\`\`\`text\n### Done\n\`\`\`\``;
	const files = Array.from({ length: 100 }, (_, i) => `src/file-${100 + i}.ts`);
	f.preparation.fileOps.read = new Set(files);
	f.responses.push(body);
	const { compaction } = await f.run("threshold");
	assert.ok(compaction.summary.startsWith(body));
	assert.ok(compaction.summary.endsWith(modified));
	assert.doesNotMatch(compaction.summary, /src\/file-/);
	assert.deepEqual(compaction.details.readFiles, files);
	assert.equal(f.calls.length, 1);
});

test("Done deduplication compares whole failures and never merges recent, fenced or distinct continuations", async (t) => {
	const f = fixture(t);
	const failure = "- [x] Trial\n  failed: wrong target";
	const other = `${failure}\n  needed another reason`;
	const code = "- [x] Code\n  ~~~\n\n\n\n  x\n  ~~~\n  after";
	const recent = "- [x] Same";
	const tasks = [failure, other, code, code, failure, recent, recent, recent];
	const original = history
		.replace(`${oldTask}\n${failure}`, tasks.join("\n\n\n\n"))
		.replace("Deliver", "Deliver\n\n\n\ndetails");
	const body =
		original.slice(0, original.indexOf("- [x] First recent")) +
		original.slice(original.indexOf("### In Progress"));
	f.responses.push(body);
	const { compaction } = await f.run("manual");
	assert.equal(
		compaction.summary,
		body.replace(tasks.join("\n\n\n\n"), tasks.slice(1).join("\n\n")) + modified,
	);
});

test("malformed, ambiguous and unclosed history retains the entire SDK summary without retry", async (t) => {
	const f = fixture(t);
	async function unchanged(text, reason = "摘要格式无法可靠识别") {
		f.responses.push(text);
		const { compaction } = await f.run("threshold");
		assert.equal(compaction.summary, text + footer);
		f.completed("threshold", compaction);
		assert.equal(f.stats()[3], `未精简：${reason}`);
	}
	await unchanged(history.replace("### Blocked", ""));
	await unchanged(`${history}\n### Done`);
	await unchanged(`\`\`\`\n${history}\n\`\`\``);
	await unchanged(`${history}\n\`\`\`invalid\`info\nexample\n\`\`\``);
	await unchanged(`${history}\n~~~~md\n~~~\n\`\`\`\n~~~~ more`, "摘要代码块未闭合");
	await unchanged(history.replace(oldTask, `${oldTask}\n- [ ] incomplete`));
	assert.equal(f.calls.length, 6);
	assert.deepEqual(f.warnings, []);
});

test("no token savings or a local processing failure keeps the SDK result even with manual flags", async (t) => {
	const f = fixture(t);
	f.preparation.fileOps.read.clear();
	const recent = history.slice(0, history.indexOf(oldTask)) + history.slice(history.indexOf("- [x] First"));
	const extraBlank = recent.replace("### Done\n", "### Done\n\n\n");
	// A single byte of savings need not cross Pi's four-character estimate boundary.
	const rounded = (extraBlank.length + modified.length) % 4 === 1 ? `${extraBlank}x` : extraBlank;
	f.responses.push(rounded, history);
	const first = await f.run("manual");
	f.completed("manual", first.compaction);
	assert.equal(first.compaction.summary, rounded + modified);
	assert.equal(f.stats()[3], "未精简：未节省 tokens");
	// SDK reads this flag during preparation, then the local pass checks the split boundary.
	let reads = 0;
	Object.defineProperty(f.preparation, "isSplitTurn", {
		get() {
			if (reads++) throw new Error("private");
			return false;
		},
	});
	const { compaction } = await f.run("manual", "--thinking high");
	assert.equal(compaction.summary, history + modified);
	f.completed("manual", compaction);
	assert.equal(f.stats()[3], "未精简：本地处理失败，已保留原摘要");
	assert.equal(f.calls.length, 2);
	assert.deepEqual(f.warnings, []);
});

test("native fallback stays intact, with no file writes or stale status", async (t) => {
	const f = fixture(t);
	f.configure({ archive: true, model: "missing/model" });
	f.preparation.settings = { keepRecentTokens: 20000 };
	const entry = Object.freeze({ type: "compaction", tokensBefore: 900, summary: history + footer });
	assert.equal(await f.run("manual"), undefined);
	f.completed("manual", entry, false);
	assert.match(f.stats()[0], /耗时/);
	assert.equal(f.stats()[2], "未精简：已回退到 Pi 默认压缩");
	assert.match(f.stats()[3], /保留目标 20,000/);
	f.completed("manual", entry, false);
	assert.doesNotMatch(f.stats().join("\n"), /耗时|未精简|保留目标/);
	assert.equal(entry.summary, history + footer);
	assert.deepEqual(f.calls, []);
	assert.ok(!existsSync(join(f.dir, "context")));
});

test("abort after streaming cancels before shortening", async (t) => {
	const f = fixture(t);
	f.responses.push(history);
	const registry = f.ctx.modelRegistry;
	const stream = registry.streamSimple.bind(registry);
	registry.streamSimple = (...args) => {
		f.controller.abort();
		return stream(...args);
	};
	assert.deepEqual(await f.run("manual"), { cancel: true });
	assert.deepEqual(f.entries, []);
	assert.ok(!existsSync(join(f.dir, "context")));
	assert.deepEqual(f.warnings, []);
});

function split(preparation) {
	preparation.previousSummary = "past progress";
	preparation.isSplitTurn = true;
	preparation.turnPrefixMessages = [{ role: "user", content: "turn start" }];
}

test("overflow preserves previous summary, split turn and combined usage", async (t) => {
	const f = fixture(t);
	split(f.preparation);
	const { compaction } = await f.run("overflow", "--thinking high");
	assert.equal(f.info.length, 1);
	assert.match(f.info[0], /session\/active.*medium.*--thinking high/s);
	assert.doesNotMatch(f.info[0], /past progress|early conversation|turn start/);
	assert.match(f.calls[0].prompt, /past progress/);
	assert.match(f.calls[1].prompt, /turn start/);
	assert.match(compaction.summary, /summary 1.*summary 2/s);
	assert.equal(compaction.usage.totalTokens, 8);
	f.completed("overflow", compaction);
	assert.equal(f.stats()[2], "压缩用量：输入 6｜输出 2｜缓存读 0｜缓存写 0");
});

test("invalid configuration, unknown models and provider errors warn without leaking data", async (t) => {
	const f = fixture(t);
	for (const config of [
		{ unknown: "text" },
		{ prompt: 42 },
		{ model: "wrong/org/model" },
		{ model: "other/org/model:invalid" },
	]) {
		f.configure(config);
		assert.equal(await f.run("manual"), undefined);
	}
	assert.equal(f.calls.length, 0);
	f.configure({});
	f.ctx.modelRegistry.streamSimple = () => {
		throw new Error("secret");
	};
	assert.equal(await f.run("threshold"), undefined);
	assert.equal(f.warnings.length, 5);
	for (const [message, level] of f.warnings) {
		assert.equal(level, "warning");
		assert.doesNotMatch(message, /secret/);
	}
});

test("abort prevents a second split request and cancels rather than falling back", async (t) => {
	const f = fixture(t);
	split(f.preparation);
	const registry = f.ctx.modelRegistry;
	const stream = registry.streamSimple.bind(registry);
	registry.streamSimple = (...args) => {
		f.controller.abort();
		return stream(...args);
	};
	assert.deepEqual(await f.run("overflow"), { cancel: true });
	assert.deepEqual(await f.run("manual"), { cancel: true });
	assert.equal(f.calls.length, 1);
	assert.deepEqual(f.warnings, []);
	assert.equal(f.info.length, 1);
});
