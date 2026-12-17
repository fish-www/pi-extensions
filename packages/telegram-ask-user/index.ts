import { createHash, randomBytes } from "node:crypto";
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
type AskUserAnswerEntry = { questionIndex: number; optionIndexes?: number[]; text?: string };

// Only Pi's installed Telegram extension supplies the delivery module.
const scope = { kind: "instance" } as const;
type TelegramChoiceOption = { id: string; label: string; style?: "success" };
type Binding = { generation: string; target: { chatId: number; threadId?: number } };
type TelegramChoiceHandle = Binding & { result: Promise<{ status: string; choiceId?: string }> };
type ViewHandle = Binding & { messageIds: readonly number[] };
type View = {
	text: string;
	replyMarkup?: { inline_keyboard: { text: string; callback_data: string; style?: "success" }[][] };
};
type ViewResult = { ok: true; value: ViewHandle } | { ok: false; reason: string; partial?: ViewHandle };
type Execution = { updateId: number; signal: AbortSignal; isCurrent(): boolean; assertCurrent(): void };
type Updates = {
	registerTelegramUpdateHandler(
		handler: (update: unknown, execution?: Execution) => Promise<"pass" | "consume">,
		options: { groupChatIds: number[] },
	): () => void;
};
type CardInput = { query: Record<string, unknown> } | { text: string; messageId: number };
type Report = (stage: string) => void;
type Trace = { tag: string; report: Report; retired: boolean; rejections: number };
type Traces = Map<string, Trace>;

function rejected(trace: Trace | undefined, reason: string) {
	if (!trace) return;
	trace.rejections++;
	trace.report(`reply → rejected: ${reason}`);
}

function editReason(reason: unknown) {
	return (
		[
			"stale-handle",
			"transport-failed",
			"runtime-unavailable",
			"target-unavailable",
			"target-unauthorized",
			"message-unavailable",
			"rate-limited",
			"transport-retryable",
			"invalid-view",
			"commit-unknown",
		].find((code) => code === reason) ?? "unknown"
	);
}

type Card = {
	trace: Trace;
	handle: ViewHandle;
	tag: string;
	respond(input: CardInput, execution: Execution): Promise<void>;
};
type Cards = Map<string, Card>;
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
	sendTelegramView(view: View, options: { scope: typeof scope }): Promise<ViewResult>;
	editTelegramView?(handle: ViewHandle, view: View): Promise<ViewResult>;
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

function sameBinding(a: Binding, b: Binding) {
	return (
		a.generation === b.generation &&
		a.target.chatId === b.target.chatId &&
		a.target.threadId === b.target.threadId
	);
}

function choicesFor(q: AskUserPromptQuestion, selected: Set<number>, count = selected.size) {
	const choices: TelegramChoiceOption[] = q.options.map((o, i) => ({
		id: `option:${i}`,
		label: `${selected.has(i) ? "✓ " : ""}${i + 1}. ${o.label}`,
	}));
	if (q.multiSelect && count) {
		choices.push({ id: "done", label: `确认本题（已选 ${count} 项）`, style: "success" });
	}
	choices.push({ id: "local", label: "回电脑填写" });
	return choices;
}

const prefix = "telegram-ask-user:2:";
// Only routing metadata survives reload in the same JS global, never a question, answer or handle.
const routeKey = Symbol.for("telegram-ask-user:route:v2");
const historyKey = Symbol.for("telegram-ask-user:history:v1");
type Receipt = { until: number; tag?: string };
const shared = globalThis as typeof globalThis & { [routeKey]?: Buffer; [historyKey]?: Map<string, Receipt> };
shared[routeKey] ??= randomBytes(9);
shared[historyKey] ??= new Map();
const route = shared[routeKey];
const history = shared[historyKey];

function positiveId(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function fingerprint(threadId: number | undefined, messageId: number) {
	return createHash("sha256")
		.update(JSON.stringify([threadId, messageId]))
		.digest()
		.subarray(0, 8);
}

// Telegram private message IDs are chat-wide. Deliberately omit the topic here so a
// cross-topic reference is still recognized, then check the exact topic before accepting.
function messageKey(chat: unknown, id: unknown) {
	return positiveId(chat) && positiveId(id) ? `${chat}:${id}` : "";
}

function remember(key: string, tag?: string) {
	if (!key) return;
	history.set(key, { until: Date.now() + 2 * timeoutMs, tag });
	if (history.size > 512) history.delete(history.keys().next().value ?? "");
}

function receipt(key: string) {
	const item = history.get(key);
	if (item && item.until > Date.now()) return item;
	history.delete(key);
}

// A compact, checksummed routing hint, not proof of authority. No user text is parsed as a command.
function address(chat: number, thread: number | undefined, id: number) {
	return createHash("sha256")
		.update(JSON.stringify([chat, thread, id]))
		.digest()
		.subarray(0, 6);
}

function checksum(body: string) {
	return createHash("sha256").update(body).digest("base64url").slice(0, 4);
}

function cardTag(deadline: number, handle?: ViewHandle) {
	const bytes = Buffer.alloc(21);
	route.copy(bytes);
	bytes.writeUIntBE(deadline, 9, 6);
	if (handle) address(handle.target.chatId, handle.target.threadId, handle.messageIds[0]).copy(bytes, 15);
	return bytes.toString("base64url");
}

function footer(tag: string) {
	return `[问卷·${tag}${checksum(tag)}]`;
}

function readTag(text: unknown) {
	if (typeof text !== "string") return;
	const match = /^\[问卷·([\w-]{28})([\w-]{4})\]$/m.exec(text);
	if (match && checksum(match[1]) === match[2]) return match[1];
}

function indirect(message: Record<string, unknown>) {
	return (
		Object.keys(message).some((key) => key.startsWith("forward_")) ||
		message.is_automatic_forward === true ||
		message.sender_chat !== undefined ||
		message.via_bot !== undefined ||
		message.business_connection_id !== undefined ||
		message.guest_query_id !== undefined ||
		message.reply_to_story !== undefined
	);
}

function matchesParent(parent: Record<string, unknown>, chatId: number, thread: number | undefined) {
	const { chat, from, message_thread_id: topic, date } = parent;
	return (
		!indirect(parent) &&
		parent.reply_to_message === undefined &&
		parent.external_reply === undefined &&
		(topic === undefined || topic === thread) &&
		(chat === undefined || (record(chat) && chat.type === "private" && chat.id === chatId)) &&
		(from === undefined ||
			(record(from) && from.is_bot === true && positiveId(from.id) && from.id !== chatId)) &&
		(date === undefined || positiveId(date))
	);
}

function controlRoute(data: string, id: unknown, thread: unknown) {
	if (data.length !== 64) return "consume";
	const bytes = Buffer.from(data.slice(prefix.length), "base64url");
	if (
		bytes.length !== 33 ||
		prefix + bytes.toString("base64url") !== data ||
		Date.now() >= bytes.readUIntBE(18, 6) ||
		!positiveId(id) ||
		(thread !== undefined && !positiveId(thread)) ||
		!bytes.subarray(24, 32).equals(fingerprint(thread, id))
	)
		return "consume";
	return route.equals(bytes.subarray(0, 9)) ? "own" : "pass";
}

function routeReply(cards: Cards, traces: Traces, message: Record<string, unknown>, edited: boolean) {
	const { chat, from, message_id: id, message_thread_id: thread } = message;
	const chatId = record(chat) ? chat.id : undefined;
	const source = messageKey(chatId, id);
	const duplicate = receipt(source);
	const parent = record(message.reply_to_message) ? message.reply_to_message : undefined;
	const ref = messageKey(chatId, parent?.message_id);
	const trace = traces.get(ref);
	if (duplicate) {
		rejected(trace, edited ? "edited" : "duplicate");
		return "consume";
	}
	const card = cards.get(ref);
	const known = card ?? receipt(ref);
	const tag = readTag(parent?.text);
	const reject = (reason: string, key = ref, hint = tag) => {
		remember(source);
		const local = trace ?? traces.get(key) ?? (hint && [...traces.values()].find((t) => t.tag === hint));
		if (local) rejected(local, reason);
		return "consume" as const;
	};
	// Edits and replies to answers may arrive without any trace of the original question.
	const external = message.external_reply;
	const nested = parent?.reply_to_message;
	for (const other of [external, nested]) {
		if (!record(other)) continue;
		const key = messageKey(record(other.chat) ? other.chat.id : chatId, other.message_id);
		if (cards.has(key) || receipt(key)) return reject("indirect-reference", key);
		const otherTag = readTag(other.text);
		if (otherTag) return reject("indirect-reference", key, otherTag);
	}
	const quote = record(message.quote) ? readTag(message.quote.text) : undefined;
	if (!known && record(parent?.from) && parent.from.is_bot === false) return "pass";
	if (!known && !tag) {
		const hint = quote || readTag(parent?.caption);
		if (hint) return reject("partial-reference", ref, hint);
		// Even a partial reference may still identify a misdirected or retired keyboard.
		const rows = record(parent?.reply_markup) && parent.reply_markup.inline_keyboard;
		const data = Array.isArray(rows) && rows[0]?.[0]?.callback_data;
		if (typeof data !== "string" || !data.startsWith(prefix) || data.length !== 64) return "pass";
		remember(source);
		return controlRoute(data, parent?.message_id, thread) === "pass" ? "pass" : "consume";
	}
	const label = known ? known.tag : tag;
	if (!parent || !label) return reject("partial-reference");
	if ((tag && tag !== label) || (quote && quote !== label)) return reject("wrong-reference");
	if (edited || message.edit_date !== undefined) return reject("edited");
	if (external !== undefined || indirect(message)) return reject("indirect");
	if (
		!record(chat) ||
		chat.type !== "private" ||
		!positiveId(chatId) ||
		!record(from) ||
		from.id !== chatId ||
		from.is_bot !== false
	)
		return reject("identity");
	if (!positiveId(id) || !positiveId(message.date)) return reject("invalid-metadata");
	if (!positiveId(parent.message_id)) return reject("partial-reference");
	if ((card && card.handle.target.threadId !== thread) || (thread !== undefined && !positiveId(thread)))
		return reject("topic");
	if (!matchesParent(parent, chatId, thread)) return reject("invalid-parent");

	const bytes = Buffer.from(label, "base64url");
	if (Date.now() >= bytes.readUIntBE(9, 6)) return reject("expired");
	if (!bytes.subarray(15).equals(address(chatId, thread, parent.message_id)))
		return reject("wrong-reference");
	if (!known) remember(ref, label);
	remember(source);
	// The leader sees raw messages before the owning Threaded instance does.
	if (!route.equals(bytes.subarray(0, 9))) return "pass";
	const text = typeof message.text === "string" ? message.text.trim() : "";
	if (!card || !text || message.caption !== undefined || message.rich_message !== undefined) {
		rejected(trace, !card ? (trace?.retired ? "inactive" : "busy") : "unsupported-format");
		return "consume";
	}
	return { card, input: { text, messageId: id } };
}

function matchesPrivateMessage(query: Record<string, unknown>, handle: ViewHandle) {
	const { from, message } = query;
	const { chatId, threadId } = handle.target;
	return (
		record(from) &&
		from.is_bot === false &&
		from.id === chatId &&
		record(message) &&
		record(message.chat) &&
		message.chat.type === "private" &&
		message.chat.id === chatId &&
		message.message_thread_id === threadId &&
		message.message_id === handle.messageIds[0] &&
		positiveId(message.date)
	);
}

async function askOnCard(
	tg: Delivery,
	cards: Cards,
	q: AskUserPromptQuestion,
	prompt: string,
	selected: Set<number>,
	signal: AbortSignal,
	deadline: number,
	traces: Traces,
	report: Report,
	first?: Binding,
) {
	const edit = tg.editTelegramView;
	if (typeof edit !== "function" || typeof tg.sendTelegramView !== "function") return "choice";
	const live = () => !signal.aborted && Date.now() < deadline;
	if (!live()) return;
	// Bind the keyboard to the actual instance message; never send a second copy after publication.
	const preparing = `正在准备问卷，请稍候…\n${footer(cardTag(deadline))}`;
	const sent = await tg.sendTelegramView({ text: preparing }, { scope });
	if (!sent.ok) {
		// In 0.66 even runtime-unavailable can be returned after a successful send.
		const notIssued = sent.reason === "target-unavailable" || sent.reason === "invalid-view";
		return notIssued && sent.partial === undefined ? "choice" : undefined;
	}
	let handle = sent.value;
	const { chatId, threadId } = handle.target;
	const [messageId] = handle.messageIds;
	if (
		!live() ||
		(first && !sameBinding(first, handle)) ||
		typeof handle.generation !== "string" ||
		!handle.generation.trim() ||
		!positiveId(chatId) ||
		(threadId !== undefined && !positiveId(threadId)) ||
		handle.messageIds.length !== 1 ||
		!positiveId(messageId)
	)
		return;

	const key = messageKey(chatId, messageId);
	const tag = cardTag(deadline, handle);
	remember(key, tag);
	// Keep only local routing evidence while this questionnaire is open, including during edits.
	const trace: Trace = { tag, report, retired: false, rejections: 0 };
	traces.set(key, trace);
	signal.addEventListener(
		"abort",
		() => {
			if (traces.get(key) === trace) traces.delete(key);
		},
		{ once: true },
	);
	let text: string | undefined;
	let lastReply = 0;
	let lastUpdate = -1;
	const count = () => selected.size + Number(!!text);
	const buttons = new Map<string, TelegramChoiceOption>();
	const seen = new Set<string>();
	const viewText = (status: string) => `${prompt}\n\n${status}\n${footer(tag)}`;
	const close = () => void edit(handle, { text: viewText("手机作答已关闭") }).catch(() => {});
	function render(): View {
		// 20 ASCII bytes + 44 base64url: route(9), nonce(9), deadline ms(6), fingerprint(8), row(1).
		const bytes = Buffer.alloc(33);
		route.copy(bytes);
		randomBytes(9).copy(bytes, 9);
		bytes.writeUIntBE(deadline, 18, 6);
		fingerprint(threadId, messageId).copy(bytes, 24);
		buttons.clear();
		const rows = choicesFor(q, selected, count());
		rows.push({ id: "cancel", label: "取消整份问卷" });
		const hint = text ? "已添加自定义答案，再次回复可修改" : "直接回复本消息可添加自定义答案";
		return {
			text: viewText(q.multiSelect ? `已选 ${count()} 项 · ${hint}` : "直接回复本消息即提交自定义答案"),
			replyMarkup: {
				inline_keyboard: rows.map((button, index) => {
					bytes[32] = index;
					const data = prefix + bytes.toString("base64url");
					buttons.set(data, button);
					return [{ text: button.label, callback_data: data, style: button.style }];
				}),
			},
		};
	}

	type Decision = { handle: ViewHandle; action: string; execution: Execution; text?: string };
	return new Promise<Decision | undefined>((resolve) => {
		const finish = (decision?: Decision) => {
			trace.retired = true;
			signal.removeEventListener("abort", abort);
			resolve(decision);
		};
		const abort = () => {
			if (cards.delete(key)) close();
			resolve(undefined);
		};
		signal.addEventListener("abort", abort, { once: true });
		const publish = async (
			source: "open" | "reply" | "button",
			execution?: Execution,
			terminal?: TelegramChoiceOption,
		) => {
			const stage = source === "reply" ? "reply → accepted" : source;
			const before = trace.rejections;
			const fail = (reason: string) => {
				report(`${stage} → ${reason}`);
				finish();
			};
			let failure = "execution-before-edit";
			try {
				if (!live()) return fail("expired");
				execution?.assertCurrent();
				failure = "edit failed: exception";
				const editing = edit(handle, terminal ? { text: viewText(terminal.label) } : render());
				if (source === "reply") report(`${stage} → editing`);
				const result = await editing;
				if (!result.ok) return fail(`edit failed: ${editReason(result.reason)}`);
				if (
					!sameBinding(handle, result.value) ||
					result.value.messageIds.length !== 1 ||
					result.value.messageIds[0] !== messageId
				)
					return fail("edit failed: binding-changed");
				handle = result.value;
				if (!live()) {
					if (!terminal) close();
					return fail("expired-after-edit");
				}
				failure = "edit ok → invalid-execution";
				execution?.assertCurrent();
				if (terminal && execution) finish({ handle, action: terminal.id, execution, text });
				else cards.set(key, { handle, tag, respond, trace });
				// Do not hide a reply rejected while this edit was in flight.
				if (before === trace.rejections) report(execution ? `${stage} → edit ok` : "ready");
			} catch {
				fail(failure);
			}
		};
		const respond = async (input: CardInput, execution: Execution) => {
			if (!live()) {
				if ("text" in input) rejected(trace, "expired");
				return;
			}
			if (execution.updateId <= lastUpdate) {
				if ("text" in input) rejected(trace, "stale-update");
				return;
			}
			let terminal: TelegramChoiceOption | undefined;
			if ("query" in input) {
				const { query } = input;
				if (!matchesPrivateMessage(query, handle)) return;
				if (typeof query.id !== "string" || !query.id.trim() || seen.has(query.id)) return;
				const button = typeof query.data === "string" && buttons.get(query.data);
				if (!button) return;
				seen.add(query.id);
				const index = q.options.findIndex((_, i) => button.id === `option:${i}`);
				if (index === -1) terminal = button;
				else if (!selected.delete(index)) selected.add(index);
			} else {
				if (input.messageId <= lastReply) return rejected(trace, "stale-message");
				lastReply = input.messageId;
				text = input.text;
			}
			// Replies and buttons spend the same keyboard before awaiting transport.
			lastUpdate = execution.updateId;
			cards.delete(key);
			if (!terminal && !q.multiSelect) terminal = { id: "done", label: "本题已作答" };
			if (terminal?.id === "done" && q.multiSelect)
				terminal = { id: "done", label: `本题已选 ${count()} 项` };
			await publish("text" in input ? "reply" : "button", execution, terminal);
		};
		void publish("open");
	});
}

async function collect(
	tg: Delivery,
	questions: AskUserPromptQuestion[],
	signal: AbortSignal,
	deadline: number,
	traces: Traces,
	report: Report,
	cards?: Cards,
) {
	const prompts = questions.map((q, i) => formatQuestion(q, i, questions.length));
	// The event carries only hasPreview. Reserve 96 of Telegram's 4096 characters for status and footer.
	if (questions.some((q) => q.options.some((o) => o.hasPreview)) || prompts.some((s) => s.length > 4000)) {
		await tg.sendTelegramView({ text: "Pi 有一份含预览或较长的问卷，请在电脑上查看并回答。" }, { scope });
		return;
	}

	const answers: AskUserAnswerEntry[] = [];
	let first: Binding | undefined;
	let execution: Execution | undefined;
	for (const [questionIndex, q] of questions.entries()) {
		if (signal.aborted || Date.now() >= deadline) return;
		const selected = new Set<number>();
		const prompt = prompts[questionIndex];
		const status: Report = (stage) => report(`Q${questionIndex + 1} ${stage}`);
		const inline = cards
			? await askOnCard(tg, cards, q, prompt, selected, signal, deadline, traces, status, first)
			: "choice";
		if (!inline || signal.aborted) return;
		execution = inline === "choice" ? undefined : inline.execution;
		if (inline !== "choice") {
			inline.execution.assertCurrent();
			first ??= inline.handle;
			if (inline.action === "cancel") return { answer: { cancel: true }, execution };
			if (inline.action !== "done" || (!selected.size && !inline.text)) return;
		}
		// Choice accepts one click per handle. Reopen for each fallback multi-select toggle.
		while (inline === "choice" && !signal.aborted) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) return;
			const opened = await tg.openTelegramChoice({
				owner: "telegram-ask-user",
				scope,
				question: prompt,
				choices: choicesFor(q, selected),
				cancelLabel: "取消整份问卷",
				timeoutMs: remaining,
				signal,
			});
			if (!opened.ok || signal.aborted) return;
			const { handle } = opened;
			first ??= handle;
			if (!sameBinding(first, handle)) return;

			const decision = await handle.result;
			if (signal.aborted) return;
			if (decision.status === "cancelled") return { answer: { cancel: true }, execution };
			if (decision.status !== "selected" || decision.choiceId === "local") return;
			if (q.multiSelect && decision.choiceId === "done" && selected.size) break;
			const index = q.options.findIndex((_, i) => decision.choiceId === `option:${i}`);
			if (index === -1) return;
			if (!selected.delete(index)) selected.add(index);
			if (!q.multiSelect) break;
		}
		if (signal.aborted) return;
		const entry: AskUserAnswerEntry = { questionIndex };
		if (selected.size) entry.optionIndexes = [...selected].sort((a, b) => a - b);
		if (inline !== "choice" && inline.text) entry.text = inline.text;
		answers.push(entry);
	}
	return { answer: { answers }, execution };
}

function routeUpdate(cards: Cards, traces: Traces, update: Record<string, unknown>) {
	const query = update.callback_query;
	if (!record(query)) {
		const message = update.message ?? update.edited_message;
		return record(message) ? routeReply(cards, traces, message, update.edited_message !== undefined) : "pass";
	}
	const { data, message } = query;
	if (typeof data !== "string" || !data.startsWith(prefix)) return "pass";
	if (!record(message)) return "consume";
	const verdict = controlRoute(data, message.message_id, message.message_thread_id);
	if (verdict !== "own") return verdict;
	const card = record(message.chat) && cards.get(messageKey(message.chat.id, message.message_id));
	return card ? { card, input: { query } } : "consume";
}

export function registerBridge(pi: ExtensionAPI, tg: Delivery, updates?: Updates) {
	const pending = new Map<string, AbortController>();
	const cards: Cards = new Map();
	const traces: Traces = new Map();
	let offUpdates: (() => void) | undefined;
	try {
		offUpdates = updates?.registerTelegramUpdateHandler(
			async (update, execution) => {
				let reply: Trace | undefined;
				try {
					if (!record(update)) return "pass";
					const routed = routeUpdate(cards, traces, update);
					if (typeof routed === "string") return routed;
					if ("text" in routed.input) reply = routed.card.trace;
					if (
						execution &&
						Number.isSafeInteger(execution.updateId) &&
						execution.updateId >= 0 &&
						execution.updateId === update.update_id &&
						!execution.signal.aborted &&
						execution.isCurrent()
					) {
						execution.assertCurrent();
						await routed.card.respond(routed.input, execution);
					} else rejected(reply, "invalid-execution");
				} catch {
					rejected(reply, "execution-exception");
					// A throwing update handler would fall through as a new prompt.
				}
				return "consume";
			},
			{ groupChatIds: [] },
		);
	} catch {
		// A registry without scoped subscriptions cannot safely enable inline controls.
	}
	let interactive = false;
	let widget: ((stage?: string) => void) | undefined;
	pi.on("session_start", (_event, ctx) => {
		interactive = ctx.mode === "tui";
		if (!interactive) return;
		widget = (stage) => {
			try {
				ctx.ui?.setWidget("telegram-ask-user", stage ? [`[AskUser] ${stage}`] : undefined);
			} catch {
				// Local diagnostics must never affect routing or answer delivery.
			}
		};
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
		const deadline = Date.now() + timeoutMs;
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		timer.unref();
		const report: Report = (stage) => {
			if (!controller.signal.aborted) widget?.(stage);
		};
		let failure = "collect failed";
		try {
			const result = await collect(
				tg,
				questions,
				controller.signal,
				deadline,
				traces,
				report,
				offUpdates ? cards : undefined,
			);
			if (result && !controller.signal.aborted && Date.now() < deadline) {
				failure = "answer → invalid-execution";
				result.execution?.assertCurrent();
				failure = "answer → emit failed";
				// RPIV validates the complete questionnaire and arbitrates the first answer, including TUI input.
				pi.events.emit("rpiv:ask-user:answer", { toolCallId, ...result.answer });
				if (result.execution) widget?.("answer → emitted");
			}
		} catch {
			if (offUpdates) report(failure);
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
		widget?.();
		widget = undefined;
		offPrompt();
		offClosed();
		for (const controller of pending.values()) controller.abort();
		pending.clear();
		offUpdates?.();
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
	let updates: Updates | undefined;
	try {
		updates = await import(packages.resolve("@llblab/pi-telegram/updates"));
	} catch {
		// Keep the original Choice path without a raw update registry.
	}
	registerBridge(pi, delivery, updates);
}
