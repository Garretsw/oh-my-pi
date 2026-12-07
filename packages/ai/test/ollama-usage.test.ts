import { expect, it } from "bun:test";
import { type AuthCredentialStore, AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";

it("registers Ollama and Ollama Cloud in the default usage resolver", async () => {
	const store: AuthCredentialStore = {
		close() {},
		listAuthCredentials() {
			return [];
		},
		updateAuthCredential() {},
		async deleteAuthCredential() {
			return false;
		},
		tryDisableAuthCredentialIfMatches() {
			return false;
		},
		async replaceAuthCredentials() {
			return [];
		},
		async upsertAuthCredential() {
			return [];
		},
		async deleteAuthCredentials() {},
		getCache() {
			return null;
		},
		setCache() {},
		cleanExpiredCache() {},
	};
	const storage = new AuthStorage(store);
	await storage.credentials.reload();

	try {
		expect(storage.usage.providerFor("ollama")).toBeDefined();
		const cloudProvider = storage.usage.providerFor("ollama-cloud");
		expect(cloudProvider).toBeDefined();
		if (!cloudProvider) throw new Error("expected Ollama Cloud usage provider");

		const local = await storage.usage
			.providerFor("ollama")!
			.fetchUsage(
				{ provider: "ollama", credential: { type: "api_key", apiKey: "k", email: "local@example.test" } },
				{ fetch: globalThis.fetch },
			);
		expect(local).toMatchObject({ provider: "ollama", limits: [], metadata: { email: "local@example.test" } });
		expect(local?.notes?.[0]).toContain("no quota usage API");
		expect(cloudProvider.supports?.({ provider: "ollama-cloud", credential: { type: "oauth", email: "c@t" } })).toBe(
			false,
		);
		expect(cloudProvider.supports?.({ provider: "ollama-cloud", credential: { type: "api_key", apiKey: "k" } })).toBe(
			true,
		);
	} finally {
		storage.close();
	}
});
