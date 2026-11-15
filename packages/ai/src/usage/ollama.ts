import { ProviderHttpError } from "../error";
import type { UsageFetchContext, UsageFetchParams, UsageLimit, UsageProvider, UsageReport } from "../usage";
import { isRecord } from "../utils";
import { HOUR_MS, parseIsoTimestamp, usageStatus, WEEK_MS } from "./shared";

const OLLAMA_PROVIDER = "ollama";
const OLLAMA_CLOUD_PROVIDER = "ollama-cloud";

/** Account balances and quota resets; `/api/usage` now exposes historical activity instead. */
const OLLAMA_CLOUD_USAGE_URL = "https://ollama.com/api/balance";

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Parse a legacy plan's remaining-percentage window and its absolute reset. */
function parseLegacyLimit(
	raw: unknown,
	provider: UsageFetchParams["provider"],
	window: { id: "session" | "weekly"; windowId: "5h" | "7d"; label: string; durationMs: number },
): UsageLimit | null {
	if (!isRecord(raw)) return null;
	const remainingPercent = finiteNumber(raw.remaining_percent);
	if (remainingPercent === undefined || remainingPercent < 0 || remainingPercent > 100) return null;
	const usedFraction = 1 - remainingPercent / 100;
	const resetsAt = parseIsoTimestamp(raw.resets_at);
	return {
		id: `ollama-cloud:${window.id}`,
		label: `Ollama Cloud ${window.label}`,
		scope: { provider, windowId: window.windowId, shared: true },
		window: {
			id: window.windowId,
			label: window.label,
			durationMs: window.durationMs,
			...(resetsAt !== undefined ? { resetsAt } : {}),
		},
		amount: {
			unit: "percent",
			used: 100 - remainingPercent,
			remaining: remainingPercent,
			usedFraction,
			remainingFraction: remainingPercent / 100,
		},
		status: usageStatus(usedFraction),
	};
}

/** Parse monthly included credits and the separate unexpired purchased balance. */
function parseCreditLimits(payload: Record<string, unknown>, provider: UsageFetchParams["provider"]): UsageLimit[] {
	if (!isRecord(payload.included)) return [];
	const balance = finiteNumber(payload.included.balance_usd);
	const allowance = finiteNumber(payload.included.allowance_usd);
	if (balance === undefined || allowance === undefined || allowance <= 0 || balance < 0) return [];
	const used = Math.max(allowance - balance, 0);
	const usedFraction = Math.min(used / allowance, 1);
	const period = isRecord(payload.included.period) ? payload.included.period : undefined;
	const resetsAt = parseIsoTimestamp(period?.until);
	const limits: UsageLimit[] = [
		{
			id: "ollama-cloud:included",
			label: "Ollama Cloud Included Credits",
			scope: { provider, windowId: "monthly", shared: true },
			...(resetsAt !== undefined ? { window: { id: "monthly", label: "Monthly", resetsAt } } : {}),
			amount: {
				used,
				limit: allowance,
				remaining: balance,
				usedFraction,
				remainingFraction: Math.max(1 - usedFraction, 0),
				unit: "usd",
			},
			status: usageStatus(usedFraction),
		},
	];
	const purchased = isRecord(payload.purchased) ? finiteNumber(payload.purchased.balance_usd) : undefined;
	if (purchased !== undefined && purchased >= 0) {
		limits.push({
			id: "ollama-cloud:purchased",
			label: "Ollama Cloud Purchased Credits",
			scope: { provider, windowId: "balance", shared: true },
			amount: { remaining: purchased, unit: "usd" },
		});
	}
	return limits;
}

async function fetchOllamaLocalUsage(params: UsageFetchParams, _ctx: UsageFetchContext): Promise<UsageReport | null> {
	if (params.provider !== OLLAMA_PROVIDER) {
		return null;
	}

	const metadata: Record<string, unknown> = {};
	if (params.credential.email) metadata.email = params.credential.email;
	if (params.credential.accountId) metadata.accountId = params.credential.accountId;
	if (params.credential.projectId) metadata.projectId = params.credential.projectId;

	return {
		provider: params.provider,
		fetchedAt: Date.now(),
		limits: [],
		notes: ["Self-hosted Ollama has no quota usage API; per-response token usage is reported during requests."],
		metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
	};
}

async function fetchOllamaCloudUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	if (params.provider !== OLLAMA_CLOUD_PROVIDER) {
		return null;
	}
	if (params.credential.type !== "api_key" || !params.credential.apiKey) {
		return null;
	}

	const response = await ctx.fetch(OLLAMA_CLOUD_USAGE_URL, {
		headers: { Authorization: `Bearer ${params.credential.apiKey}` },
		signal: params.signal,
	});
	if (!response.ok) {
		throw new ProviderHttpError(
			`Ollama Cloud usage endpoint returned ${response.status} ${response.statusText}`.trim(),
			response.status,
			{ headers: response.headers },
		);
	}

	const payload: unknown = await response.json();
	if (!isRecord(payload)) return null;

	const included = isRecord(payload.included) ? payload.included : undefined;
	const limits = parseCreditLimits(payload, params.provider);
	const session = parseLegacyLimit(included?.session, params.provider, {
		id: "session",
		windowId: "5h",
		label: "Session",
		durationMs: 5 * HOUR_MS,
	});
	if (session) limits.push(session);
	const weekly = parseLegacyLimit(included?.weekly, params.provider, {
		id: "weekly",
		windowId: "7d",
		label: "Weekly",
		durationMs: WEEK_MS,
	});
	if (weekly) limits.push(weekly);

	if (limits.length === 0) return null;

	return {
		provider: params.provider,
		fetchedAt: Date.now(),
		limits,
		metadata: { endpoint: OLLAMA_CLOUD_USAGE_URL },
		raw: payload,
	};
}

/** Self-hosted Ollama has no quota concept; register the account in usage views with an explanatory note. */
export const ollamaUsageProvider: UsageProvider = {
	id: OLLAMA_PROVIDER,
	fetchUsage: fetchOllamaLocalUsage,
	supports: params => params.provider === OLLAMA_PROVIDER,
	validatesCredentials: false,
};

/** Ollama Cloud quota and credits via the account `/api/balance` endpoint. */
export const ollamaCloudUsageProvider: UsageProvider = {
	// Balance reports must not reuse snapshots fetched from the former analytics schema.
	cacheVersion: 1,
	id: OLLAMA_CLOUD_PROVIDER,
	fetchUsage: fetchOllamaCloudUsage,
	supports: params =>
		params.provider === OLLAMA_CLOUD_PROVIDER &&
		params.credential.type === "api_key" &&
		Boolean(params.credential.apiKey),
	validatesCredentials: true,
};
