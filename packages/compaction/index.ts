import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
	type CompactionEntry,
	type CompactionResult,
	compact,
	type EntryRenderer,
	type ExtensionAPI,
	type ExtensionContext,
	estimateTokens,
	getAgentDir,
	getLatestCompactionEntry,
	type SessionBeforeCompactEvent,
	type SessionProjection,
	SettingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";

const defaultPrompt =
	"Aim for 2,000–4,000 tokens, never at the expense of important details. Preserve current goals, constraints, user requests, decisions and reasons, pending work, blockers and next steps. Merge older completions and repeated failed attempts, retaining why they failed. Keep the latest tests and results; distinguish unverified hypotheses from facts. Prefer recoverable code references. Remove stale facts and repetition across sections.";
const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function readConfig(): { model?: string; prompt?: string } {
	let text: string;
	try {
		text = readFileSync(join(getAgentDir(), "compaction.json"), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	const config = JSON.parse(text);
	if (
		!config ||
		typeof config !== "object" ||
		Array.isArray(config) ||
		Object.entries(config).some(
			([key, value]) =>
				key !== "archive" && ((key !== "model" && key !== "prompt") || typeof value !== "string"),
		)
	) {
		throw new Error("Invalid compaction.json");
	}
	return { model: config.model, prompt: config.prompt };
}

function parseThinking(value: unknown) {
	return thinkingLevels.find((level) => level === value);
}

function parseInstructions({ reason, customInstructions = "" }: SessionBeforeCompactEvent) {
	let model: string | undefined;
	let thinking: (typeof thinkingLevels)[number] | undefined;
	let focus = customInstructions;
	while (reason === "manual" && focus.startsWith("--")) {
		const option = /^\S+/.exec(focus)?.[0];
		if (option === "--") {
			focus = focus.slice(2).trimStart();
			break;
		}
		if (/^--(model|thinking)=/.test(focus)) return;
		if (option !== "--model" && option !== "--thinking") break;
		focus = focus.slice(option.length).trimStart();
		const value = /^\S+/.exec(focus)?.[0];
		if (!value || value.startsWith("--")) return;
		if (option === "--model") {
			if (model) return;
			model = value;
		} else {
			if (thinking) return;
			thinking = parseThinking(value);
			if (!thinking) return;
		}
		focus = focus.slice(value.length).trimStart();
	}
	return { model, thinking, focus };
}

function resolveModel(ctx: ExtensionContext, spec?: string) {
	const { modelRegistry } = ctx;
	if (spec === undefined) return { model: ctx.model };
	const slash = spec.indexOf("/");
	if (slash < 1 || slash === spec.length - 1) return;
	const provider = spec.slice(0, slash);
	const id = spec.slice(slash + 1);
	const model = modelRegistry.find(provider, id);
	if (model) return { model };

	// A colon can be part of the registered ID, even when followed by a valid level.
	const colon = id.lastIndexOf(":");
	if (colon < 1) return;
	const level = parseThinking(id.slice(colon + 1));
	if (level) return { model: modelRegistry.find(provider, id.slice(0, colon)), thinkingLevel: level };
}

function defaultThinkingLevel(ctx: ExtensionContext, model: NonNullable<ExtensionContext["model"]>) {
	const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
	const level =
		parseThinking(settings.getModelThinkingLevel(model.provider, model.id)) ??
		parseThinking(settings.getDefaultThinkingLevel()) ??
		"medium"; // Pi 1.10's DEFAULT_THINKING_LEVEL is not exported.
	return clampThinkingLevel(model, level);
}

function suggestedLevels(ctx: ExtensionContext, override?: string) {
	let model = ctx.model;
	try {
		model = resolveModel(ctx, override ?? readConfig().model)?.model ?? model;
	} catch {
		// Keep typing usable with invalid config; execution reports the error.
	}
	return supportedLevels(model);
}

function supportedLevels(model: ExtensionContext["model"]) {
	if (!model) return thinkingLevels;
	if (!model.reasoning) return ["off"] as const;
	const map = model.thinkingLevelMap;
	return thinkingLevels.filter((level) =>
		level === "xhigh" || level === "max" ? map?.[level] != null : map?.[level] !== null,
	);
}

function compactSuggestions(ctx: ExtensionContext, text: string, force = false) {
	if (!text.startsWith("/compact ")) return;
	const tokens = text.slice("/compact ".length).trimStart().split(/\s+/);
	const prefix = tokens.pop() ?? "";
	const remaining = new Set(["--model", "--thinking"]);
	let model: string | undefined;
	let pending: string | undefined;
	for (const token of tokens) {
		if (!pending) {
			if (!remaining.delete(token)) return;
			pending = token;
			continue;
		}
		if (token.startsWith("--")) return;
		if (pending === "--model") model = token;
		else if (!parseThinking(token)) return;
		pending = undefined;
	}
	if (pending && prefix.startsWith("--")) return;
	let values: string[];
	if (pending === "--model") {
		const query = prefix.toLowerCase();
		values = ctx.modelRegistry
			.getAvailable()
			.map(({ provider, id }) => `${provider}/${id}`)
			.filter((id) => id.toLowerCase().includes(query));
	} else if (pending === "--thinking") {
		values = suggestedLevels(ctx, model).filter((level) => level.startsWith(prefix));
	} else {
		if (!prefix.startsWith("-") && !(force && !prefix)) return;
		values = [...remaining].filter((option) => option.startsWith(prefix));
	}
	if (values.length) return { prefix, items: values.map((value) => ({ value, label: value })) };
}

function displayedLevel(model: ExtensionContext["model"], thinking: ExtensionContext["thinkingLevel"]) {
	if (!model) return;
	if (!model.reasoning) return "off";
	// Pi omits reasoning for both cases; only report off when the adapter disables it.
	if (!thinking || thinking === "off") {
		if (
			model.api === "openai-completions" &&
			model.compat &&
			"thinkingFormat" in model.compat &&
			model.compat.thinkingFormat === "deepseek" &&
			model.thinkingLevelMap?.off !== null
		)
			return "off";
		return;
	}
	return clampThinkingLevel(model, thinking);
}

function clampThinkingLevel(
	model: NonNullable<ExtensionContext["model"]>,
	thinking: (typeof thinkingLevels)[number],
) {
	const levels = supportedLevels(model);
	const requested = thinkingLevels.indexOf(thinking);
	return levels.find((level) => thinkingLevels.indexOf(level) >= requested) ?? levels.at(-1);
}

function grayBlock(theme: Theme, text: string) {
	const light = theme.appearance === "light";
	return theme.style(text, {
		fg: { kind: "indexed", index: light ? 236 : 254 },
		bg: { kind: "indexed", index: light ? 254 : 236 },
	});
}

function displayText(text: string) {
	return text.replace(/[^\P{Cc}\n\t]|[\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, "");
}

function startText(model: string, instructions?: string) {
	const header = model.replace(/，(思考级别：[a-z]+)$/, "\n$1");
	return instructions ? `${header}\n${instructions}` : header;
}

function notifyStart(
	ctx: ExtensionContext,
	model: ExtensionContext["model"],
	thinking: ExtensionContext["thinkingLevel"],
	prompt: string,
	focus: string,
) {
	const name = model ? `${model.provider}/${model.id}` : "未选择模型";
	const level = displayedLevel(model, thinking);
	const notice = {
		model: `压缩模型：${name}${level ? `，思考级别：${level}` : ""}`,
		instructions: displayText(
			`提示词：Pi 内置摘要模板\n补充：${prompt || "已禁用"}\n手动追加：${focus || "无"}`,
		),
	};
	const text = startText(displayText(notice.model), notice.instructions);
	// notify accepts only text; Pi wraps it and resets terminal styles after each rendered line.
	const shade = (line: string) => grayBlock(ctx.ui.theme, line);
	ctx.ui.notify(ctx.mode === "tui" ? text.split("\n").map(shade).join("\n") : text, "info");
	return notice;
}

function isFileList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((path) => typeof path === "string" && path.length > 0);
}

function hasFileLists(details: unknown): details is { readFiles: string[]; modifiedFiles: string[] } {
	return (
		!!details &&
		typeof details === "object" &&
		"readFiles" in details &&
		"modifiedFiles" in details &&
		isFileList(details.readFiles) &&
		isFileList(details.modifiedFiles)
	);
}

// Pi skips details from hook-generated summaries when preparing the next compaction.
function withPreviousFiles({ preparation, branchEntries }: SessionBeforeCompactEvent) {
	if (!preparation.previousSummary) return preparation;
	const previous = getLatestCompactionEntry(branchEntries);
	if (!previous?.fromHook || previous.summary !== preparation.previousSummary) return preparation;
	const { details } = previous;
	if (!hasFileLists(details)) return preparation;
	const { fileOps } = preparation;
	return {
		...preparation,
		fileOps: {
			...fileOps,
			read: new Set([...fileOps.read, ...details.readFiles]),
			edited: new Set([...fileOps.edited, ...details.modifiedFiles]),
		},
	};
}

const headings = [
	"## Goal",
	"## Constraints & Preferences",
	"## Progress",
	"### Done",
	"### In Progress",
	"### Blocked",
	"## Key Decisions",
	"## Next Steps",
	"## Critical Context",
];
const splitMarker = "\n\n---\n\n**Turn Context (split turn):**\n\n";
const failure =
	/fail|error|exception|blocked|broken|unsuccessful|did not|didn’t|didn't|could not|unable|timeout|regression|revert|rollback|失败|错误|报错|异常|未通过|阻塞|超时|回滚|无效|未能|无法/i;

function scanHistory(history: string) {
	const lines = history.split("\n");
	const fenced = new Set<number>();
	let fence = "";
	let offset = 0;
	for (const [i, line] of lines.entries()) {
		if (line.includes("\r")) return;
		const marker = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
		if (fence) {
			fenced.add(i);
			if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = "";
		} else if (marker) {
			if (marker[1][0] === "`" && marker[2].includes("`")) return;
			fence = marker[1];
			fenced.add(i);
		} else if (line.includes("<!--")) return;
		offset += line.length;
		if (!fence && history.startsWith(splitMarker, offset)) return;
		offset++;
	}
	if (fence) return { reason: "摘要代码块未闭合" };
	return { lines, fenced };
}

// Only remove whole checked items in Pi's exact history layout, never the split-turn prefix summary.
function shortenHistory(lines: string[], fenced: Set<number>) {
	const indices = lines.flatMap((line, i) => (!fenced.has(i) && /^\s*#/.test(line) ? [i] : []));
	if (indices.length !== headings.length || headings.some((title, i) => lines[indices[i]] !== title)) return;
	const [, , progress, done, next] = indices;
	if (indices[0] !== 0 || lines.slice(progress + 1, done).some((line) => line.trim())) return;
	for (const [i, start] of indices.entries()) {
		if (start !== progress && !lines.slice(start + 1, indices[i + 1]).some((line) => line.trim())) return;
	}
	const prefix = lines.slice(0, done + 1);
	const items: { lines: string[]; hasCode: boolean }[] = [];
	for (let i = done + 1; i < next; i++) {
		const line = lines[i];
		const item = items.at(-1);
		if (fenced.has(i)) {
			if (!item) return;
			item.hasCode = true;
			item.lines.push(line);
		} else if (/^- \[x\] \S/.test(line)) items.push({ lines: [line], hasCode: false });
		else if (line.trim() && (!item || !/^ {2,3}\S/.test(line))) return;
		else if (item) item.lines.push(line);
		else if (line || prefix.at(-1) !== "") prefix.push(line);
	}
	// Only normalize empty separators. Whitespace inside continuations and code is significant.
	const kept: string[] = [];
	const seen = new Set<string>();
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i];
		let end = item.lines.length;
		while (item.lines[end - 1] === "") end--;
		const task = item.lines.slice(0, end).join("\n");
		if (i < items.length - 3 && !item.hasCode && (!failure.test(task) || seen.has(task))) continue;
		seen.add(task);
		kept.push(end < item.lines.length ? `${task}\n` : task);
	}
	return [...prefix, ...kept.reverse(), ...lines.slice(next)].join("\n");
}

function fileFooter(tag: string, files: string[]) {
	return files.length ? `\n\n<${tag}>\n${files.join("\n")}\n</${tag}>` : "";
}

function shortenSummary(result: CompactionResult, event: SessionBeforeCompactEvent) {
	const { summary, details } = result;
	const format = { reason: "摘要格式无法可靠识别" };
	if (!hasFileLists(details)) return format;
	const modified = fileFooter("modified-files", details.modifiedFiles);
	const footer = fileFooter("read-files", details.readFiles) + modified;
	if (!summary.endsWith(footer)) return format;
	const body = summary.slice(0, summary.length - footer.length);
	const split = event.preparation.isSplitTurn && event.preparation.turnPrefixMessages.length > 0;
	// Never let a fence in the continuation close an unfinished history example.
	const [history, turn, extra] = split ? body.split(splitMarker) : [body];
	if (extra !== undefined || split !== (turn !== undefined)) return format;
	const scanned = scanHistory(history);
	if (!scanned) return format;
	if (!scanned.lines) return { reason: scanned.reason };
	const shortened = shortenHistory(scanned.lines, scanned.fenced);
	if (!shortened) return format;
	return { candidate: shortened + body.slice(history.length) + modified };
}

function refineSummary(result: CompactionResult, event: SessionBeforeCompactEvent) {
	try {
		const plan = shortenSummary(result, event);
		if ("reason" in plan) return { compaction: result, status: `未精简：${plan.reason}` };
		const tokens = (summary: string) =>
			estimateTokens({ role: "compactionSummary", summary, tokensBefore: result.tokensBefore, timestamp: 0 });
		const before = tokens(result.summary);
		const after = tokens(plan.candidate);
		if (after >= before) return { compaction: result, status: "未精简：未节省 tokens" };
		return {
			compaction: { ...result, summary: plan.candidate },
			status: `摘要估算：${count(before)} → ${count(after)} tokens｜额外减少 ${count(before - after)}`,
		};
	} catch {
		return { compaction: result, status: "未精简：本地处理失败，已保留原摘要" };
	}
}

const count = new Intl.NumberFormat("en-US").format;
const decimal = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 4 }).format;
const statsKey = "compaction-stats";

function compactionStats({ tokensBefore: before, usage }: CompactionEntry, summary: number, rest: number) {
	const after = summary + rest;
	const difference = Math.abs(before - after);
	let change = difference ? `${before > after ? "减少" : "增加"} ${count(difference)}` : "无变化";
	if (before) change += `（${decimal((difference / before) * 100)}%）`;
	const ratio = after ? `｜压缩比 ${decimal(before / after)}:1` : "";
	const share = after ? Math.round((summary / after) * 1000) / 10 : 0;
	const lines = [
		`上下文估算：${count(before)} → ${count(after)} tokens｜${change}${ratio}`,
		`上下文构成：摘要 ${count(summary)}（${share.toFixed(1)}%）｜其余消息 ${count(rest)}（${(after ? 100 - share : 0).toFixed(1)}%）`,
	];
	if (usage) {
		const { input, output, cacheRead, cacheWrite, cost } = usage;
		const price = cost?.total > 0 ? `｜费用 $${decimal(cost.total)}` : "";
		lines.push(
			`压缩用量：输入 ${count(input)}｜输出 ${count(output)}｜缓存读 ${count(cacheRead)}｜缓存写 ${count(cacheWrite)}${price}`,
		);
	}
	return lines;
}

const safeToolName = /^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/;

const retainedLabels = [
	"用户",
	"Agent",
	"  正文回复",
	"  思考内容",
	"  工具调用",
	"工具结果",
	"其他消息",
	"其中图片",
];

function projectionStats(messages: SessionProjection["messages"], target?: number) {
	type Counter = { messages: number; tokens: number };
	const rows = new Map<string, Counter>();
	const tools = new Map<string, Counter>();
	function add(name: string, tokens: number, group = rows) {
		const row = group.get(name) ?? { messages: 0, tokens: 0 };
		row.messages++;
		row.tokens += tokens;
		group.set(name, row);
	}
	let summary = 0;
	let rest = 0;
	let retained = 0;
	for (const message of messages) {
		const tokens = estimateTokens(message);
		if (message.role === "compactionSummary") {
			summary += tokens;
			continue;
		}
		retained++;
		rest += tokens;
		if (message.role === "assistant") {
			add("Agent", tokens);
			// Pi 1.10 rounds chars / 4 once per message. Assign only the remaining tokens to calls.
			let text: number | undefined;
			let thinking: number | undefined;
			let calls = false;
			for (const block of message.content) {
				if (block.type === "text") text = (text ?? 0) + block.text.length;
				if (block.type === "thinking") thinking = (thinking ?? 0) + block.thinking.length;
				if (block.type === "toolCall") calls = true;
			}
			const reply = Math.ceil((text ?? 0) / 4);
			const prose = Math.ceil(((text ?? 0) + (thinking ?? 0)) / 4);
			if (text !== undefined) add("  正文回复", reply);
			if (thinking !== undefined) add("  思考内容", prose - reply);
			if (calls) add("  工具调用", tokens - prose);
			continue;
		}
		if (message.role === "user") add("用户", tokens);
		else if (message.role === "toolResult") {
			add("工具结果", tokens);
			const name = message.toolName;
			add(typeof name === "string" && safeToolName.test(name) ? name : "未知工具", tokens, tools);
		} else add("其他消息", tokens);
		if (tokens && "content" in message && Array.isArray(message.content)) {
			const images = message.content.filter((block) => block.type === "image").length;
			if (images) add("其中图片", images * 1200); // Pi 1.10 counts 4,800 characters per image.
		}
	}
	const goal =
		target !== undefined && Number.isSafeInteger(target) && target >= 0 ? `｜保留目标 ${count(target)}` : "";
	const lines = [`保留消息分析：${count(retained)} 条｜${count(rest)} tokens${goal}`];
	const format = (row: Counter) =>
		`${count(row.messages)} 条｜${count(row.tokens)} tokens（${(rest ? (row.tokens / rest) * 100 : 0).toFixed(1)}%）`;
	for (const label of retainedLabels) {
		const row = rows.get(label);
		if (row) lines.push(`${label}：${format(row)}`);
	}
	const ranked = [...tools].sort(
		([a, left], [b, right]) => right.tokens - left.tokens || (a < b ? -1 : a > b ? 1 : 0),
	);
	for (const [i, [name, row]] of ranked.slice(0, 3).entries()) {
		lines.push(`工具结果 TOP ${i + 1}：${name}｜${format(row)}`);
	}
	return { summary, rest, lines };
}

function validStat(line: unknown): line is string {
	if (typeof line !== "string" || line.length > 8192 || /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(line))
		return false;
	if (/^(?:压缩模型|归档|路径)：/.test(line)) return true;
	if (line.length > 256) return false;
	if (/^(?:上下文估算|上下文构成|压缩用量|摘要估算|未精简|保留消息分析)：/.test(line)) return true;
	const row = /^([^：]+)：(?:([^｜]+)｜)?[\d,]+ 条｜[\d,]+ tokens（\d{1,3}\.\d%）$/.exec(line);
	if (!row) return false;
	const [, label, name] = row;
	if (!name) return retainedLabels.includes(label);
	return /^工具结果 TOP [123]$/.test(label) && (safeToolName.test(name) || name === "未知工具");
}

type Expanded = { model: boolean; stats: boolean };

function historyBlocks(theme: Theme, lines: string[], instructions?: string, expanded?: Expanded) {
	// Pi supplies pi-tui through its loader; native ESM resolves it from the SDK's dependencies.
	const load =
		typeof require === "function"
			? require
			: createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
	type Component = NonNullable<ReturnType<EntryRenderer>>;
	const {
		Text,
		MouseRegion,
		Container,
		Spacer,
	}: {
		Text: new (
			text: string,
			x: number,
			y: number,
			bg: (line: string) => string,
		) => Component & { setText(text: string): void };
		MouseRegion: new (child: Component, onMouse: NonNullable<Component["handleMouse"]>) => Component;
		Container: new () => Component & { addChild(child: Component): void };
		Spacer: new (lines: number) => Component;
	} = load("@earendil-works/pi-tui");
	const output = new Container();
	const block = (text: string) => new Text(text, 1, 0, (line) => grayBlock(theme, line));
	function section(key: keyof Expanded, title: string, body: string) {
		if (!expanded || !body) {
			output.addChild(
				block(key === "model" ? startText(title, body) : [title, body].filter(Boolean).join("\n")),
			);
			return;
		}
		const label = () => `${expanded[key] ? "▾" : "▸"} ${title}`;
		const header = block(label());
		const content = block(expanded[key] ? body : "");
		output.addChild(
			new MouseRegion(header, (event) => {
				if (event.button !== "left" || event.shift || event.ctrl || event.alt) return;
				if (event.type === "press") return { handled: true, render: false };
				if (event.type !== "click") return;
				expanded[key] = !expanded[key];
				header.setText(label());
				content.setText(expanded[key] ? body : "");
				return { handled: true, render: true };
			}),
		);
		output.addChild(content);
	}
	const [header, ...rest] = lines;
	const hasStart = header.startsWith("压缩模型：");
	if (hasStart) {
		section("model", header, instructions ?? "");
		output.addChild(new Spacer(1));
	}
	const [title, ...body] = hasStart ? rest : lines;
	section("stats", title, body.join("\n"));
	return output;
}

// Entry renderers receive no TUI. A temporary zero-row factory gets Pi's live mode, including CLI overrides.
function fullscreenMode(ctx: ExtensionContext) {
	const key = "compaction-stats:screen-mode";
	let fullscreen: (() => boolean) | undefined;
	try {
		try {
			ctx.ui.setWidget(key, (tui) => {
				fullscreen = () => tui.mode === "fullscreen";
				return { render: () => [], invalidate() {} };
			});
		} finally {
			ctx.ui.setWidget(key, undefined);
		}
		return fullscreen;
	} catch {
		return undefined; // Without mouse support keep both sections visible.
	}
}

export default function (pi: ExtensionAPI) {
	const sessionPrompts = new Map<string, string>();
	const expansion = new Map<string, Expanded>();
	let fullscreen: (() => boolean) | undefined;
	type Attempt = {
		started: number;
		reason: SessionBeforeCompactEvent["reason"];
		signal: AbortSignal;
		sessionId: string;
		notice?: ReturnType<typeof notifyStart>;
		target?: number;
		status?: string;
		fallback?: boolean;
	};
	let pending: Attempt | undefined;

	pi.registerEntryRenderer(statsKey, ({ id, data }, _options, theme) => {
		if (!Array.isArray(data) || data.length < 2 || data.length > 17 || !data.every(validStat)) return;
		const lines = data.filter((line) => !/^(归档|路径)：/.test(line));
		const index = lines[0]?.startsWith("压缩模型：") ? 1 : 0;
		if (!lines[index]?.startsWith("上下文估算：") || !lines[index + 1]?.startsWith("上下文构成：")) return;
		let expanded: Expanded | undefined;
		if (fullscreen?.()) {
			expanded = expansion.get(id) ?? { model: false, stats: true };
			expansion.set(id, expanded);
		}
		return historyBlocks(theme, lines, sessionPrompts.get(id), expanded);
	});

	pi.on("session_shutdown", () => {
		pending = undefined;
		sessionPrompts.clear();
		expansion.clear();
		fullscreen = undefined;
	});
	pi.on("session_compact_failed", () => {
		pending = undefined;
	});

	pi.on("session_compact", ({ compactionEntry, reason, fromExtension }, ctx) => {
		const attempt = pending;
		pending = undefined;
		if (ctx.mode !== "tui") return;
		try {
			const current =
				attempt?.reason === reason &&
				!attempt.signal.aborted &&
				fromExtension === !attempt.fallback &&
				attempt.sessionId === ctx.sessionManager.getSessionId()
					? attempt
					: undefined;
			const elapsed = current && performance.now() - current.started;
			// Pi 1.10 looks up the first matching summary, which can belong to an older compaction.
			const latest = getLatestCompactionEntry(ctx.sessionManager.getBranch());
			const entry = latest?.summary === compactionEntry.summary ? latest : compactionEntry;
			const { messages } = ctx.sessionManager.buildSessionProjection();
			const stats = projectionStats(messages, current?.target);
			const lines = compactionStats(entry, stats.summary, stats.rest);
			if (current?.status) lines.push(current.status);
			lines.push(...stats.lines);
			if (elapsed !== undefined) lines[0] += `｜耗时 ${(elapsed / 1000).toFixed(1)} 秒`;
			if (current?.notice && validStat(current.notice.model)) lines.unshift(current.notice.model);
			pi.appendEntry(statsKey, lines);
			// appendEntry returns void. Remember the private part only for this session's rebuilds.
			const leaf = ctx.sessionManager.getLeafEntry();
			if (current?.notice && leaf?.type === "custom" && leaf.data === lines) {
				sessionPrompts.set(leaf.id, current.notice.instructions);
				if (sessionPrompts.size > 32) {
					const [oldest] = sessionPrompts.keys();
					sessionPrompts.delete(oldest);
				}
			}
		} catch {
			ctx.ui.notify("压缩已完成，无法记录压缩统计。", "warning");
		}
	});

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		fullscreen = fullscreenMode(ctx);
		ctx.ui.addAutocompleteProvider((current) => ({
			triggerCharacters: current.triggerCharacters,
			applyCompletion: current.applyCompletion.bind(current),
			shouldTriggerFileCompletion(lines, line, col) {
				// Pi normally trims the trailing space and blocks Tab as if still typing the command name.
				if (line === 0 && /^\/compact +$/.test(lines[0].slice(0, col))) return true;
				return current.shouldTriggerFileCompletion?.(lines, line, col) ?? true;
			},
			async getSuggestions(lines, line, col, options) {
				if (options.signal.aborted) return null;
				if (line === 0) {
					const result = compactSuggestions(ctx, lines[line].slice(0, col), options.force);
					if (result) return result;
				}
				return current.getSuggestions(lines, line, col, options);
			},
		}));
	});

	pi.on("session_before_compact", async (event, ctx) => {
		const started = performance.now();
		pending = undefined;
		const { signal, customInstructions = "" } = event;
		if (signal.aborted) return { cancel: true };
		const manual = parseInstructions(event);
		if (!manual) {
			ctx.ui.notify(
				"压缩参数无效，已取消。用法：/compact --model 提供商/模型 --thinking 级别 追加指令",
				"warning",
			);
			return { cancel: true };
		}
		const attempt: Attempt = {
			started,
			reason: event.reason,
			signal,
			sessionId: ctx.sessionManager.getSessionId(),
			target: event.preparation.settings?.keepRecentTokens,
		};
		pending = attempt;
		function cancel() {
			if (pending === attempt) pending = undefined;
			return { cancel: true };
		}
		const { model: override, thinking, focus } = manual;
		let warning = "无法读取 compaction.json 或配置无效";
		let compaction: CompactionResult;
		try {
			const { model, prompt = defaultPrompt } = readConfig();
			warning = "找不到压缩模型或思考级别无效";
			const target = resolveModel(ctx, override ?? model);
			if (!target?.model) throw new Error(warning);
			const level =
				thinking ??
				target.thinkingLevel ??
				(override ? defaultThinkingLevel(ctx, target.model) : clampThinkingLevel(target.model, "medium"));
			warning = "生成压缩摘要失败";
			const instructions = [prompt, focus].filter(Boolean).join("\n\n");
			attempt.notice = notifyStart(ctx, target.model, level, prompt, focus);
			compaction = await compact(
				withPreviousFiles(event),
				target.model,
				undefined,
				undefined,
				instructions,
				signal,
				level,
				(...args) => {
					// A split turn can require a second request after the history summary.
					signal.throwIfAborted();
					return ctx.modelRegistry.streamSimple(...args);
				},
			);
		} catch {
			if (signal.aborted) return cancel();
			// Pi's fallback receives the original instructions, including any flags.
			if (focus !== customInstructions) {
				ctx.ui.notify(`${warning}，已取消压缩。`, "warning");
				return cancel();
			}
			attempt.fallback = true;
			attempt.status = "未精简：已回退到 Pi 默认压缩";
			ctx.ui.notify(`${warning}，改用 Pi 默认压缩。`, "warning");
			attempt.notice = notifyStart(ctx, ctx.model, ctx.thinkingLevel, "", customInstructions);
			return;
		}
		if (signal.aborted) return cancel();
		const refined = refineSummary(compaction, event);
		attempt.status = refined.status;
		return { compaction: refined.compaction };
	});
}
