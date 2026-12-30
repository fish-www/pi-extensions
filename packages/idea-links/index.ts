import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const bin = fileURLToPath(new URL("./bin", import.meta.url));

export default function ideaLinks(pi: ExtensionAPI) {
	if (process.platform !== "linux") return;

	let installed = false;
	pi.on("session_start", () => {
		const path = process.env.PATH;
		if (path === undefined || path.split(":").includes(bin)) return;
		process.env.PATH = `${bin}:${path}`;
		installed = true;
	});
	pi.on("session_shutdown", () => {
		if (!installed) return;
		installed = false;
		const entries = process.env.PATH?.split(":");
		if (!entries) return;
		const index = entries.indexOf(bin);
		if (index < 0) return;
		entries.splice(index, 1);
		process.env.PATH = entries.join(":");
	});
}
