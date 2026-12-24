import assert from "node:assert/strict";
import test from "node:test";
import {
	fetchQuota,
	formatReport,
	formatStatusline,
	isQwenProvider,
	parseUsageWindows,
	default as qwenUsage,
	resolveConsoleTarget,
	resolveOpenApiCredential,
} from "./index.ts";

const provider = "qwen-token-plan-individual-cn";

test("used fractions become remaining percentages and reset milliseconds", () => {
	const windows = parseUsageWindows({
		data: {
			DataV2: {
				data: {
					data: {
						per5HourPercentage: 0.25,
						per5HourResetTime: 1798012800,
						per1WeekPercentage: 0.5,
						per1MonthPercentage: 0.2,
					},
				},
			},
		},
	});
	assert.deepEqual(
		windows.map((window) => [window.key, window.remainingPercent, window.resetsAt]),
		[
			["per5Hour", 75, 1798012800000],
			["per1Week", 50, undefined],
			["per1Month", 80, undefined],
		],
	);
});

test("console target follows provider region and config overrides", () => {
	assert.deepEqual(resolveConsoleTarget(provider, {}), {
		region: "cn-beijing",
		site: "domestic",
	});
	assert.deepEqual(resolveConsoleTarget("qwen-token-plan-individual", {}), {
		region: "ap-southeast-1",
		site: "international",
	});
	assert.deepEqual(
		resolveConsoleTarget(provider, {
			console_region: "ap-southeast-1",
			console_site: "international",
		}),
		{ region: "ap-southeast-1", site: "international" },
	);
});

test("AK/SK resolution prefers Bailian env, then config, then Alibaba env", () => {
	assert.deepEqual(
		resolveOpenApiCredential(
			{ access_key_id: "config-id", access_key_secret: "config-secret" },
			{
				BAILIAN_ACCESS_KEY_ID: "env-id",
				BAILIAN_ACCESS_KEY_SECRET: "env-secret",
				BAILIAN_SECURITY_TOKEN: "env-token",
			},
		),
		{ accessKeyId: "env-id", accessKeySecret: "env-secret", securityToken: "env-token" },
	);
	assert.deepEqual(
		resolveOpenApiCredential({ access_key_id: "config-id", access_key_secret: "config-secret" }, {}),
		{ accessKeyId: "config-id", accessKeySecret: "config-secret" },
	);
	assert.deepEqual(
		resolveOpenApiCredential(
			{},
			{
				ALIBABA_CLOUD_ACCESS_KEY_ID: "cloud-id",
				ALIBABA_CLOUD_ACCESS_KEY_SECRET: "cloud-secret",
			},
		),
		{ accessKeyId: "cloud-id", accessKeySecret: "cloud-secret" },
	);
	assert.equal(resolveOpenApiCredential({}, {}), undefined);
});

test("statusline and report show the nearest countdown and window bars", () => {
	const report = {
		at: 0,
		windows: [
			{ key: "per5Hour", count: 5, unit: "Hour", remainingPercent: 82, resetsAt: 3_600_000 },
			{ key: "per1Week", count: 1, unit: "Week", remainingPercent: 64 },
		],
		errors: [],
	};
	assert.equal(formatStatusline(report, 0), "qwen plan 82% ↻ 1h · 1w:64%");
	const text = formatReport(report, provider, 0);
	assert.match(text, /Qwen Token Plan · qwen-token-plan-individual-cn/);
	assert.match(text, /5h .*82% remaining · resets in 1h/);
	assert.match(text, /1w .*64% remaining/);
	assert.match(formatReport({ at: 0, windows: [], errors: [] }, provider), /may be unlimited/);
});

test("consumer access token queries the CN console gateway", async () => {
	const calls = [];
	const fetchImpl = async (url, init) => {
		calls.push({ url: String(url), init });
		return Response.json({
			data: {
				success: true,
				data: { per1WeekPercentage: 0.25, per1WeekResetTime: 1798012800000 },
			},
		});
	};
	const report = await fetchQuota({
		providerId: provider,
		config: { access_token: "console-token" },
		credential: undefined,
		fetchImpl,
		now: 123,
	});
	assert.equal(calls.length, 1);
	assert.match(
		calls[0].url,
		/bailian-cs\.console\.aliyun\.com\/cli\/api\.json\?action=BroadScopeAspnGateway&product=sfm_bailian&api=/,
	);
	assert.equal(calls[0].init.headers.authorization, "Bearer console-token");
	assert.match(calls[0].init.body, /region=cn-beijing/);
	assert.equal(report.at, 123);
	assert.equal(report.errors.length, 0);
	assert.equal(report.windows[0].remainingPercent, 75);
});

test("AK/SK mints a CLI token and refreshes an expired console token", async () => {
	const calls = [];
	let consoleCalls = 0;
	const fetchImpl = async (url, init) => {
		calls.push({ url: String(url), init });
		if (String(url).includes("/modelstudio/cli/generateAccessToken")) {
			return Response.json({ cliAccessToken: "minted-token" });
		}
		consoleCalls += 1;
		if (consoleCalls === 1) {
			return Response.json({
				data: { success: false, errorCode: "BailianGateway.Login.NotLogined" },
			});
		}
		return Response.json({
			data: { success: true, data: { per1MonthPercentage: 0.1 } },
		});
	};
	const report = await fetchQuota({
		providerId: provider,
		config: { access_token: "expired-token" },
		credential: { accessKeyId: "ak-id", accessKeySecret: "ak-secret" },
		fetchImpl,
	});
	assert.equal(calls.length, 3);
	assert.match(calls[0].init.headers.authorization, /^Bearer expired-token$/);
	assert.match(calls[1].init.headers.authorization, /^ACS3-HMAC-SHA256 Credential=ak-id,SignedHeaders=/);
	assert.equal(calls[1].init.headers["x-acs-action"], "GenerateCLIAccessToken");
	assert.equal(calls[2].init.headers.authorization, "Bearer minted-token");
	assert.equal(report.errors.length, 0);
	assert.equal(report.windows[0].remainingPercent, 90);
});

test("missing credentials return an error without a network request", async () => {
	let called = false;
	const report = await fetchQuota({
		providerId: provider,
		config: {},
		credential: undefined,
		fetchImpl: async () => {
			called = true;
			throw new Error("unexpected fetch");
		},
	});
	assert.equal(called, false);
	assert.match(report.errors[0], /no console token or AK\/SK/);
});

test("only qwen token plan provider ids are recognized", () => {
	assert.equal(isQwenProvider(provider), true);
	assert.equal(isQwenProvider("qwen-token-plan"), true);
	assert.equal(isQwenProvider("openai"), false);
	assert.equal(isQwenProvider(undefined), false);
});

test("extension registers its command and clears status for other providers", async () => {
	const commands = new Map();
	const handlers = new Map();
	qwenUsage({
		registerCommand(name, options) {
			commands.set(name, options);
		},
		on(event, handler) {
			handlers.set(event, handler);
		},
	});
	assert.equal(commands.has("qwen-usage"), true);
	const statuses = [];
	const ctx = {
		model: { provider: "openai" },
		ui: {
			setStatus(key, text) {
				statuses.push([key, text]);
			},
			notify() {},
		},
	};
	await handlers.get("model_select")({}, ctx);
	assert.deepEqual(statuses.at(-1), ["zz-qwen-usage", undefined]);
});
