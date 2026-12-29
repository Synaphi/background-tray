/*
 * Optional debug log. Off by default; while it is off nothing is recorded and no timer runs.
 *
 * - Lives in this device's localStorage (per vault), never in the vault: no sync churn, and turning
 *   it on for one PC does not turn it on for the others. It must outlive the process, because the
 *   bugs worth logging are the ones around quitting and relaunching.
 * - Never records the vault name, note titles or file paths, and never sends anything anywhere.
 */

const STORAGE_KEY = "background-tray-debug-log";
const MAX_LINES = 200;
const MAX_LINE_LENGTH = 240;
const FILE_NAME =
	/\.(md|canvas|base|txt|json|js|pdf|png|ico|icns|jpe?g|gif|svg|webp|bmp)\b/i;

export interface LogStore {
	load(key: string): unknown;
	save(key: string, value: string[] | null): void;
}

export class DebugLog {
	// null = off. The stored value works the same way: an array means the log is on.
	private lines: string[] | null = null;

	constructor(
		private store: LogStore,
		// Strings that must never reach the log (the vault name).
		private secrets: () => string[]
	) {
		try {
			const saved = store.load(STORAGE_KEY);
			if (Array.isArray(saved))
				this.lines = saved.filter((l): l is string => typeof l === "string");
		} catch {
			/* storage unreachable → stay off */
		}
	}

	get enabled(): boolean {
		return this.lines !== null;
	}

	// Turning the log off deletes it.
	setEnabled(on: boolean) {
		if (on === this.enabled) return;
		this.lines = on ? [] : null;
		this.persist();
	}

	add(message: string) {
		if (!this.lines) return;
		this.lines.push(
			`${new Date().toISOString()} ${message}`.slice(0, MAX_LINE_LENGTH)
		);
		if (this.lines.length > MAX_LINES)
			this.lines.splice(0, this.lines.length - MAX_LINES);
		this.persist();
	}

	error(where: string, e: unknown) {
		if (!this.lines) return;
		this.add(`error: ${where}: ${this.describe(e)}`);
	}

	text(header: string[]): string {
		return [...header, "", ...(this.lines ?? [])].join("\n");
	}

	// First line only (remote errors append a stack full of paths), and nothing at all if what is
	// left could still name a file or the vault.
	private describe(e: unknown): string {
		let name = "Error";
		let message = "";
		try {
			// Built-in names only: a custom name could say anything.
			if (e instanceof Error && /^(Eval|Range|Reference|Syntax|Type|URI)Error$/.test(e.name))
				name = e.name;
			message = String((e as { message?: unknown })?.message ?? e);
		} catch {
			/* unprintable error → the name is enough */
		}
		message = message.split(/[\r\n]/)[0].trim();
		const lower = message.toLowerCase();
		const unsafe =
			/[\\/]/.test(message) ||
			FILE_NAME.test(message) ||
			this.secrets().some((s) => s && lower.includes(s.toLowerCase()));
		return `${name}: ${unsafe ? "(details left out: they may contain a path or the vault name)" : message}`;
	}

	private persist() {
		try {
			this.store.save(STORAGE_KEY, this.lines);
		} catch {
			/* storage full or unreachable → keep the in-memory copy */
		}
	}
}

const TICK_MS = 60_000;
const PROBE_MS = 1_000;
// Once-a-minute throttling alone stretches a check to 3 minutes; only longer gaps are real pauses.
const PAUSE_MS = 5 * TICK_MS;
const SLOW_PROBE_MS = 5_000;

/*
 * While the window is hidden, checks once a minute whether this window still gets to run: how long
 * since the last check (the PC slept, or the window was frozen) and how long a 1-second timer
 * really takes (Chromium slows down the timers of hidden windows). Background sync depends on both.
 * Runs only while the debug log is on, and logs only the first slowdown and each new longest pause.
 */
export class HiddenWindowMonitor {
	private timer: ReturnType<typeof setTimeout> | null = null;
	private hiddenAt = 0;
	private lastTick = 0;
	private longestPause = 0;
	private slowestProbe = 0;

	constructor(private log: DebugLog) {}

	get active(): boolean {
		return this.timer !== null;
	}

	start() {
		if (!this.log.enabled || this.timer) return;
		this.hiddenAt = this.lastTick = Date.now();
		this.longestPause = this.slowestProbe = 0;
		this.schedule();
	}

	// Returns a one-line summary of the time spent hidden, or "" when it was not watching.
	stop(): string {
		if (!this.timer) return "";
		clearTimeout(this.timer);
		this.timer = null;
		const now = Date.now();
		this.longestPause = Math.max(this.longestPause, now - this.lastTick);
		const parts = [`hidden for ${seconds(now - this.hiddenAt)}`];
		if (this.longestPause > PAUSE_MS)
			parts.push(`longest pause ${seconds(this.longestPause)}`);
		if (this.slowestProbe)
			parts.push(`slowest 1 s timer ${seconds(this.slowestProbe)}`);
		return parts.join(", ");
	}

	private schedule() {
		this.timer = setTimeout(() => {
			const now = Date.now();
			const pause = now - this.lastTick;
			this.lastTick = now;
			if (pause > PAUSE_MS && pause > this.longestPause)
				this.log.add(
					`no activity for ${seconds(pause)} while hidden (PC asleep or window suspended)`
				);
			this.longestPause = Math.max(this.longestPause, pause);
			this.timer = setTimeout(() => {
				const took = Date.now() - now;
				if (took > SLOW_PROBE_MS && this.slowestProbe <= SLOW_PROBE_MS)
					this.log.add(
						`timers are slowed down while hidden: a 1 s timer took ${seconds(took)}`
					);
				this.slowestProbe = Math.max(this.slowestProbe, took);
				this.schedule();
			}, PROBE_MS);
		}, TICK_MS);
	}
}

function seconds(ms: number): string {
	return `${Math.round(ms / 100) / 10} s`;
}
