/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A multiplexer reports focus on every client attach. A tmux control-mode client (`-CC`) rebuilds its
 * view from the bytes it receives after attaching, so a session that keeps diffing against the pane
 * it believes is showing (as after a detach) hands the new client nothing: the screen must be
 * written whole again on focus-in.
 */
import { afterEach, expect, it } from "bun:test";
import { createSurface, type Surface, type SurfaceTemplate } from "@oh-my-pi/pi-tui/surface";
import { TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";

import { FakeDriver } from "../helpers/ttui1";

/** Backends a test started: stopped, and their surfaces disposed, after it. */
const started: { backend: TermBackend; surface: Surface }[] = [];
afterEach(() => {
	for (const { backend, surface } of started.splice(0)) {
		backend.stop();
		surface.dispose();
	}
});

/** A started backend over a {@link FakeDriver} reporting `multiplexer`; `attach` is a client attach. */
function mount(multiplexer: "tmux" | null) {
	const driver = new FakeDriver();
	driver.resetReplays = true;
	driver.capabilities = { ...driver.capabilities, multiplexer };
	const surface = createSurface(
		(): SurfaceTemplate => ({ main: <rows lines={["one", "two", "three"]} />, dock: <rows lines={["> prompt"]} /> }),
	);
	const backend = new TermBackend({ surface, driver, theme: () => PLAIN_THEME, separator: () => 0 });
	backend.start();
	started.push({ backend, surface });
	const lastKind = (): string | undefined => driver.frames.at(-1)?.history?.kind;
	return {
		driver,
		attach: (): void => {
			// What tmux delivers around a client attaching to an already-focused pane.
			backend.dispatch({ type: "focus", focused: false });
			backend.dispatch({ type: "focus", focused: true });
			backend.renderNow();
		},
		lastKind,
	};
}

it("writes the display whole again when a multiplexer reports focus-in", () => {
	const { attach, lastKind } = mount("tmux");
	attach();
	expect(lastKind()).toBe("replay");
});

it("does not replay for a focus-out in a multiplexer", () => {
	const { driver, lastKind } = mount("tmux");
	const before = driver.frames.length;
	driver.input?.({ type: "focus", focused: false });
	expect(driver.frames.length).toBe(before);
	expect(lastKind()).not.toBe("replay");
});

it("does not replay on focus-in outside a multiplexer", () => {
	const { driver, lastKind } = mount(null);
	const before = driver.frames.length;
	driver.input?.({ type: "focus", focused: true });
	expect(driver.frames.length).toBe(before);
	expect(lastKind()).not.toBe("replay");
});
