import { describe, expect, it } from "bun:test";

import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { UsageFetchParams } from "@oh-my-pi/pi-ai/usage";
import { syntheticUsageProvider } from "@oh-my-pi/pi-ai/usage/synthetic";

/** Current weekly plan: a percentage quota with no dollar balances. */
const PLAN_FIXTURE = {
	planWeeklyLimit: {
		nextRegenAt: "2026-07-10T08:17:04.000Z",
		percentRemaining: 7.615,
		nextRegenPercent: 2,
	},
};

/** Legacy plan: dollar weekly credits plus a rolling 5-hour request lane. */
const LEGACY_FIXTURE = {
	subscription: { limit: 500, requests: 12, renewsAt: "2026-07-10T11:33:46.399Z" },
	weeklyTokenLimit: {
		nextRegenAt: "2026-07-10T08:17:04.000Z",
		percentRemaining: 7.615,
		maxCredits: "$24.00",
		remainingCredits: "$1.82",
		nextRegenCredits: "$0.48",
	},
	rollingFiveHourLimit: {
		nextTickAt: "2026-07-10T06:46:05.000Z",
		tickPercent: 0.05,
		remaining: 500,
		max: 500,
		limited: false,
	},
};

const auth: UsageFetchParams = {
	provider: "synthetic",
	credential: { type: "api_key", apiKey: "key" },
	signal: undefined,
};
const usage = (fetch: FetchImpl, params = auth) => syntheticUsageProvider.fetchUsage!(params, { fetch });
const fetchUsage = (payload: unknown) => usage(async () => Response.json(payload));

describe("synthetic usage provider", () => {
	it("planWeeklyLimit is the whole quota surface of a current plan", async () => {
		const report = await fetchUsage(PLAN_FIXTURE);

		expect(report).not.toBeNull();
		expect(report!.limits).toHaveLength(1);
		const weekly = report!.limits[0];
		expect(weekly.id).toBe("synthetic:usd:7d");
		expect(weekly.label).toBe("Synthetic Weekly Quota");
		expect(weekly.scope.windowId).toBe("7d");
		expect(weekly.window?.durationMs).toBe(7 * 24 * 60 * 60 * 1000);
		// usedFraction = 1 - 7.615/100 ≈ 0.92385
		expect(weekly.amount.usedFraction).toBeCloseTo(1 - 7.615 / 100, 6);
		expect(weekly.amount.used).toBeCloseTo(92.385, 6);
		expect(weekly.amount.remaining).toBeCloseTo(7.615, 6);
		expect(weekly.amount.limit).toBe(100);
		expect(weekly.amount.unit).toBe("percent");
		expect(weekly.status).toBe("warning");
		expect(weekly.window?.label).toBe("7d · regen 2%/tick");
		expect(weekly.window?.resetsAt).toBe(Date.parse("2026-07-10T08:17:04.000Z"));
		expect(weekly.window?.resetLabel).toBe("regen");
	});

	it("omits regen metadata when the plan does not report it", async () => {
		const report = await fetchUsage({ planWeeklyLimit: { percentRemaining: 50 } });

		const weekly = report!.limits[0];
		expect(weekly.id).toBe("synthetic:usd:7d");
		expect(weekly.window?.label).toBe("7d");
		expect(weekly.window?.resetsAt).toBeUndefined();
		expect(weekly.window?.resetLabel).toBeUndefined();
	});

	it("fully drained weekly credits (percentRemaining 0) → exhausted", async () => {
		const payload = { planWeeklyLimit: { ...PLAN_FIXTURE.planWeeklyLimit, percentRemaining: 0 } };
		const report = await fetchUsage(payload);

		const weekly = report!.limits[0];
		expect(weekly.amount.usedFraction).toBe(1);
		expect(weekly.status).toBe("exhausted");
	});

	it("clamps a percentage just outside 0–100 instead of dropping the quota", async () => {
		const report = await fetchUsage({ planWeeklyLimit: { percentRemaining: 100.0000001 } });

		const weekly = report!.limits[0];
		expect(weekly.amount.usedFraction).toBe(0);
		expect(weekly.amount.remaining).toBe(100);
		expect(weekly.status).toBe("ok");
	});

	it("does not report the retired 5-hour lane when the current weekly plan is present", async () => {
		const report = await fetchUsage({ ...LEGACY_FIXTURE, planWeeklyLimit: { percentRemaining: 50 } });

		expect(report?.limits.map(limit => limit.id)).toEqual(["synthetic:usd:7d"]);
		expect(report?.limits[0]?.amount.unit).toBe("percent");
		expect(report?.limits[0]?.amount.used).toBeCloseTo(50);
	});

	it("legacy plan: reports the rolling 5-hour request lane with its tick countdown", async () => {
		const report = await fetchUsage(LEGACY_FIXTURE);

		expect(report!.limits.map(limit => limit.id)).toEqual(["synthetic:requests:5h", "synthetic:usd:7d"]);
		const fiveHour = report!.limits[0];
		expect(fiveHour.scope.windowId).toBe("5h");
		expect(fiveHour.window?.durationMs).toBe(5 * 60 * 60 * 1000);
		expect(fiveHour.amount).toMatchObject({ used: 0, limit: 500, remaining: 500, usedFraction: 0, unit: "requests" });
		expect(fiveHour.status).toBe("ok");
		// tickPercent 0.05 → "5%" in the window label; nextTickAt drives a "tick in …" countdown.
		expect(fiveHour.window?.label).toBe("5h · regen 5%/tick");
		expect(fiveHour.window?.resetsAt).toBe(Date.parse("2026-07-10T06:46:05.000Z"));
		expect(fiveHour.window?.resetLabel).toBe("tick");
	});

	it("legacy plan: weekly dollar credits take usage from percentRemaining", async () => {
		const report = await fetchUsage(LEGACY_FIXTURE);

		const weekly = report!.limits.find(limit => limit.id === "synthetic:usd:7d")!;
		expect(weekly.label).toBe("Synthetic Credits");
		expect(weekly.amount.unit).toBe("usd");
		expect(weekly.amount.limit).toBeCloseTo(24.0);
		expect(weekly.amount.remaining).toBeCloseTo(1.82);
		expect(weekly.amount.usedFraction).toBeCloseTo(1 - 7.615 / 100, 6);
		expect(weekly.status).toBe("warning");
		expect(weekly.window?.label).toBe("7d · regen $0.48/tick");
		expect(weekly.window?.resetsAt).toBe(Date.parse("2026-07-10T08:17:04.000Z"));
		expect(weekly.window?.resetLabel).toBe("regen");
	});

	it("legacy plan: limited 5-hour lane → exhausted", async () => {
		const payload = {
			...LEGACY_FIXTURE,
			rollingFiveHourLimit: { ...LEGACY_FIXTURE.rollingFiveHourLimit, remaining: 0, limited: true },
		};
		const report = await fetchUsage(payload);

		expect(report!.limits.find(limit => limit.id === "synthetic:requests:5h")?.status).toBe("exhausted");
	});

	it.each([
		{},
		{ subscription: { limit: 500 } },
		{ planWeeklyLimit: { nextRegenAt: "2026-07-10T08:17:04.000Z" } },
		{ planWeeklyLimit: "nope" },
	])("rejects payload without a usable weekly limit: %j", async payload => {
		expect(await fetchUsage(payload)).toBeNull();
	});

	it("rejects unrelated providers or credentials before probing", async () => {
		const fetch: FetchImpl = async () => Response.json(PLAN_FIXTURE);
		expect(await usage(fetch, { ...auth, provider: "openai" })).toBeNull();
		expect(
			await usage(fetch, { ...auth, credential: { type: "oauth" } as UsageFetchParams["credential"] }),
		).toBeNull();
	});

	it.each([
		["HTTP failure", async () => Response.json(PLAN_FIXTURE, { status: 401 })],
		[
			"network failure",
			async () => {
				throw new Error("offline");
			},
		],
		["malformed JSON", async () => new Response("not-json{{{{")],
	] as const)("returns no quota data for %s", async (_case, fetch) => {
		expect(await usage(fetch)).toBeNull();
	});
});
