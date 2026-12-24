import { createHash, createHmac, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export type Unit = "Hour" | "Day" | "Week" | "Month";

export type QuotaWindow = {
	key: string;
	count: number;
	unit: Unit;
	remainingPercent: number;
	resetsAt?: number;
};

export type QuotaReport = {
	at: number;
	windows: QuotaWindow[];
	errors: string[];
};

export type ConsoleRegion = "cn-beijing" | "ap-southeast-1";
export type ConsoleSite = "domestic" | "international";
export type ConsoleTarget = { region: ConsoleRegion; site: ConsoleSite };
export type OpenApiCredential = {
	accessKeyId: string;
	accessKeySecret: string;
	securityToken?: string;
};

type JsonObject = Record<string, unknown>;
type Env = Record<string, string | undefined>;
type FetchImpl = typeof fetch;

const TOKEN_PLAN_USAGE_API = "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage";
const CLI_TOKEN_PATH = "/modelstudio/cli/generateAccessToken";
const CLI_TOKEN_ACTION = "GenerateCLIAccessToken";
const OPENAPI_VERSION = "2026-02-10";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RESET_MS = 4_102_444_800_000;

const WINDOW_FIELD = /^per(\d+)(Hour|Day|Week|Month)(Percentage|ResetTime)$/;
const UNIT_HOURS = {
	Hour: 1,
	Day: 24,
	Week: 168,
	Month: 720,
} satisfies Record<Unit, number>;

const GATEWAYS: Record<ConsoleRegion, Record<ConsoleSite, { host: string; action: string }>> = {
	"cn-beijing": {
		domestic: { host: "bailian-cs.console.aliyun.com", action: "BroadScopeAspnGateway" },
		international: { host: "bailian-cs.console.alibabacloud.com", action: "BroadScopeAspnGateway" },
	},
	"ap-southeast-1": {
		domestic: { host: "modelstudio-cs.console.aliyun.com", action: "IntlBroadScopeAspnGateway" },
		international: { host: "bailian-singapore-cs.alibabacloud.com", action: "IntlBroadScopeAspnGateway" },
	},
};

const MODEL_STUDIO_HOSTS: Record<ConsoleRegion, string> = {
	"cn-beijing": "modelstudio.cn-beijing.aliyuncs.com",
	"ap-southeast-1": "modelstudio.ap-southeast-1.aliyuncs.com",
};

function asObject(value: unknown): JsonObject | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function agentDir(): string {
	const override = process.env.PI_CODING_AGENT_DIR ?? process.env.PI_CONFIG_DIR;
	if (override) return resolve(override.replace(/^~(?=$|[\\/])/, homedir()));
	return resolve(homedir(), ".pi", "agent");
}

export function readBailianConfig(): JsonObject {
	const dir = process.env.BAILIAN_CONFIG_DIR?.trim() || join(homedir(), ".bailian");
	const path = join(dir, "config.json");
	if (!existsSync(path)) return {};
	try {
		const raw = asObject(JSON.parse(readFileSync(path, "utf8")));
		if (!raw) return {};
		const active = asString(raw.active_config);
		const profile = active ? asObject(raw[active]) : undefined;
		return { ...raw, ...(profile ?? {}) };
	} catch {
		return {};
	}
}

function envCredential(
	idName: string,
	secretName: string,
	tokenName: string,
	env: Env,
): OpenApiCredential | undefined {
	const accessKeyId = env[idName]?.trim();
	const accessKeySecret = env[secretName]?.trim();
	if (!accessKeyId || !accessKeySecret) return undefined;
	const securityToken = env[tokenName]?.trim();
	return securityToken ? { accessKeyId, accessKeySecret, securityToken } : { accessKeyId, accessKeySecret };
}

export function resolveOpenApiCredential(
	config: JsonObject = readBailianConfig(),
	env: Env = process.env,
): OpenApiCredential | undefined {
	const bailian = envCredential(
		"BAILIAN_ACCESS_KEY_ID",
		"BAILIAN_ACCESS_KEY_SECRET",
		"BAILIAN_SECURITY_TOKEN",
		env,
	);
	if (bailian) return bailian;
	const accessKeyId = asString(config.access_key_id)?.trim() ?? "";
	const accessKeySecret = asString(config.access_key_secret)?.trim() ?? "";
	if (accessKeyId && accessKeySecret) {
		const securityToken = asString(config.security_token)?.trim();
		return securityToken ? { accessKeyId, accessKeySecret, securityToken } : { accessKeyId, accessKeySecret };
	}
	return envCredential(
		"ALIBABA_CLOUD_ACCESS_KEY_ID",
		"ALIBABA_CLOUD_ACCESS_KEY_SECRET",
		"ALIBABA_CLOUD_SECURITY_TOKEN",
		env,
	);
}

export function resolveConsoleToken(config: JsonObject = readBailianConfig()): string | undefined {
	const token = asString(config.access_token)?.trim() ?? "";
	return token || undefined;
}

export function resolveConsoleTarget(
	providerId: string,
	config: JsonObject = readBailianConfig(),
): ConsoleTarget {
	const cn = providerId.endsWith("-cn");
	const derived: ConsoleTarget = cn
		? { region: "cn-beijing", site: "domestic" }
		: { region: "ap-southeast-1", site: "international" };
	const region = asString(config.console_region);
	const site = asString(config.console_site);
	return {
		region: region === "cn-beijing" || region === "ap-southeast-1" ? region : derived.region,
		site: site === "domestic" || site === "international" ? site : derived.site,
	};
}

function sha256Hex(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function hmacSha256Hex(key: string, value: string): string {
	return createHmac("sha256", key).update(value, "utf8").digest("hex");
}

function signAcsRequest({
	credential,
	action,
	version,
	body,
	host,
	pathname,
	method,
}: {
	credential: OpenApiCredential;
	action: string;
	version: string;
	body: string;
	host: string;
	pathname: string;
	method: "GET" | "POST";
}): Record<string, string> {
	const date = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
	const hashedBody = sha256Hex(body);
	const headers: Record<string, string> = {
		host,
		"x-acs-action": action,
		"x-acs-version": version,
		"x-acs-date": date,
		"x-acs-signature-nonce": randomUUID(),
		"x-acs-content-sha256": hashedBody,
		"content-type": "application/json",
	};
	if (credential.securityToken) headers["x-acs-security-token"] = credential.securityToken;
	const signedKeys = Object.keys(headers)
		.filter((key) => key === "host" || key === "content-type" || key.startsWith("x-acs-"))
		.sort((left, right) => left.localeCompare(right));
	const canonicalHeaders = `${signedKeys.map((key) => `${key}:${headers[key]}`).join("\n")}\n`;
	const signedHeaders = signedKeys.join(";");
	const canonicalRequest = [method, pathname, "", canonicalHeaders, signedHeaders, hashedBody].join("\n");
	const algorithm = "ACS3-HMAC-SHA256";
	const signature = hmacSha256Hex(credential.accessKeySecret, `${algorithm}\n${sha256Hex(canonicalRequest)}`);
	headers.authorization = `${algorithm} Credential=${credential.accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`;
	return headers;
}

async function openApiJson<T extends JsonObject>(
	request: {
		host: string;
		path: string;
		action: string;
		method: "GET" | "POST";
		body?: string;
	},
	credential: OpenApiCredential,
	fetchImpl: FetchImpl,
	signal?: AbortSignal,
): Promise<T> {
	const body = request.body ?? "";
	const headers = {
		...signAcsRequest({
			credential,
			action: request.action,
			version: OPENAPI_VERSION,
			body,
			host: request.host,
			pathname: request.path,
			method: request.method,
		}),
		accept: "application/json",
	};
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const init: RequestInit = {
		method: request.method,
		headers,
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	};
	if (body) init.body = body;
	const response = await fetchImpl(`https://${request.host}${request.path}`, init);
	const text = await response.text();
	let payload: JsonObject;
	try {
		payload = JSON.parse(text) as JsonObject;
	} catch {
		throw new Error(`${response.status} ${response.statusText}: ${text.slice(0, 300)}`);
	}
	if (!response.ok || payload.Success === false) {
		const code = asString(payload.Code) ?? response.status;
		const message = asString(payload.Message) ?? response.statusText;
		throw new Error(`${code}: ${message}`);
	}
	return payload as T;
}

async function generateConsoleToken(
	target: ConsoleTarget,
	credential: OpenApiCredential,
	fetchImpl: FetchImpl,
	signal?: AbortSignal,
): Promise<string> {
	const payload = await openApiJson<JsonObject>(
		{
			host: MODEL_STUDIO_HOSTS[target.region],
			path: CLI_TOKEN_PATH,
			action: CLI_TOKEN_ACTION,
			method: "POST",
		},
		credential,
		fetchImpl,
		signal,
	);
	const token = asString(payload.cliAccessToken)?.trim() ?? "";
	if (!token) throw new Error("CLI token response is missing cliAccessToken");
	return token;
}

class ConsoleExpiredError extends Error {}

async function callConsole(
	target: ConsoleTarget,
	token: string,
	api: string,
	fetchImpl: FetchImpl,
	signal?: AbortSignal,
): Promise<JsonObject> {
	const gateway = GATEWAYS[target.region][target.site];
	const params = JSON.stringify({
		Api: api,
		V: "1.0",
		Data: {
			cornerstoneParam: {
				protocol: "V2",
				console: "ONE_CONSOLE",
				productCode: "p_efm",
				switchUserType: 3,
				consoleSite: "BAILIAN_ALIYUN",
			},
		},
	});
	const body = new URLSearchParams({ params, region: target.region }).toString();
	const endpoint = `https://${gateway.host}/cli/api.json?action=${gateway.action}&product=sfm_bailian&api=${encodeURIComponent(api)}`;
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const response = await fetchImpl(endpoint, {
		method: "POST",
		headers: {
			accept: "*/*",
			"content-type": "application/x-www-form-urlencoded",
			authorization: `Bearer ${token}`,
		},
		body,
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});
	const text = await response.text();
	let payload: JsonObject;
	try {
		payload = JSON.parse(text) as JsonObject;
	} catch {
		throw new Error(`console gateway returned non-JSON HTTP ${response.status}`);
	}
	const data = asObject(payload.data);
	if (data?.success === false) {
		const code = asString(data.errorCode) ?? JSON.stringify(data.errorCode);
		if (code.includes("NotLogined")) {
			throw new ConsoleExpiredError("console session expired");
		}
		const message = asString(data.errorMsg) || asString(data.message) || code;
		throw new Error(message);
	}
	if (!response.ok) throw new Error(`console gateway HTTP ${response.status}`);
	return payload;
}

function collectWindowFields(node: unknown, depth: number, out: Map<string, number>): void {
	const object = asObject(node);
	if (!object || depth > 8) return;
	for (const [key, value] of Object.entries(object)) {
		if (WINDOW_FIELD.test(key)) {
			const number = asNumber(value);
			if (number !== undefined) out.set(key, number);
		} else if (asObject(value)) {
			collectWindowFields(value, depth + 1, out);
		}
	}
}

function resetMs(value: number | undefined): number | undefined {
	if (value === undefined) return undefined;
	const ms = value < 1e11 ? value * 1000 : value;
	return ms > 0 && ms <= MAX_RESET_MS ? ms : undefined;
}

export function parseUsageWindows(payload: unknown): QuotaWindow[] {
	const fields = new Map<string, number>();
	collectWindowFields(payload, 0, fields);
	const grouped = new Map<string, { count: number; unit: Unit; percentage?: number; reset?: number }>();
	for (const [field, value] of fields) {
		const match = WINDOW_FIELD.exec(field);
		if (!match) continue;
		const [, countText, unit, suffix] = match;
		const key = `per${countText}${unit}`;
		const entry = grouped.get(key) ?? { count: Number(countText), unit: unit as Unit };
		if (suffix === "Percentage") entry.percentage = value;
		else entry.reset = value;
		grouped.set(key, entry);
	}
	const windows: QuotaWindow[] = [];
	for (const [key, entry] of grouped) {
		if (entry.percentage === undefined) continue;
		const used = Math.min(1, Math.max(0, entry.percentage));
		const resetsAt = resetMs(entry.reset);
		windows.push({
			key,
			count: entry.count,
			unit: entry.unit,
			remainingPercent: (1 - used) * 100,
			...(resetsAt === undefined ? {} : { resetsAt }),
		});
	}
	return windows.sort(
		(left, right) => left.count * UNIT_HOURS[left.unit] - right.count * UNIT_HOURS[right.unit],
	);
}

export async function fetchQuota({
	providerId,
	fetchImpl = fetch,
	signal,
	config = readBailianConfig(),
	credential = resolveOpenApiCredential(config),
	now = Date.now(),
}: {
	providerId: string;
	fetchImpl?: FetchImpl;
	signal?: AbortSignal;
	config?: JsonObject;
	credential?: OpenApiCredential;
	now?: number;
}): Promise<QuotaReport> {
	const at = now;
	if (signal?.aborted) return { at, windows: [], errors: ["aborted"] };
	try {
		const target = resolveConsoleTarget(providerId, config);
		let minted: Promise<string> | undefined;
		const renew = (): Promise<string> => {
			if (!credential) return Promise.reject(new Error("no AK/SK to mint a console token"));
			minted ??= generateConsoleToken(target, credential, fetchImpl, signal);
			return minted;
		};
		let token = resolveConsoleToken(config);
		if (!token) {
			if (!credential) {
				throw new Error(
					"no console token or AK/SK; run `bl auth login --console` or set BAILIAN_ACCESS_KEY_ID/BAILIAN_ACCESS_KEY_SECRET",
				);
			}
			token = await renew();
		}
		let payload: JsonObject;
		try {
			payload = await callConsole(target, token, TOKEN_PLAN_USAGE_API, fetchImpl, signal);
		} catch (error) {
			if (!(error instanceof ConsoleExpiredError)) throw error;
			if (!credential) {
				throw new Error("console token expired; run `bl auth login --console` or provide AK/SK to renew it");
			}
			payload = await callConsole(target, await renew(), TOKEN_PLAN_USAGE_API, fetchImpl, signal);
		}
		return { at, windows: parseUsageWindows(payload), errors: [] };
	} catch (error) {
		return { at, windows: [], errors: [errorMessage(error)] };
	}
}

const BAR_WIDTH = 10;

function clampPercent(value: number): number {
	return Math.min(100, Math.max(0, value));
}

export function windowLabel(window: QuotaWindow): string {
	if (window.count === 1 && window.unit === "Month") return "1mo";
	return `${window.count}${window.unit.charAt(0).toLowerCase()}`;
}

export function countdown(resetsAt: number | undefined, now = Date.now()): string | undefined {
	if (resetsAt === undefined) return undefined;
	const ms = resetsAt - now;
	if (ms <= 0) return "now";
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h${minutes % 60 ? `${minutes % 60}m` : ""}`;
	const days = Math.floor(hours / 24);
	return `${days}d${hours % 24 ? `${hours % 24}h` : ""}`;
}

function bar(percent: number): string {
	const filled = Math.round((clampPercent(percent) / 100) * BAR_WIDTH);
	return `${"█".repeat(filled)}${"░".repeat(BAR_WIDTH - filled)}`;
}

export function formatStatusline(report: QuotaReport, now = Date.now()): string | undefined {
	if (report.windows.length === 0) return undefined;
	const parts = report.windows.slice(0, 2).map((window) => {
		const percent = Math.round(clampPercent(window.remainingPercent));
		const reset = countdown(window.resetsAt, now);
		if (window.resetsAt !== undefined && window.resetsAt > now && reset) {
			return `${percent}% ↻ ${reset}`;
		}
		return `${windowLabel(window)}:${percent}%`;
	});
	return `qwen plan ${parts.join(" · ")}`;
}

export function formatReport(report: QuotaReport, providerId: string, now = Date.now()): string {
	const lines = [`Qwen Token Plan · ${providerId}`];
	for (const window of report.windows) {
		const percent = clampPercent(window.remainingPercent);
		const reset = countdown(window.resetsAt, now);
		const resetText = reset ? ` · ${reset === "now" ? "resets now" : `resets in ${reset}`}` : "";
		lines.push(
			`  ${windowLabel(window).padEnd(4)} ${bar(percent)} ${`${Math.round(percent)}%`.padStart(3)} remaining${resetText}`,
		);
	}
	if (report.windows.length === 0 && report.errors.length === 0) {
		lines.push("  No quota windows returned; the plan may be unlimited.");
	}
	for (const error of report.errors) lines.push(`  ! ${error}`);
	return lines.join("\n");
}

const QWEN_PROVIDER_IDS = [
	"qwen-token-plan-individual-cn",
	"qwen-token-plan-cn",
	"qwen-token-plan-individual",
	"qwen-token-plan",
] as const;

export function isQwenProvider(provider: string | undefined): boolean {
	return provider?.startsWith("qwen-token-plan") ?? false;
}

function configuredQwenProvider(): string | undefined {
	const envProvider = process.env.QWEN_PROVIDER?.trim();
	if (isQwenProvider(envProvider)) return envProvider;
	try {
		const path = join(agentDir(), "auth.json");
		if (!existsSync(path)) return undefined;
		const store = asObject(JSON.parse(readFileSync(path, "utf8")));
		for (const id of QWEN_PROVIDER_IDS) {
			const entry = asObject(store?.[id]);
			if (entry && (asString(entry.key) || asString(entry.access))) return id;
		}
	} catch {
		// Missing or unreadable auth.json just falls back to the default provider.
	}
	return undefined;
}

const CACHE_TTL_MS = 5 * 60_000;
const FAILURE_TTL_MS = 10_000;
const QUOTA_TICK_MS = 60_000;
const STATUS_KEY = "zz-qwen-usage";

export default function qwenUsage(pi: ExtensionAPI) {
	const cache = new Map<string, { at: number; ttl: number; report: QuotaReport }>();
	const inFlight = new Map<string, Promise<QuotaReport>>();
	const lastGood = new Map<string, QuotaReport>();
	let ticker: ReturnType<typeof setInterval> | undefined;
	let activeContext: ExtensionContext | undefined;
	let generation = 0;

	function safeStatus(ctx: ExtensionContext, value: string | undefined): void {
		try {
			ctx.ui.setStatus(STATUS_KEY, value);
		} catch {
			// The session may be replaced while a query is in flight.
		}
	}

	function stopTicker(): void {
		if (ticker === undefined) return;
		clearInterval(ticker);
		ticker = undefined;
	}

	async function getQuota(providerId: string, force = false): Promise<QuotaReport> {
		const cached = cache.get(providerId);
		if (!force && cached && Date.now() - cached.at < cached.ttl) return cached.report;
		const pending = inFlight.get(providerId);
		if (pending) return pending;
		const request = fetchQuota({ providerId });
		inFlight.set(providerId, request);
		try {
			const report = await request;
			const ok = report.windows.length > 0;
			if (ok) lastGood.set(providerId, report);
			cache.set(providerId, { at: Date.now(), ttl: ok ? CACHE_TTL_MS : FAILURE_TTL_MS, report });
			return report;
		} finally {
			inFlight.delete(providerId);
		}
	}

	function applyStatus(ctx: ExtensionContext, providerId: string, report: QuotaReport, owner: number): void {
		if (owner !== generation) return;
		if (report.windows.length === 0 && report.errors.length > 0) {
			const good = lastGood.get(providerId);
			if (good) {
				safeStatus(ctx, formatStatusline(good, Date.now()));
				return;
			}
			safeStatus(ctx, "qwen ?");
			return;
		}
		safeStatus(ctx, formatStatusline(report, Date.now()));
	}

	async function updateStatus(ctx: ExtensionContext, force = false): Promise<void> {
		const provider = ctx.model?.provider;
		if (!isQwenProvider(provider)) {
			safeStatus(ctx, undefined);
			return;
		}
		const providerId = provider as string;
		const owner = generation;
		try {
			const report = await getQuota(providerId, force);
			applyStatus(ctx, providerId, report, owner);
		} catch {
			if (owner !== generation) return;
			const good = lastGood.get(providerId);
			safeStatus(ctx, good ? formatStatusline(good, Date.now()) : "qwen ?");
		}
	}

	function startTicker(owner: number): void {
		stopTicker();
		ticker = setInterval(() => {
			if (owner !== generation || activeContext === undefined) return;
			void updateStatus(activeContext);
		}, QUOTA_TICK_MS);
		ticker.unref?.();
	}

	pi.registerCommand("qwen-usage", {
		description: "Show Qwen Token Plan quota",
		handler: async (args, ctx) => {
			const command = args.trim().toLowerCase();
			if (command && command !== "refresh") {
				ctx.ui.notify("用法：/qwen-usage [refresh]", "warning");
				return;
			}
			const force = command === "refresh";
			const provider = ctx.model?.provider;
			const providerId = isQwenProvider(provider)
				? (provider as string)
				: (configuredQwenProvider() ?? QWEN_PROVIDER_IDS[0]);
			if (force) cache.delete(providerId);
			const report = await getQuota(providerId, force);
			if (isQwenProvider(provider)) applyStatus(ctx, providerId, report, generation);
			ctx.ui.notify(formatReport(report, providerId), report.errors.length > 0 ? "warning" : "info");
		},
	});

	pi.on("session_start", (_event, ctx) => {
		generation += 1;
		activeContext = ctx;
		void updateStatus(ctx);
		startTicker(generation);
	});

	pi.on("model_select", (_event, ctx) => {
		activeContext = ctx;
		void updateStatus(ctx, true);
	});

	pi.on("turn_start", (_event, ctx) => {
		activeContext = ctx;
	});

	pi.on("agent_end", (_event, ctx) => {
		activeContext = ctx;
		void updateStatus(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		generation += 1;
		activeContext = undefined;
		stopTicker();
		safeStatus(ctx, undefined);
	});
}
