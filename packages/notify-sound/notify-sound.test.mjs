import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import register from "./index.ts";

const question = "rpiv:ask-user:blocked";
const approval = "permissions:ui_prompt";
const open = { active: true, toolCallId: "tool" };
const prompt = { requestId: "request" };

function setup(t) {
	for (const key of ["PI_NOTIFY_SOUND", "PI_SUBAGENT_CHILD"]) {
		const value = process.env[key];
		delete process.env[key];
		t.after(() => {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		});
	}
	const calls = [];
	const bus = new EventEmitter();
	const handlers = {};
	const pi = {
		on(name, handler) {
			handlers[name] = handler;
		},
		events: {
			on(name, handler) {
				bus.on(name, handler);
				return () => bus.off(name, handler);
			},
		},
		async exec(...args) {
			calls.push(args);
		},
	};
	register(pi);
	const start = (mode = "tui") => handlers.session_start({}, { mode });
	const settle = (aborted = false, mode = "tui") => handlers.agent_settled({ aborted }, { mode });
	return { pi, bus, calls, start, settle, shutdown: handlers.session_shutdown };
}

test("settling and opening prompts play once; aborts, closes and malformed events stay silent", (t) => {
	const { start, settle, bus, calls, shutdown } = setup(t);
	start();
	start();
	settle(true);
	bus.emit(question, { ...open, active: false });
	bus.emit(question, { ...open, active: 1 });
	bus.emit(question, { active: true });
	bus.emit(approval, null);
	bus.emit(approval, { requestId: 42 });
	assert.equal(calls.length, 0);
	settle();
	assert.deepEqual(calls, [["pw-play", ["/usr/share/sounds/freedesktop/stereo/complete.oga"]]]);
	bus.emit(question, open);
	assert.equal(calls.length, 2);
	bus.emit(approval, prompt);
	assert.equal(calls.length, 3);
	shutdown();
	assert.deepEqual(bus.eventNames(), []);
	start();
	bus.emit(question, open);
	assert.equal(calls.length, 4);
});

test("non-TUI sessions and subagents stay silent", (t) => {
	const { start, settle, bus, calls } = setup(t);
	start();
	for (const mode of ["rpc", "print", "tui"]) {
		if (mode === "tui") process.env.PI_SUBAGENT_CHILD = "1";
		start(mode);
		settle(false, mode);
		bus.emit(question, open);
		bus.emit(approval, prompt);
	}
	assert.deepEqual(calls, []);
});

test("only absolute paths are passed as a single argument", (t) => {
	const { settle, calls } = setup(t);
	for (const value of ["off", "relative.oga", "echo hello", "/tmp/a b; test.oga"]) {
		process.env.PI_NOTIFY_SOUND = value;
		settle();
	}
	assert.deepEqual(calls, [["pw-play", ["/tmp/a b; test.oga"]]]);
});

test("playback failure does not block or reject the handler", async (t) => {
	const { pi, settle } = setup(t);
	pi.exec = async () => {
		throw new Error("ENOENT");
	};
	assert.equal(settle(), undefined);
	await new Promise((resolve) => setImmediate(resolve));
});
