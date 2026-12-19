import { timingSafeEqual } from "node:crypto";

// A fresh instance belongs to one sideband connection. It never leaves the call process.
export class OwnerKeypad {
	private readonly entered = new Uint8Array(6);
	private index = 0;
	private readonly keys = new Set<string>();
	private ended = false;

	constructor(private readonly expected: Uint8Array) {}

	press(id: string, key: string): "waiting" | "verified" | "denied" {
		if (this.ended) return "denied";
		if (this.keys.has(id)) return "waiting";
		this.keys.add(id);
		if (key === "#" && this.index === this.entered.length) {
			const match = timingSafeEqual(this.entered, this.expected);
			this.clear();
			return match ? "verified" : "denied";
		}
		if (!/^[0-9]$/.test(key) || this.index >= this.entered.length) {
			this.clear();
			return "denied";
		}
		this.entered[this.index++] = key.charCodeAt(0);
		return "waiting";
	}

	clear() {
		this.ended = true;
		this.entered.fill(0);
		this.keys.clear();
	}
}
