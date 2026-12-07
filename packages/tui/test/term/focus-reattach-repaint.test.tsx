/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A multiplexer reports focus on every client attach. A tmux control-mode client (`-CC`: iTerm2,
 * Shellfish) rebuilds its view from the bytes it receives after attaching, so a session that keeps
 * diffing against the screen it believes is showing hands the new client nothing: on focus-in the
 * fullscreen UI is written whole again, pictures included.
 */
import { describe, expect, it } from "bun:test";
import { decodeSixelToPng } from "@oh-my-pi/pi-natives";
import { registerBlob, releaseBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { KittyTerminal } from "kitty-vt-wasm";
import { memoryHost } from "../helpers/ttui1";

const TMUX = "/tmp/tmux-1000/default,1234,0";
const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";
/** What a control-mode client shows after rebuilding the pane from nothing. */
const BLANK = "\x1b[H\x1b[2J";

/** One opaque 72×12 sixel stripe, as PNG bytes. */
const pixels = decodeSixelToPng(Buffer.from('\x1bP9;1;0q"1;1;72;12#1;2;100;0;0#1!72~$-!72~$-\x1b\\'));

async function session(env: Record<string, string>, picture = false) {
	const vt = KittyTerminal.createSync({ columns: 20, rows: 6, scrollback: 100 });
	const blob = picture ? registerBlob(pixels, "image/png") : undefined;
	const { term, host, ...hosted } = await memoryHost(
		() => ({
			main: [
				blob ? <image w={72} h={12} alt="stripe" blob={blob} /> : undefined,
				<rows lines={["one", "two", "three"]} />,
			],
			dock: <rows lines={["> prompt"]} />,
		}),
		{
			terminal: {
				columns: vt.columns,
				rows: vt.rows,
				env: { ...env, ...(picture ? { PI_FORCE_IMAGE_PROTOCOL: "kitty", PI_KITTY_PLACEHOLDERS: "0" } : {}) },
				onWrite: data => vt.write(data),
				cursor: () => vt.cursor,
			},
			host: { screen: () => "fullscreen", separator: () => 0, frameInterval: 0 },
		},
	);
	/** Delivers `input`, renders a frame and returns the bytes written meanwhile. */
	const next = async (input = ""): Promise<string> => {
		const { promise, resolve } = Promise.withResolvers<void>();
		const off = host.onFrame(() => {
			off();
			resolve();
		});
		const before = term.output.length;
		if (input) term.feed(input);
		host.requestFrame();
		await promise;
		return term.output.slice(before).join("");
	};
	const screen = (): string[] => Array.from({ length: vt.rows }, (_, row) => vt.line(row).trimEnd());
	await next();
	return {
		vt,
		next,
		screen,
		async [Symbol.asyncDispose]() {
			try {
				await hosted[Symbol.asyncDispose]();
			} finally {
				if (blob) releaseBlob(blob);
				vt.dispose();
			}
		},
	};
}

describe("focus-in after a multiplexer client attach", () => {
	it("restores every row of a client that rebuilt its view blank", async () => {
		await using s = await session({ TMUX });
		const shown = s.screen();
		expect(shown).toContain("> prompt");
		s.vt.write(BLANK);

		await s.next(FOCUS_OUT + FOCUS_IN);

		expect(s.screen()).toEqual(shown);
	});

	it("sends the pictures again, since the client dropped them with the view", async () => {
		await using s = await session({ TMUX }, true);
		s.vt.write(BLANK);

		const written = await s.next(FOCUS_OUT + FOCUS_IN);

		// Kitty graphics upload (`a=t`), wrapped in tmux passthrough.
		expect(written).toContain("_Ga=t,");
	});

	it("writes nothing for a focus-out alone", async () => {
		await using s = await session({ TMUX });
		s.vt.write(BLANK);

		await s.next(FOCUS_OUT);

		expect(s.screen().every(row => row === "")).toBe(true);
	});

	it("writes nothing for a focus-in outside a multiplexer", async () => {
		await using s = await session({});
		s.vt.write(BLANK);

		await s.next(FOCUS_OUT + FOCUS_IN);

		expect(s.screen().every(row => row === "")).toBe(true);
	});
});
