import { lstat, readFile } from "node:fs/promises";
import type { Config } from "../../../packages/shared-kernel/src/config.js";

export type InboundOwner = { pin: Uint8Array; prompt: string };

export async function inboundOwnerConfig(
	config: Config,
): Promise<InboundOwner | undefined> {
	const {
		INBOUND_OWNER_PIN_FILE: pinPath,
		INBOUND_OWNER_PROMPT_FILE: promptPath,
	} = config;
	if (
		!config.ENABLE_INBOUND ||
		!config.INBOUND_OWNER_CALLERS.length ||
		!config.INBOUND_ROUTES.some(({ mode }) => mode === "owner")
	)
		return;
	if (!pinPath || !promptPath) return;
	const pinInfo = await lstat(pinPath);
	const promptInfo = await lstat(promptPath);
	if (
		!pinInfo.isFile() ||
		pinInfo.size < 6 ||
		pinInfo.size > 8 ||
		pinInfo.mode & 0o077 ||
		!promptInfo.isFile() ||
		promptInfo.size < 2 ||
		promptInfo.size > 480_000 ||
		promptInfo.size % 2 !== 0
	) {
		throw new Error("Invalid private owner PIN or PCM prompt file");
	}
	const pin = await readFile(pinPath);
	const prompt = await readFile(promptPath);
	if (!/^\d{6}\r?\n?$/.test(pin.toString("ascii"))) {
		pin.fill(0);
		throw new Error("Invalid private owner PIN file format");
	}
	const digits = Uint8Array.from(pin.subarray(0, 6));
	pin.fill(0);
	return { pin: digits, prompt: prompt.toString("base64") };
}
