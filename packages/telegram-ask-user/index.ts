import { createRequire } from "node:module";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Only the fields used on RPIV's public prompt and answer events.
type AskUserPromptQuestion = {
	header: string;
	question: string;
	multiSelect: boolean;
	options: { label: string; description: string; hasPreview: boolean }[];
};
type AskUserAnswerEntry = { questionIndex: number; optionIndexes: number[] };

// Only Pi's installed Telegram extension supplies the delivery module.
const scope = { kind: "instance" } as const;
type TelegramChoiceOption = { id: string; label: string; style?: "success" };
type TelegramChoiceHandle = {
	generation: string;
	target: { chatId: number; threadId?: number };
	result: Promise<{ status: string; choiceId?: string }>;
};
type Delivery = {
	openTelegramChoice(request: {
		owner: string;
		scope: typeof scope;
		question: string;
		choices: TelegramChoiceOption[];
		cancelLabel: string;
		timeoutMs: number;
		signal: AbortSignal;
	}): Promise<{ ok: false } | { ok: true; handle: TelegramChoiceHandle }>;
	sendTelegramView(view: { text: string }, options: { scope: typeof scope }): Promise<unknown>;
};
const timeoutMs = 15 * 60_000;

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isQuestion(q: unknown): q is AskUserPromptQuestion {
	return (
		record(q) &&
		typeof q.header === "string" &&
		typeof q.question === "string" &&
		!!q.question.trim() &&
		typeof q.multiSelect === "boolean" &&
		Array.isArray(q.options) &&
		q.options.length >= 2 &&
		q.options.length <= 4 &&
		q.options.every(
			(o) =>
				record(o) &&
				typeof o.label === "string" &&
				!!o.label.trim() &&
				typeof o.description === "string" &&
				typeof o.hasPreview === "boolean",
		)
	);
}

function formatQuestion(q: AskUserPromptQuestion, index: number, total: number) {
	const hint = q.multiSelect ? "多选 · 再点取消选中，选好后确认" : "单选";
	const details = q.options.map((o, i) => `${i + 1}. ${o.label}\n${o.description}`);
	return [`${index + 1}/${total} · ${q.header} · ${hint}`, q.question, ...details].join("\n\n");
}

async function collect(tg: Delivery, questions: AskUserPromptQuestion[], signal: AbortSignal) {
	const prompts = questions.map((q, i) => formatQuestion(q, i, questions.length));
	// The event carries only hasPreview, never the preview itself. Don't ask blind or truncate.
	if (questions.some((q) => q.options.some((o) => o.hasPreview)) || prompts.some((s) => s.length > 4000)) {
		await tg.sendTelegramView({ text: "Pi 有一份含预览或较长的问卷，请在电脑上查看并回答。" }, { scope });
		return;
	}

	const answers: AskUserAnswerEntry[] = [];
	let first: TelegramChoiceHandle | undefined;
	for (const [questionIndex, q] of questions.entries()) {
		const selected = new Set<number>();
		// The public Choice API accepts one click per handle. Reopen for each multi-select toggle.
		while (!signal.aborted) {
			const choices: TelegramChoiceOption[] = q.options.map((o, i) => ({
				id: `option:${i}`,
				label: `${selected.has(i) ? "✓ " : ""}${i + 1}. ${o.label}`,
			}));
			if (q.multiSelect && selected.size) {
				choices.push({ id: "done", label: `确认本题（已选 ${selected.size} 项）`, style: "success" });
			}
			choices.push({ id: "local", label: "回电脑填写" });
			const opened = await tg.openTelegramChoice({
				owner: "telegram-ask-user",
				scope,
				question: prompts[questionIndex],
				choices,
				cancelLabel: "取消整份问卷",
				timeoutMs,
				signal,
			});
			if (!opened.ok || signal.aborted) return;
			const { handle } = opened;
			first ??= handle;
			if (
				first.generation !== handle.generation ||
				first.target.chatId !== handle.target.chatId ||
				first.target.threadId !== handle.target.threadId
			)
				return;

			const decision = await handle.result;
			if (signal.aborted) return;
			if (decision.status === "cancelled") return { cancel: true };
			if (decision.status !== "selected" || decision.choiceId === "local") return;
			if (q.multiSelect && decision.choiceId === "done" && selected.size) break;
			const index = q.options.findIndex((_, i) => decision.choiceId === `option:${i}`);
			if (index === -1) return;
			if (!selected.delete(index)) selected.add(index);
			if (!q.multiSelect) break;
		}
		if (signal.aborted) return;
		answers.push({ questionIndex, optionIndexes: [...selected].sort((a, b) => a - b) });
	}
	return { answers };
}

export function registerBridge(pi: ExtensionAPI, tg: Delivery) {
	const pending = new Map<string, AbortController>();
	let interactive = false;
	pi.on("session_start", (_event, ctx) => {
		interactive = ctx.mode === "tui";
	});

	const offClosed = pi.events.on("rpiv:ask-user:blocked", (event) => {
		if (record(event) && event.active === false && typeof event.toolCallId === "string") {
			pending.get(event.toolCallId)?.abort();
		}
	});
	const offPrompt = pi.events.on("rpiv:ask-user:prompt", async (event) => {
		if (!interactive || !record(event)) return;
		const { toolCallId, questions } = event;
		if (
			typeof toolCallId !== "string" ||
			!toolCallId.trim() ||
			pending.has(toolCallId) ||
			!Array.isArray(questions) ||
			!questions.length ||
			questions.length > 4 ||
			!questions.every(isQuestion)
		)
			return;

		const controller = new AbortController();
		pending.set(toolCallId, controller);
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		timer.unref();
		try {
			const result = await collect(tg, questions, controller.signal);
			if (result && !controller.signal.aborted) {
				// RPIV validates the complete questionnaire and arbitrates the first answer, including TUI input.
				pi.events.emit("rpiv:ask-user:answer", { toolCallId, ...result });
			}
		} catch {
			// Keep the original terminal dialog open. Never retry uncertain delivery or log question data.
			if (!controller.signal.aborted) console.warn("[telegram-ask-user] 手机问卷不可用，请在电脑上回答。");
		} finally {
			clearTimeout(timer);
			controller.abort();
			pending.delete(toolCallId);
		}
	});
	pi.on("session_shutdown", () => {
		interactive = false;
		offPrompt();
		offClosed();
		for (const controller of pending.values()) controller.abort();
		pending.clear();
	});
}

export default async function telegramAskUser(pi: ExtensionAPI) {
	// Resolve from Pi's managed npm directory, not the workspace's development dependencies.
	const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
	const packages = createRequire(join(getAgentDir(), "npm", "package.json"));
	let delivery: Delivery;
	try {
		delivery = await import(packages.resolve("@llblab/pi-telegram/delivery"));
	} catch {
		console.warn("[telegram-ask-user] 无法加载 Pi 的 Telegram 扩展，请在电脑上回答。");
		return;
	}
	registerBridge(pi, delivery);
}
