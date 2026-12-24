import assert from "node:assert/strict";
import test from "node:test";
import answerJump, {
	anchorListItems,
	anchorPreview,
	collectAnchors,
	findReplyRow,
	findUserRow,
	isAssistantReply,
	jumpTarget,
	navigationReference,
	pickAnchor,
} from "./index.ts";

function leaf(lines) {
	return { render: () => lines };
}

class Spacer {
	render() {
		return [""];
	}
}

function assistantReply(content, contentChildren, height = 10) {
	return {
		updateContent() {},
		lastMessage: { role: "assistant", content },
		contentContainer: { children: contentChildren },
		render: () => Array(height).fill("row"),
		children: [],
	};
}

function userMessage(text, height = 3) {
	return {
		text,
		rebuild() {},
		setOutputPad() {},
		render: () => Array(height).fill(text),
		children: [],
	};
}

test("reply row skips leading spacer and thinking block", () => {
	const component = assistantReply(
		[
			{ type: "thinking", thinking: "hmm" },
			{ type: "text", text: "answer" },
		],
		[new Spacer(), leaf(["think", "more"]), new Spacer(), leaf(["answer"])],
	);
	assert.equal(findReplyRow(component, 80), 4);
});

test("tool-only assistant turns are not reply anchors", () => {
	const component = assistantReply(
		[
			{ type: "thinking", thinking: "hmm" },
			{ type: "toolCall", text: "" },
		],
		[new Spacer(), leaf(["think"])],
	);
	assert.equal(isAssistantReply(component), false);
});

test("user row skips leading blank lines", () => {
	const component = { render: () => ["", "  ", "prompt", "more"] };
	assert.equal(findUserRow(component, 80), 2);
});

test("anchors include prompts and assistant replies with accumulated offsets", () => {
	const first = assistantReply(
		[
			{ type: "thinking", thinking: "hmm" },
			{ type: "text", text: "first" },
		],
		[new Spacer(), leaf(["think", "more"]), new Spacer(), leaf(["first"])],
		10,
	);
	const second = assistantReply([{ type: "text", text: "second" }], [new Spacer(), leaf(["second"])], 8);
	const root = {
		render: () => Array(24).fill("root"),
		children: [userMessage("question", 3), first, leaf(["tool", "result"]), second],
	};
	const anchors = collectAnchors(root, 80);
	assert.deepEqual(
		anchors.map((anchor) => [anchor.kind, anchor.start, anchor.within, anchor.height]),
		[
			["user", 0, 0, 3],
			["assistant", 7, 4, 10],
			["assistant", 16, 1, 8],
		],
	);
});

test("jump keeps one third of the viewport as context above the anchor", () => {
	assert.equal(jumpTarget(25, 30), 15);
	assert.equal(jumpTarget(5, 30), 0);
	assert.equal(jumpTarget(12, 0), 12);
});

test("navigation follows the jump cursor until the user scrolls away", () => {
	const anchors = [10, 20, 30].map((start) => ({
		component: leaf([]),
		kind: "assistant",
		start,
		within: 0,
		height: 1,
	}));
	assert.equal(pickAnchor(anchors, 25, -1)?.start, 20);
	assert.equal(pickAnchor(anchors, 25, 1)?.start, 30);
	assert.equal(pickAnchor(anchors, 30, 1)?.start, 10);
	assert.equal(pickAnchor(anchors, 10, -1)?.start, 30);

	const cursor = { start: 20, expectedTop: 10 };
	const reference = navigationReference(10, cursor, 30);
	assert.equal(reference, 20);
	assert.equal(pickAnchor(anchors, reference, 1)?.start, 30);
	assert.equal(pickAnchor(anchors, reference, -1)?.start, 10);
	assert.equal(navigationReference(0, cursor, 30), 0);
});

test("anchor previews show user prompts and assistant text", () => {
	const user = { ...userMessage("  hello\nworld  "), kind: "user" };
	assert.equal(
		anchorPreview({ ...user, component: user, start: 0, within: 0, height: 1 }),
		"User: hello world",
	);
	const assistant = assistantReply([{ type: "text", text: "final answer" }], [leaf(["final answer"])]);
	assert.equal(
		anchorPreview({
			component: assistant,
			kind: "assistant",
			start: 0,
			within: 0,
			height: 1,
		}),
		"Answer: final answer",
	);
});

test("anchor list items stay in chronological order with the latest last", () => {
	const user = userMessage("question");
	const assistant = assistantReply([{ type: "text", text: "answer" }], [leaf(["answer"])]);
	const items = anchorListItems([
		{ component: user, kind: "user", start: 0, within: 0, height: 1 },
		{ component: assistant, kind: "assistant", start: 5, within: 0, height: 1 },
	]);
	assert.deepEqual(
		items.map((item) => item.value),
		["0", "1"],
	);
	assert.equal(items[0].label, "1. User: question");
	assert.equal(items[1].label, "2. Answer: answer");
});

test("extension registers previous/next shortcuts and the list command", () => {
	const shortcuts = new Map();
	const commands = new Map();
	answerJump({
		on() {},
		registerShortcut(key, options) {
			shortcuts.set(key, options);
		},
		registerCommand(name, options) {
			commands.set(name, options);
		},
	});
	assert.equal(shortcuts.has("ctrl+shift+k"), true);
	assert.equal(shortcuts.has("ctrl+shift+j"), true);
	assert.equal(commands.has("answer-jump"), true);
});
