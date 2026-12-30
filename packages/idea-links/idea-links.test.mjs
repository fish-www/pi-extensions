import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	accessSync,
	constants,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import ideaLinks from "./index.ts";

function session(extension) {
	const handlers = {};
	extension({
		on: (name, handler) => {
			handlers[name] = handler;
		},
	});
	return handlers;
}

test("reload removes only the PATH entry installed by this session", () => {
	const inherited = process.env.PATH;
	const bin = join(import.meta.dirname, "bin");
	const original = inherited.split(":").filter((entry) => entry !== bin).join(":");
	try {
		process.env.PATH = original;
		const handlers = session(ideaLinks);
		handlers.session_start();
		handlers.session_start();
		assert.equal(process.env.PATH, `${bin}:${original}`);
		const other = session(ideaLinks);
		other.session_start();
		other.session_shutdown();
		process.env.PATH = `/before:${process.env.PATH}:/after`;
		handlers.session_shutdown();
		handlers.session_shutdown();
		assert.equal(process.env.PATH, `/before:${original}:/after`);
	} finally {
		process.env.PATH = inherited;
	}
});

test("Pi routes local links by open IDEA project and line number", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "idea-links-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const bin = join(root, "bin");
	const scripts = join(root, ".local/share/JetBrains/Toolbox/scripts");
	mkdirSync(bin);
	mkdirSync(scripts, { recursive: true });
	const output = join(root, "output");
	const fallback = join(root, "system");
	const idea = join(scripts, "idea");
	const mock = `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(process.env.OUTPUT, JSON.stringify(process.argv.slice(1)));`;
	const code = join(bin, "code");
	for (const exe of [fallback, idea, code]) writeFileSync(exe, mock, { mode: 0o755 });
	const source = join(import.meta.dirname, "bin/xdg-open");
	accessSync(source, constants.X_OK);
	const wrapper = readFileSync(source, "utf8");
	assert.ok(wrapper.includes('"/usr/bin/xdg-open"'));
	const mockWrapper = wrapper
		.replace('"/usr/bin/xdg-open"', JSON.stringify(fallback))
		.replace('`/proc/', '`' + root + '/proc/');
	writeFileSync(join(bin, "xdg-open"), mockWrapper, { mode: 0o755 });
	copyFileSync(new URL("./index.ts", import.meta.url), join(root, "index.ts"));
	const handlers = session((await import(pathToFileURL(join(root, "index.ts")))).default);
	handlers.session_start();
	t.after(() => handlers.session_shutdown());
	assert.equal(process.env.PATH.split(":")[0], bin);
	async function open(target) {
		rmSync(output, { force: true });
		const child = spawn("xdg-open", [target], {
			cwd: "/",
			detached: true,
			stdio: "ignore",
			env: { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, ".config"), OUTPUT: output },
		});
		return (await once(child, "exit"))[0];
	}
	const project = join(root, "a & b");
	mkdirSync(project);
	const file = join(project, "中文 $HOME #%.ts");
	writeFileSync(file, "");
	const url = pathToFileURL(file).href;
	async function check(target, expected) {
		assert.equal(await open(target), 0, target);
		assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), expected, target);
	}
	await check(url, [fallback, url]);
	await check(`${url}#L23`, [code, "--goto", `${file}:23`]);
	const config = join(root, ".config/JetBrains/IntelliJIdea2026.3");
	mkdirSync(join(config, "options"), { recursive: true });
	writeFileSync(join(config, ".lock"), "123\n");
	const xml = join(config, "options/recentProjects.xml");
	const entry = '<entry key="$USER_HOME$/a &amp; b"><value>\n<RecentProjectMetaInfo frameTitle="a" opened="true"/></value></entry>';
	writeFileSync(xml, entry);
	await check(`${url}#L23`, [code, "--goto", `${file}:23`]);
	mkdirSync(join(root, "proc/123"), { recursive: true });
	symlinkSync("/opt/idea/bin/idea", join(root, "proc/123/exe"));
	writeFileSync(xml, entry.replace('opened="true"', 'opened="false"') + entry.replace("amp; b", "amp; b-other"));
	await check(url, [fallback, url]);
	await check(`${url}#L23`, [code, "--goto", `${file}:23`]);
	writeFileSync(xml, entry);
	await check(url, [idea, file]);
	await check(`${url}#L23`, [idea, "--line", "23", file]);
	mkdirSync(`${project}-other`);
	const other = join(`${project}-other`, "test.ts");
	writeFileSync(other, "");
	await check(`${pathToFileURL(other)}#L1`, [code, "--goto", `${other}:1`]);
	for (const target of [
		file,
		`${url}#L0`,
		`${url}#L-1`,
		`${url}?query#L1`,
		`${url}missing#L2`,
		`file://${root}#L1`,
		"file://host/a#L2",
		"file:///bad%ZZ#L3",
		"https://example.org/#L2",
	]) {
		await check(target, [fallback, target]);
	}
	rmSync(idea);
	assert.equal(await open(`${url}#L1`), 1);
});
