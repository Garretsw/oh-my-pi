import { ProviderHttpError } from "../error";
import type { UsageFetchContext, UsageFetchParams, UsageLimit, UsageProvider, UsageReport } from "../usage";
import { isRecord } from "../utils";
import {
	buildUsageAmount,
	HOUR_MS,
	parseIsoTimestamp,
	percentUsageAmount,
	throwOnUsageAuthFailure,
	usageStatus,
	WEEK_MS,
} from "./shared";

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
	if (remainingPercent === undefined) return null;
	const amount = percentUsageAmount(100 - remainingPercent);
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
		amount,
		status: usageStatus(amount.usedFraction),
	};
}

/** Parse a current plan's monthly included credits. */
function parseIncludedCredits(included: unknown, provider: UsageFetchParams["provider"]): UsageLimit | null {
	if (!isRecord(included)) return null;
	const balance = finiteNumber(included.balance_usd);
	const allowance = finiteNumber(included.allowance_usd);
	if (balance === undefined || allowance === undefined || allowance <= 0 || balance < 0) return null;
	const amount = buildUsageAmount({
		used: Math.max(allowance - balance, 0),
		limit: allowance,
		remaining: balance,
		unit: "usd",
	});
	const period = isRecord(included.period) ? included.period : undefined;
	const resetsAt = parseIsoTimestamp(period?.until);
	return {
		id: "ollama-cloud:included",
		label: "Ollama Cloud Included Credits",
		scope: { provider, windowId: "monthly", shared: true },
		...(resetsAt !== undefined ? { window: { id: "monthly", label: "Monthly", resetsAt } } : {}),
		amount,
		status: usageStatus(amount.usedFraction),
	};
}

/**
 * Parse the purchased credit balance, which any plan may carry. An empty balance is omitted: it is
 * not a quota the account has spent, and a zero `remaining` would read as an exhausted limit.
 */
function parsePurchasedCredits(purchased: unknown, provider: UsageFetchParams["provider"]): UsageLimit | null {
	if (!isRecord(purchased)) return null;
	const balance = finiteNumber(purchased.balance_usd);
	if (balance === undefined || balance <= 0) return null;
	return {
		id: "ollama-cloud:purchased",
		label: "Ollama Cloud Purchased Credits",
		scope: { provider, windowId: "balance", shared: true },
		amount: { remaining: balance, unit: "usd" },
	};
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

	let payload: unknown;
	try {
		const response = await ctx.fetch(OLLAMA_CLOUD_USAGE_URL, {
			headers: { Authorization: `Bearer ${params.credential.apiKey}` },
			signal: params.signal,
		});
		// A rejected key fails the credential check; any other failure is transient and leaves it unknown.
		throwOnUsageAuthFailure(response, "Ollama Cloud");
		if (!response.ok) {
			if (response.status === 429) ctx.onRateLimit?.(response.headers.get("retry-after"));
			ctx.logger?.warn("Ollama Cloud usage fetch failed", {
				status: response.status,
				statusText: response.statusText,
			});
			return null;
		}
		payload = await response.json();
	} catch (error) {
		if (error instanceof ProviderHttpError) throw error;
		ctx.logger?.warn("Ollama Cloud usage fetch error", { error: String(error) });
		return null;
	}
	if (!isRecord(payload)) return null;

	const included = isRecord(payload.included) ? payload.included : undefined;
	const limits = [
		parseIncludedCredits(included, params.provider),
		parseLegacyLimit(included?.session, params.provider, {
			id: "session",
			windowId: "5h",
			label: "Session",
			durationMs: 5 * HOUR_MS,
		}),
		parseLegacyLimit(included?.weekly, params.provider, {
			id: "weekly",
			windowId: "7d",
			label: "Weekly",
			durationMs: WEEK_MS,
		}),
		parsePurchasedCredits(payload.purchased, params.provider),
	].filter((limit): limit is UsageLimit => limit !== null);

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
