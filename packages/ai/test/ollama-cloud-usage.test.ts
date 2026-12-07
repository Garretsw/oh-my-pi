import { describe, expect, test } from "bun:test";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { UsageFetchParams } from "@oh-my-pi/pi-ai/usage";
import { ollamaCloudUsageProvider, ollamaUsageProvider } from "@oh-my-pi/pi-ai/usage/ollama";

function params(apiKey: string): UsageFetchParams {
	return {
		provider: "ollama-cloud",
		credential: { type: "api_key", apiKey },
		accountKey: "account-1",
	};
}

/** Legacy-plan response documented by https://docs.ollama.com/api/balance. */
function happyPayload() {
	return {
		included: {
			session: { remaining_percent: 95.4, resets_at: "2026-08-01T17:00:00Z" },
			weekly: { remaining_percent: 94.9, resets_at: "2026-08-03T00:00:00Z" },
		},
		purchased: { balance_usd: 0 },
	};
}

describe("ollama-cloud usage provider", () => {
	test("fetches legacy session and weekly limits and the purchased balance from the balance endpoint", async () => {
		const requests: { url: string; init?: RequestInit }[] = [];
		const fetchMock: FetchImpl = (input, init) => {
			requests.push({ url: String(input), init });
			return Promise.resolve(
				Response.json({
					included: {
						session: { remaining_percent: 75, resets_at: "2026-10-01T07:00:00Z" },
						weekly: { remaining_percent: 40, resets_at: "2026-10-05T00:00:00Z" },
					},
					purchased: { balance_usd: 25 },
				}),
			);
		};

		const report = await ollamaCloudUsageProvider.fetchUsage(params("sk-test"), { fetch: fetchMock });

		expect(requests).toHaveLength(1);
		expect(requests[0]?.url).toBe("https://ollama.com/api/balance");
		expect(new Headers(requests[0]?.init?.headers).get("Authorization")).toBe("Bearer sk-test");
		expect(report?.limits).toEqual([
			{
				id: "ollama-cloud:session",
				label: "Ollama Cloud Session",
				scope: { provider: "ollama-cloud", windowId: "5h", shared: true },
				window: {
					id: "5h",
					label: "Session",
					durationMs: 18_000_000,
					resetsAt: Date.parse("2026-10-01T07:00:00Z"),
				},
				amount: {
					used: 25,
					limit: 100,
					remaining: 75,
					usedFraction: 0.25,
					remainingFraction: 0.75,
					unit: "percent",
				},
				status: "ok",
			},
			{
				id: "ollama-cloud:weekly",
				label: "Ollama Cloud Weekly",
				scope: { provider: "ollama-cloud", windowId: "7d", shared: true },
				window: {
					id: "7d",
					label: "Weekly",
					durationMs: 604_800_000,
					resetsAt: Date.parse("2026-10-05T00:00:00Z"),
				},
				amount: {
					used: 60,
					limit: 100,
					remaining: 40,
					usedFraction: 0.6,
					remainingFraction: 0.4,
					unit: "percent",
				},
				status: "ok",
			},
			{
				id: "ollama-cloud:purchased",
				label: "Ollama Cloud Purchased Credits",
				scope: { provider: "ollama-cloud", windowId: "balance", shared: true },
				amount: { remaining: 25, unit: "usd" },
			},
		]);
	});

	test("fetches current-plan included and purchased credit balances", async () => {
		const fetchMock: FetchImpl = () =>
			Promise.resolve(
				Response.json({
					included: {
						balance_usd: 72.5,
						allowance_usd: 100,
						period: { from: "2026-09-15T09:30:00Z", until: "2026-10-15T09:30:00Z" },
					},
					purchased: { balance_usd: 25 },
				}),
			);

		const report = await ollamaCloudUsageProvider.fetchUsage(params("sk-test"), { fetch: fetchMock });

		expect(report?.limits).toEqual([
			{
				id: "ollama-cloud:included",
				label: "Ollama Cloud Included Credits",
				scope: { provider: "ollama-cloud", windowId: "monthly", shared: true },
				window: { id: "monthly", label: "Monthly", resetsAt: Date.parse("2026-10-15T09:30:00Z") },
				amount: {
					used: 27.5,
					limit: 100,
					remaining: 72.5,
					usedFraction: 0.275,
					remainingFraction: 0.725,
					unit: "usd",
				},
				status: "ok",
			},
			{
				id: "ollama-cloud:purchased",
				label: "Ollama Cloud Purchased Credits",
				scope: { provider: "ollama-cloud", windowId: "balance", shared: true },
				amount: { remaining: 25, unit: "usd" },
			},
		]);
	});

	test("normalizes documented remaining percentages into used quota", async () => {
		const report = await ollamaCloudUsageProvider.fetchUsage(params("sk-test"), {
			fetch: () => Promise.resolve(Response.json(happyPayload())),
		});

		expect(report).toMatchObject({
			provider: "ollama-cloud",
			limits: [
				{
					id: "ollama-cloud:session",
					window: { id: "5h", durationMs: 18_000_000 },
					amount: { unit: "percent" },
					status: "ok",
				},
				{
					id: "ollama-cloud:weekly",
					window: { id: "7d", durationMs: 604_800_000 },
					amount: { unit: "percent" },
					status: "ok",
				},
			],
		});
		expect(report?.limits[0]?.amount.used).toBeCloseTo(4.6);
		expect(report?.limits[0]?.amount.usedFraction).toBeCloseTo(0.046);
		expect(report?.limits[1]?.amount.used).toBeCloseTo(5.1);
		expect(report?.limits[1]?.amount.usedFraction).toBeCloseTo(0.051);
		// An empty purchased balance is no quota: a zero `remaining` would read as an exhausted limit.
		expect(report?.limits.map(limit => limit.id)).toEqual(["ollama-cloud:session", "ollama-cloud:weekly"]);
	});

	test("clamps a remaining percentage outside 0–100 instead of dropping the window", async () => {
		const payload = happyPayload();
		payload.included.session.remaining_percent = 100.0000001;
		payload.included.weekly.remaining_percent = -0.5;
		const fetchMock: FetchImpl = () => Promise.resolve(Response.json(payload));

		const report = await ollamaCloudUsageProvider.fetchUsage(params("sk-test"), { fetch: fetchMock });

		expect(report?.limits.map(limit => [limit.id, limit.amount.usedFraction, limit.status])).toEqual([
			["ollama-cloud:session", 0, "ok"],
			["ollama-cloud:weekly", 1, "exhausted"],
		]);
	});

	test("flags exhausted and warning windows from the remaining percentage", async () => {
		const payload = happyPayload();
		payload.included.session.remaining_percent = 0;
		payload.included.weekly.remaining_percent = 7;
		const fetchMock: FetchImpl = () => Promise.resolve(Response.json(payload));

		const report = await ollamaCloudUsageProvider.fetchUsage(params("sk-test"), { fetch: fetchMock });

		expect(report?.limits.map(limit => limit.status)).toEqual(["exhausted", "warning"]);
		expect(report?.limits[0]?.amount.remainingFraction).toBe(0);
		expect(report?.limits[1]?.amount.remainingFraction).toBeCloseTo(0.07);
	});

	test("skips a window whose remaining percentage is missing but keeps the other", async () => {
		const payload = happyPayload();
		payload.included.session = {} as typeof payload.included.session;
		const fetchMock: FetchImpl = () => Promise.resolve(Response.json(payload));

		const report = await ollamaCloudUsageProvider.fetchUsage(params("sk-test"), { fetch: fetchMock });

		expect(report?.limits.map(limit => limit.id)).toEqual(["ollama-cloud:weekly"]);
	});

	test("returns null when the balance response carries no quota", async () => {
		const fetchMock: FetchImpl = () => Promise.resolve(Response.json({ included: {}, purchased: {} }));

		const report = await ollamaCloudUsageProvider.fetchUsage(params("sk-test"), { fetch: fetchMock });

		expect(report).toBeNull();
	});

	test("returns null for non-cloud providers and non-api-key credentials without fetching", async () => {
		const fetchMock: FetchImpl = () => {
			throw new Error("fetch must not be called");
		};

		expect(
			await ollamaCloudUsageProvider.fetchUsage({ ...params("sk-test"), provider: "ollama" }, { fetch: fetchMock }),
		).toBeNull();
		expect(
			await ollamaCloudUsageProvider.fetchUsage(
				{ ...params(""), credential: { type: "oauth", accessToken: "tok" } },
				{ fetch: fetchMock },
			),
		).toBeNull();
	});

	test.each([401, 403])("throws ProviderHttpError on %i so credential health checks fail the key", async status => {
		const fetchMock: FetchImpl = () => Promise.resolve(new Response("denied", { status }));

		const promise = ollamaCloudUsageProvider.fetchUsage(params("sk-bad"), { fetch: fetchMock });

		await expect(promise).rejects.toBeInstanceOf(ProviderHttpError);
		await expect(promise).rejects.toMatchObject({ status });
	});

	test.each([
		["a server error", () => Promise.resolve(new Response("unavailable", { status: 503 }))],
		["a network failure", () => Promise.reject(new Error("offline"))],
		["malformed JSON", () => Promise.resolve(new Response("not-json{{{{"))],
	] as const)("returns no quota data for %s, leaving the key unknown", async (_case, fetch) => {
		expect(await ollamaCloudUsageProvider.fetchUsage(params("sk-test"), { fetch })).toBeNull();
	});

	test("reports a 429 with its Retry-After so the endpoint backs off", async () => {
		const retryAfters: (string | null)[] = [];
		const fetchMock: FetchImpl = () =>
			Promise.resolve(new Response("slow down", { status: 429, headers: { "retry-after": "120" } }));

		const report = await ollamaCloudUsageProvider.fetchUsage(params("sk-test"), {
			fetch: fetchMock,
			onRateLimit: retryAfter => retryAfters.push(retryAfter),
		});

		expect(report).toBeNull();
		expect(retryAfters).toEqual(["120"]);
	});
});

describe("ollama local usage provider", () => {
	test("reports no limits with an explanatory note and never fetches", async () => {
		const fetchMock: FetchImpl = () => {
			throw new Error("fetch must not be called");
		};

		const report = await ollamaUsageProvider.fetchUsage({ ...params(""), provider: "ollama" }, { fetch: fetchMock });

		expect(report?.limits).toEqual([]);
		expect(report?.notes?.[0]).toContain("no quota usage API");
	});
});
