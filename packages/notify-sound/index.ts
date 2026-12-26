import { isAbsolute } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

function enabled(ctx: ExtensionContext) {
	return ctx.mode === "tui" && process.env.PI_SUBAGENT_CHILD !== "1";
}

export default function register(pi: ExtensionAPI) {
	async function play() {
		const file = process.env.PI_NOTIFY_SOUND ?? "/usr/share/sounds/freedesktop/stereo/complete.oga";
		if (file === "off" || !isAbsolute(file)) return;
		try {
			await pi.exec("pw-play", [file]);
		} catch {
			// A missing player or unusable sound must not interrupt the session.
		}
	}

	pi.on("agent_settled", (event, ctx) => {
		if (!event.aborted && enabled(ctx)) void play();
	});

	const subscriptions: Array<() => void> = [];
	function unsubscribe() {
		for (const off of subscriptions.splice(0)) off();
	}

	pi.on("session_shutdown", unsubscribe);
	pi.on("session_start", (_event, ctx) => {
		unsubscribe();
		if (!enabled(ctx)) return;
		subscriptions.push(
			pi.events.on("rpiv:ask-user:blocked", (data) => {
				if (!data || typeof data !== "object" || !("active" in data) || data.active !== true) return;
				if ("toolCallId" in data && typeof data.toolCallId === "string" && data.toolCallId) void play();
			}),
			pi.events.on("permissions:ui_prompt", (data) => {
				if (!data || typeof data !== "object") return;
				if ("requestId" in data && typeof data.requestId === "string" && data.requestId) void play();
			}),
		);
	});
}
