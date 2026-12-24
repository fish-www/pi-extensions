import { stripVTControlCharacters } from "node:util";
import {
	DynamicBorder,
	type ExtensionAPI,
	type ExtensionContext,
	getSelectListTheme,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { Container, type SelectItem, SelectList, Spacer, Text } from "@earendil-works/pi-tui";

export interface TranscriptNode {
	render(width: number): string[];
	children?: readonly TranscriptNode[];
}

export interface AssistantContentBlock {
	type?: string;
	text?: string;
	thinking?: string;
}

export interface AssistantComponent extends TranscriptNode {
	updateContent?: unknown;
	lastMessage?: { role?: string; content?: AssistantContentBlock[] };
	contentContainer?: TranscriptNode;
}

export interface UserComponent extends TranscriptNode {
	text?: string;
	rebuild?: unknown;
	setOutputPad?: unknown;
}

export type AnchorKind = "user" | "assistant";

export interface MessageAnchor {
	component: TranscriptNode;
	kind: AnchorKind;
	start: number;
	within: number;
	height: number;
}

export interface ResolvedAnchor {
	kind: AnchorKind;
	within: number;
}

interface ScrollViewLike {
	primary?: boolean;
	scrollTop?: number;
	viewportHeight?: number;
	contentHeight?: number;
	scrollTo?: (row: number, options?: { disableFollow?: boolean }) => void;
	scrollBy?: (lines: number) => number;
	getContentWidth?: (width: number) => number;
	children?: readonly unknown[];
}

interface TuiLike {
	currentLayout?: unknown;
	layoutRoot?: unknown;
	terminal?: { columns?: number };
	requestRender?: (force?: boolean) => void;
	getPrimaryScrollView?: () => unknown;
	children?: readonly unknown[];
}

export interface JumpCursor {
	start: number;
	expectedTop: number;
}

const WIDGET_KEY = "answer-jump:tui-probe";
const PREVIOUS_SHORTCUT = "ctrl+shift+k";
const NEXT_SHORTCUT = "ctrl+shift+j";
const CURSOR_TOLERANCE = 2;

function stripped(line: string): string {
	return stripVTControlCharacters(line).trim();
}

export function isSpacer(node: TranscriptNode): boolean {
	if ((node as { constructor?: { name?: string } }).constructor?.name === "Spacer") return true;
	const lines = node.render(1);
	return lines.length === 1 && stripped(lines[0] ?? "") === "";
}

export function isAssistantReply(node: TranscriptNode): node is AssistantComponent {
	const candidate = node as AssistantComponent;
	if (typeof candidate.updateContent !== "function") return false;
	if (candidate.lastMessage?.role !== "assistant") return false;
	return (candidate.lastMessage.content ?? []).some(
		(block) => block.type === "text" && (block.text ?? "").trim() !== "",
	);
}

export function isUserMessage(node: TranscriptNode): node is UserComponent {
	const candidate = node as UserComponent;
	return (
		typeof candidate.rebuild === "function" &&
		typeof candidate.setOutputPad === "function" &&
		typeof candidate.text === "string"
	);
}

export function findReplyRow(component: AssistantComponent, width: number): number | undefined {
	const content = component.lastMessage?.content ?? [];
	const children = component.contentContainer?.children ?? [];
	if (children.length === 0) return undefined;
	const heightOf = (node: TranscriptNode): number => node.render(Math.max(1, width)).length;
	let childIndex = 0;
	let row = 0;
	const consumeSpacer = (): void => {
		const next = children[childIndex];
		if (next === undefined || !isSpacer(next)) return;
		row += heightOf(next);
		childIndex += 1;
	};
	consumeSpacer();
	for (let index = 0; index < content.length; index += 1) {
		const block = content[index];
		if (block.type === "text") {
			if ((block.text ?? "").trim() === "") continue;
			return childIndex < children.length ? row : undefined;
		}
		if (block.type !== "thinking") continue;
		let runHasText = false;
		while (index < content.length && content[index].type === "thinking") {
			if ((content[index].thinking ?? "").trim() !== "") runHasText = true;
			index += 1;
		}
		index -= 1;
		if (!runHasText) continue;
		if (childIndex >= children.length) return undefined;
		row += heightOf(children[childIndex]);
		childIndex += 1;
		consumeSpacer();
	}
	return undefined;
}

export function findUserRow(component: TranscriptNode, width: number): number {
	const lines = component.render(Math.max(1, width));
	const index = lines.findIndex((line) => stripped(line) !== "");
	return index === -1 ? 0 : index;
}

export function resolveAnchor(node: TranscriptNode, width: number): ResolvedAnchor | undefined {
	if (isAssistantReply(node)) {
		return { kind: "assistant", within: findReplyRow(node, width) ?? 0 };
	}
	if (isUserMessage(node)) {
		return { kind: "user", within: findUserRow(node, width) };
	}
	return undefined;
}

export function collectAnchors(root: TranscriptNode, width: number): MessageAnchor[] {
	const anchors: MessageAnchor[] = [];
	const heights = new Map<TranscriptNode, number>();
	const heightOf = (node: TranscriptNode): number => {
		const cached = heights.get(node);
		if (cached !== undefined) return cached;
		const height = node.render(Math.max(1, width)).length;
		heights.set(node, height);
		return height;
	};
	const visit = (node: TranscriptNode, offset: number): void => {
		const resolved = resolveAnchor(node, width);
		if (resolved !== undefined) {
			const height = heightOf(node);
			const within = Math.min(Math.max(0, resolved.within), Math.max(0, height - 1));
			anchors.push({
				component: node,
				kind: resolved.kind,
				start: offset + within,
				within,
				height,
			});
		}
		let cursor = offset;
		for (const child of node.children ?? []) {
			visit(child, cursor);
			cursor += heightOf(child);
		}
	};
	visit(root, 0);
	return anchors;
}

export function jumpTarget(anchorStart: number, viewportHeight: number): number {
	const contextRows = Math.floor(Math.max(0, viewportHeight) / 3);
	return Math.max(0, anchorStart - contextRows);
}

export function navigationReference(
	viewportTop: number,
	cursor: JumpCursor | undefined,
	viewportHeight: number,
): number {
	if (!cursor) return viewportTop;
	const contextRows = Math.floor(Math.max(0, viewportHeight) / 3);
	if (Math.abs(cursor.expectedTop - viewportTop) <= CURSOR_TOLERANCE) return cursor.start;
	if (cursor.start >= viewportTop && cursor.start <= viewportTop + contextRows + CURSOR_TOLERANCE) {
		return cursor.start;
	}
	return viewportTop;
}

export function pickAnchor(
	anchors: readonly MessageAnchor[],
	reference: number,
	direction: -1 | 1,
): MessageAnchor | undefined {
	if (anchors.length === 0) return undefined;
	if (direction > 0) return anchors.find((anchor) => anchor.start > reference) ?? anchors[0];
	let previous: MessageAnchor | undefined;
	for (const anchor of anchors) {
		if (anchor.start >= reference) break;
		previous = anchor;
	}
	return previous ?? anchors.at(-1);
}

export function anchorPreview(anchor: MessageAnchor): string {
	let text = "";
	if (anchor.kind === "user") {
		text = (anchor.component as UserComponent).text ?? "";
	} else {
		const blocks = (anchor.component as AssistantComponent).lastMessage?.content ?? [];
		text = blocks.find((block) => block.type === "text" && (block.text ?? "").trim() !== "")?.text ?? "";
	}
	const preview = text.replace(/\s+/g, " ").trim();
	const label = anchor.kind === "user" ? "User" : "Answer";
	return preview === "" ? label : `${label}: ${preview.slice(0, 64)}${preview.length > 64 ? "…" : ""}`;
}

export function anchorListItems(anchors: readonly MessageAnchor[]): SelectItem[] {
	return anchors.map((anchor, index) => ({
		value: String(index),
		label: `${index + 1}. ${anchorPreview(anchor)}`,
	}));
}

class AnchorListComponent extends Container {
	private readonly list: SelectList;

	constructor(title: string, items: SelectItem[], theme: Theme, done: (index: number | undefined) => void) {
		super();
		this.list = new SelectList(items, 10, getSelectListTheme());
		this.list.setSelectedIndex(Math.max(0, items.length - 1));
		this.list.onSelect = (item) => done(Number(item.value));
		this.list.onCancel = () => done(undefined);
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("accent", theme.bold(title)), 1, 0));
		this.addChild(new Spacer(1));
		this.addChild(this.list);
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("muted", "↑↓ navigate · Enter select · Esc cancel"), 1, 0));
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder());
	}

	handleInput(data: string): void {
		this.list.handleInput(data);
	}

	invalidate(): void {
		this.list.invalidate();
		super.invalidate();
	}
}

function asScrollView(value: unknown): ScrollViewLike | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const candidate = value as ScrollViewLike;
	if (typeof candidate.scrollTo !== "function" && typeof candidate.scrollBy !== "function") return undefined;
	return candidate;
}

function findScrollView(node: unknown, seen = new Set<unknown>()): ScrollViewLike | undefined {
	if (node === null || typeof node !== "object" || seen.has(node)) return undefined;
	seen.add(node);
	const candidate = node as ScrollViewLike & { children?: readonly unknown[] };
	if (candidate.primary === true && typeof candidate.scrollTo === "function") return candidate;
	for (const child of candidate.children ?? []) {
		const found = findScrollView(child, seen);
		if (found) return found;
	}
	return undefined;
}

function locateScrollView(tui: TuiLike): ScrollViewLike | undefined {
	const viaGetter = asScrollView(tui.getPrimaryScrollView?.());
	if (viaGetter) return viaGetter;
	const layout = tui.currentLayout as { primaryScrollView?: unknown } | undefined;
	const fromLayout = asScrollView(layout?.primaryScrollView);
	if (fromLayout) return fromLayout;
	return findScrollView(tui.currentLayout) ?? findScrollView(tui.layoutRoot) ?? findScrollView(tui);
}

function transcriptDocument(scrollView: ScrollViewLike): TranscriptNode | undefined {
	const first = scrollView.children?.[0];
	if (!first || typeof (first as TranscriptNode).render !== "function") return undefined;
	return first as TranscriptNode;
}

type TranscriptState = {
	scrollView: ScrollViewLike;
	tui: TuiLike;
	anchors: MessageAnchor[];
	viewportTop: number;
	viewportHeight: number;
	expectedTop?: number;
};

function readTranscript(): { ok: true; data: TranscriptState } | { ok: false; reason: string } {
	const tui = tuiRef;
	if (!tui) return { ok: false, reason: "transcript not mounted yet" };
	const scrollView = locateScrollView(tui);
	if (!scrollView) return { ok: false, reason: "needs Pi fullscreen mode (tuiMode: fullscreen)" };
	const document = transcriptDocument(scrollView);
	if (!document) return { ok: false, reason: "transcript not found" };
	const columns = tui.terminal?.columns ?? 80;
	const width = scrollView.getContentWidth?.(columns) ?? columns;
	try {
		const anchors = collectAnchors(document, width);
		return {
			ok: true,
			data: {
				scrollView,
				tui,
				anchors,
				viewportTop: typeof scrollView.scrollTop === "number" ? scrollView.scrollTop : 0,
				viewportHeight: scrollView.viewportHeight ?? 0,
			},
		};
	} catch (error) {
		return {
			ok: false,
			reason: `cannot read transcript (${error instanceof Error ? error.message : String(error)})`,
		};
	}
}

class TuiProbe implements TranscriptNode {
	render(): string[] {
		return [];
	}

	invalidate(): void {}

	dispose(): void {}
}

let tuiRef: TuiLike | undefined;
let cursor: JumpCursor | undefined;

function mountProbe(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	ctx.ui.setWidget(WIDGET_KEY, (tui) => {
		tuiRef = tui as unknown as TuiLike;
		return new TuiProbe();
	});
}

function jumpToAnchor(data: TranscriptState, anchor: MessageAnchor): void {
	const target = jumpTarget(anchor.start, data.viewportHeight);
	data.scrollView.scrollTo?.(target, { disableFollow: true });
	data.tui.requestRender?.(true);
	const landed = typeof data.scrollView.scrollTop === "number" ? data.scrollView.scrollTop : target;
	cursor = { start: anchor.start, expectedTop: landed };
}

function navigate(ctx: ExtensionContext, direction: -1 | 1): void {
	const state = readTranscript();
	if (!state.ok) {
		ctx.ui.notify(`answer-jump: ${state.reason}`, "warning");
		return;
	}
	const { data } = state;
	if (data.anchors.length === 0) {
		ctx.ui.notify("answer-jump: no anchors in this transcript", "info");
		return;
	}
	const reference = navigationReference(data.viewportTop, cursor, data.viewportHeight);
	const anchor = pickAnchor(data.anchors, reference, direction);
	if (anchor) jumpToAnchor(data, anchor);
}

async function openAnchorList(ctx: ExtensionContext): Promise<void> {
	const state = readTranscript();
	if (!state.ok) {
		ctx.ui.notify(`answer-jump: ${state.reason}`, "warning");
		return;
	}
	const { data } = state;
	if (data.anchors.length === 0) {
		ctx.ui.notify("answer-jump: no anchors in this transcript", "info");
		return;
	}
	if (ctx.mode !== "tui") {
		ctx.ui.notify("answer-jump: anchor list needs TUI; use /answer-jump prev|next", "warning");
		return;
	}
	const items = anchorListItems(data.anchors);
	const index = await ctx.ui.custom<number | undefined>(
		(_tui, theme, _keybindings, done) => new AnchorListComponent("Jump to anchor", items, theme, done),
	);
	if (index === undefined) return;
	const anchor = data.anchors[index];
	if (anchor) jumpToAnchor(data, anchor);
}

export default function answerJump(pi: ExtensionAPI): void {
	pi.on("session_start", (_event, ctx) => {
		cursor = undefined;
		mountProbe(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		tuiRef = undefined;
		cursor = undefined;
		if (ctx.hasUI) ctx.ui.setWidget(WIDGET_KEY, undefined);
	});

	pi.registerShortcut(PREVIOUS_SHORTCUT, {
		description: "Jump to the previous anchor",
		handler: (ctx) => navigate(ctx, -1),
	});

	pi.registerShortcut(NEXT_SHORTCUT, {
		description: "Jump to the next anchor",
		handler: (ctx) => navigate(ctx, 1),
	});

	pi.registerCommand("answer-jump", {
		description: "Open anchor list, or /answer-jump prev|next",
		handler: async (args, ctx) => {
			const command = args.trim().toLowerCase();
			if (!command) {
				await openAnchorList(ctx);
				return;
			}
			if (command === "prev" || command === "p") {
				navigate(ctx, -1);
				return;
			}
			if (command === "next" || command === "n") {
				navigate(ctx, 1);
				return;
			}
			ctx.ui.notify("用法：/answer-jump [prev|next]", "warning");
		},
	});
}
