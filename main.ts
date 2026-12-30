import { App, Notice, Plugin, PluginSettingTab, Setting } from "obsidian";
import { resolve } from "node:path";

/*
 * Background Tray — keep Obsidian running in the system tray instead of quitting.
 * Single purpose by design. Design notes live in the project docs (00. OVERVIEW / 01. Spec).
 */

// Last-resort fallback icon (16x16 PNG). Normally app.getFileIcon gives us the real Obsidian icon.
const DEFAULT_TRAY_ICON =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR42mOosXr7nxLMMGrAqAGjBgwXAwBGOKIfCm+pOwAAAABJRU5ErkJggg==";

// ── Minimal types for the Electron main-process API reached from the renderer ──
// Declaring only the members we actually use keeps the unsafe-access lint rules quiet.
interface ElectronEvent {
	preventDefault(): void;
	returnValue?: boolean;
}

type ElectronListener = (...args: never[]) => void;

interface NativeImageLike {
	isEmpty(): boolean;
}

interface ElectronWindow {
	id: number;
	hide(): void;
	show(): void;
	showInactive(): void;
	focus(): void;
	restore(): void;
	close(): void;
	destroy(): void;
	isVisible(): boolean;
	isMinimized(): boolean;
	isDestroyed(): boolean;
	isResizable(): boolean;
	setSkipTaskbar(skip: boolean): void;
	isFocusable?(): boolean;
	setFocusable?(focusable: boolean): void;
	on(event: "close", listener: (e: ElectronEvent) => void): void;
	on(event: "ready-to-show" | "show", listener: () => void): void;
	removeListener(event: string, listener: ElectronListener): void;
}

interface ElectronTray {
	setToolTip(tooltip: string): void;
	setContextMenu(menu: unknown): void;
	on(event: "click", listener: () => void): void;
	destroy(): void;
}

interface MenuItemTemplate {
	label?: string;
	type?: string;
	enabled?: boolean;
	click?: () => void;
}

interface ElectronApp {
	prependListener(event: "second-instance", listener: () => void): void;
	on(
		event: "browser-window-created",
		listener: (e: ElectronEvent, w: ElectronWindow) => void
	): void;
	removeListener(event: string, listener: ElectronListener): void;
	emit(event: string): boolean;
	quit(): void;
	relaunch(): void;
	exit(code: number): void;
	getFileIcon(
		path: string,
		options: { size: string }
	): Promise<NativeImageLike>;
	commandLine?: {
		hasSwitch(name: string): boolean;
		appendSwitch(name: string, value?: string): void;
	};
	dock?: { show?: () => void };
}

interface ElectronRemote {
	app: ElectronApp;
	BrowserWindow?: { getAllWindows(): ElectronWindow[] };
	getCurrentWindow(): ElectronWindow;
	// The main-process object — used to read the launch arguments (start-hidden flag).
	process?: { argv: string[] };
	Tray: new (icon: NativeImageLike) => ElectronTray;
	Menu: { buildFromTemplate(template: MenuItemTemplate[]): unknown };
	nativeImage: {
		createFromPath(path: string): NativeImageLike;
		createFromDataURL(dataUrl: string): NativeImageLike;
	};
}

interface BackgroundTraySettings {
	runInBackground: boolean;
	createTrayIcon: boolean;
	focusOnRelaunch: boolean;
	// Launch hidden when Obsidian was started with --hidden (or a custom flag). Lets an
	// autostart entry boot Obsidian straight into the tray with no window flash.
	startHidden: boolean;
	startHiddenFlag: string;
	trayIconPath: string;
	trayTooltip: string;
}

const DEFAULT_SETTINGS: BackgroundTraySettings = {
	runInBackground: true,
	createTrayIcon: true,
	focusOnRelaunch: true,
	startHidden: true,
	startHiddenFlag: "--hidden",
	trayIconPath: "",
	trayTooltip: "{{vault}} — Obsidian",
};

// Reach the Electron main-process module from the renderer. The path differs between builds,
// so fall back; going through window.require avoids the static-import lint rules.
function getRemote(): ElectronRemote | null {
	if (typeof window === "undefined") return null;
	const electronRequire = (
		window as unknown as { require?: (id: string) => unknown }
	).require;
	if (typeof electronRequire !== "function") return null;
	try {
		return electronRequire("@electron/remote") as ElectronRemote;
	} catch {
		/* @electron/remote unavailable → try the legacy path */
	}
	try {
		const legacy = electronRequire("electron") as {
			remote?: ElectronRemote;
		};
		return legacy.remote ?? null;
	} catch {
		/* Electron is not reachable */
	}
	return null;
}

export default class BackgroundTrayPlugin extends Plugin {
	settings!: BackgroundTraySettings;

	private remote: ElectronRemote | null = null;
	private win: ElectronWindow | null = null;
	private tray: ElectronTray | null = null;
	private trayGeneration = 0;
	private closeRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
	private closeHandler: ((e: ElectronEvent) => void) | null = null;
	private beforeUnloadHandler: ((e: BeforeUnloadEvent) => void) | null = null;
	private secondInstanceHandler: (() => void) | null = null;
	private windowCreatedHandler:
		| ((event: ElectronEvent, w: ElectronWindow) => void)
		| null = null;
	private lastRelaunchAt = 0;
	private reallyQuitting = false;
	// Vault pickers we hid on relaunch (never closed, see registerSingleInstance). They must go
	// away before the main window does, or Obsidian never reaches window-all-closed (issue #3).
	private hiddenPickers: ElectronWindow[] = [];
	// Secondary windows of this vault (pop-out tabs, the Settings window) that we hid together
	// with the main window, to bring back on show (issue #3 follow-up).
	private hiddenSecondaries: ElectronWindow[] = [];
	// DOM windows opened from this vault via window.open — that is how Obsidian creates every
	// pop-out and the Settings window. Tracked so hide/show can treat the vault as one unit.
	private openedWindows = new Set<Window>();
	private originalWindowOpen: typeof window.open | null = null;
	private windowOpenWrapper: typeof window.open | null = null;
	// Start-hidden: set while Obsidian was launched with the flag and the window has not been
	// asked for yet. Guards against the compositor/Electron showing the window again.
	private startHiddenPending = false;
	private startHiddenShowGuard: (() => void) | null = null;
	// Grace timer that releases the start-hidden guard if nothing asks for the window.
	private startHiddenTimer: number | null = null;
	// Focusable state to put back when the window is first shown (undefined = untouched).
	private startHiddenWasFocusable: boolean | undefined = undefined;

	async onload() {
		await this.loadSettings();

		this.remote = getRemote();
		if (!this.remote) {
			new Notice(
				"Background Tray: cannot reach Electron — the tray is unavailable in this build."
			);
			// Never crash the app: expose the settings tab only, with the features off.
			this.addSettingTab(new BackgroundTraySettingTab(this.app, this));
			return;
		}

		try {
			this.win = this.remote.getCurrentWindow();
		} catch (e) {
			console.error("Background Tray: getCurrentWindow failed", e);
			this.win = null;
		}

		// ★ Start hidden: swallow the show requests Electron makes while the window is still
		// coming up, BEFORE the first await below. Doing it here (synchronously, right after we
		// have the window) is what removes the visible flash — a hide() after an await lands a
		// frame too late and the window is already on screen.
		const startHidden = this.settings.createTrayIcon && this.isStartHiddenRequested();
		if (startHidden) this.applyStartHidden();

		// ★ Closing is intercepted at two layers:
		//   (1) beforeunload (a renderer event) — the primary veto, reliable on Electron 39.
		//   (2) window.on("close") (remote) — a fallback. On Electron 39 with @electron/remote
		//       preventDefault is ignored (measured; 01. Spec §3.1/§3.3), so beforeunload does the work.
		this.registerBeforeUnload();
		this.registerCloseInterception();
		// Restore the existing window when relaunched while hidden (and suppress the vault picker).
		this.registerSingleInstance();
		// Know about the pop-out / Settings windows this vault opens, so hiding hides them too.
		this.patchWindowOpen();

		if (this.settings.createTrayIcon) await this.createTray();

		// Start hidden was applied above; if the tray icon could not be created there is no way
		// back, so restore and show the window instead of leaving an invisible process.
		if (startHidden && !this.tray) this.showWindow();

		// In some environments app.vault.getName() is still empty during onload → resolve the vault
		// name again once the layout is ready and re-apply the tray labels.
		this.app.workspace?.onLayoutReady?.(() => this.refreshTrayLabels());

		this.addCommand({
			id: "toggle-window",
			name: "Show / Hide window",
			callback: () => this.toggleWindow(),
		});
		this.addCommand({
			id: "show-window",
			name: "Show window",
			callback: () => this.showWindow(),
		});
		this.addCommand({
			id: "hide-window",
			name: "Hide window",
			callback: () => this.hideWindow(),
		});

		this.addSettingTab(new BackgroundTraySettingTab(this.app, this));
	}

	onunload() {
		if (this.closeRecoveryTimer) clearTimeout(this.closeRecoveryTimer);
		// Stop forcing the window hidden, or disabling the plugin would leave it invisible.
		this.releaseStartHiddenGuard();
		// Cleanup checklist from 01. Spec §3.4 — turning the plugin off restores everything.
		this.removeBeforeUnload();
		this.removeCloseInterception();
		this.removeSingleInstance();
		this.unpatchWindowOpen();
		this.destroyHiddenPickers();
		// Never leave a pop-out invisible with no way to get it back.
		this.restoreSecondaries();
		this.destroyTray();
		try {
			this.win?.setSkipTaskbar(false);
		} catch {
			/* window unreachable */
		}
		try {
			// (macOS) restore the dock icon
			this.remote?.app?.dock?.show?.();
		} catch {
			/* no dock */
		}
		this.win = null;
		this.remote = null;
	}

	// ── Close interception ① beforeunload (primary path) ─────────────────
	// A renderer-native event, so the close can be cancelled synchronously with no remote round trip.
	private registerBeforeUnload() {
		if (typeof window === "undefined") return;
		this.removeBeforeUnload(); // guard against duplicate registration
		this.beforeUnloadHandler = (e: BeforeUnloadEvent) => {
			if (this.settings.runInBackground && !this.reallyQuitting) {
				e.preventDefault();
				// Electron: cancel the close (returnValue is a deprecated type → cast around it)
				(e as { returnValue: boolean }).returnValue = false;
				// ★ Stop Obsidian's own quit hook (window.onbeforeunload) from running: it treats
				// any close of the main window as a quit, fires workspace "quit" and CLOSES every
				// pop-out and the Settings window — which is why they never came back after a hide.
				// We are hiding, not quitting; that hook still runs on a real quit (reallyQuitting).
				e.stopImmediatePropagation();
				this.hideWindow(); // hide to the tray
			}
		};
		// capture: fires before Obsidian's (bubble-phase) onbeforeunload, so the veto above wins.
		window.addEventListener("beforeunload", this.beforeUnloadHandler, {
			capture: true,
		});
	}

	private removeBeforeUnload() {
		if (typeof window !== "undefined" && this.beforeUnloadHandler) {
			window.removeEventListener(
				"beforeunload",
				this.beforeUnloadHandler,
				{ capture: true }
			);
		}
		this.beforeUnloadHandler = null;
	}

	// ── Secondary windows (pop-outs, Settings) ──────────────────────
	// Obsidian opens every pop-out tab and the Settings window through window.open(). Wrapping
	// it lets hide/show treat the whole vault as one unit. Restored on unload.
	private patchWindowOpen() {
		if (typeof window === "undefined" || this.windowOpenWrapper) return;
		const original = window.open;
		if (typeof original !== "function") return;
		const opened = this.openedWindows;
		const wrapper = function (
			this: unknown,
			...args: Parameters<typeof window.open>
		): ReturnType<typeof window.open> {
			const w = original.apply(window, args);
			if (w) opened.add(w);
			return w;
		};
		this.originalWindowOpen = original;
		this.windowOpenWrapper = wrapper;
		window.open = wrapper;
	}

	private unpatchWindowOpen() {
		if (typeof window !== "undefined" && this.windowOpenWrapper) {
			// Only put the original back if nobody wrapped window.open after us.
			if (window.open === this.windowOpenWrapper && this.originalWindowOpen)
				window.open = this.originalWindowOpen;
		}
		this.windowOpenWrapper = null;
		this.originalWindowOpen = null;
		this.openedWindows.clear();
	}

	// The BrowserWindow behind a DOM window: Obsidian sets `electronWindow` on each of its
	// windows; fall back to that window's own @electron/remote.
	private electronWindowOf(w: Window): ElectronWindow | null {
		try {
			const tagged = (w as unknown as { electronWindow?: ElectronWindow })
				.electronWindow;
			if (tagged) return tagged;
		} catch {
			/* cross-window access failed */
		}
		try {
			const req = (w as unknown as { require?: (id: string) => unknown })
				.require;
			if (typeof req === "function") {
				const r = req("@electron/remote") as ElectronRemote;
				return r.getCurrentWindow();
			}
		} catch {
			/* no remote in that window */
		}
		return null;
	}

	// Every live secondary window of this vault: what we saw window.open() create, plus what
	// Obsidian already had (pop-outs restored with the layout, the Settings window) in case the
	// plugin was enabled after they were opened. Never another vault's windows.
	private collectSecondaryWindows(): ElectronWindow[] {
		const doms = new Set<Window>();
		for (const w of this.openedWindows) {
			let closed = true;
			try {
				closed = w.closed;
			} catch {
				/* unreachable → drop it */
			}
			if (closed) this.openedWindows.delete(w);
			else doms.add(w);
		}
		try {
			const ws = this.app.workspace as unknown as {
				floatingSplit?: { children?: { win?: Window }[] };
			};
			for (const child of ws.floatingSplit?.children ?? []) {
				if (child?.win && !child.win.closed) doms.add(child.win);
			}
		} catch {
			/* private API changed → rely on tracking */
		}
		try {
			const setting = (
				this.app as unknown as {
					setting?: { popout?: { win?: Window } | null };
				}
			).setting;
			const w = setting?.popout?.win;
			if (w && !w.closed) doms.add(w);
		} catch {
			/* private API changed → rely on tracking */
		}

		let myId = -1;
		try {
			myId = this.win?.id ?? -1;
		} catch {
			/* id unreachable */
		}
		const out: ElectronWindow[] = [];
		const seen = new Set<number>();
		for (const d of doms) {
			const bw = this.electronWindowOf(d);
			if (!bw) continue;
			try {
				if (bw.isDestroyed()) continue;
				const id = bw.id;
				if (id === myId || seen.has(id)) continue;
				seen.add(id);
				out.push(bw);
			} catch {
				/* window gone */
			}
		}
		return out;
	}

	// Hide the visible secondary windows and remember them for showWindow().
	private hideSecondaries() {
		for (const bw of this.collectSecondaryWindows()) {
			try {
				if (!bw.isVisible()) continue;
				bw.hide();
				this.hiddenSecondaries.push(bw);
			} catch {
				/* window gone */
			}
		}
	}

	// Bring back what hideSecondaries() hid. Without focus: the main window is focused last.
	private restoreSecondaries() {
		const list = this.hiddenSecondaries;
		this.hiddenSecondaries = [];
		for (const bw of list) {
			try {
				if (bw.isDestroyed()) continue;
				if (typeof bw.showInactive === "function") bw.showInactive();
				else bw.show();
			} catch {
				/* window gone */
			}
		}
	}

	// ── Close interception ② window.on("close") (fallback) ───────────────
	private registerCloseInterception() {
		const win = this.win;
		if (!win) return;
		this.removeCloseInterception(); // guard against duplicate registration
		this.closeHandler = (e: ElectronEvent) => {
			if (this.settings.runInBackground && !this.reallyQuitting) {
				e.preventDefault();
				this.hideWindow();
				return;
			}
			// The window is really going away: a hidden picker left behind would keep the
			// process alive with no window and no tray.
			this.destroyHiddenPickers();
		};
		try {
			win.on("close", this.closeHandler);
		} catch (e) {
			console.error("Background Tray: failed to register the close listener", e);
			this.closeHandler = null;
		}
	}

	private removeCloseInterception() {
		if (this.win && this.closeHandler) {
			try {
				this.win.removeListener("close", this.closeHandler);
			} catch {
				/* already removed */
			}
		}
		this.closeHandler = null;
	}

	// ── Single-instance focus ─────────────────────────────
	// Relaunching Obsidian while it is hidden in the tray makes Obsidian open a fresh vault
	// picker from second-instance (measured). We restore the existing window instead and
	// neutralise that picker, so it behaves like "bring the existing window back". (Spec §4.6)
	private registerSingleInstance() {
		const remote = this.remote;
		const win = this.win;
		if (!remote || !win) return;
		const app = remote.app;
		if (typeof app.prependListener !== "function") return;
		this.removeSingleInstance(); // guard against duplicate registration

		let myId = -1;
		try {
			myId = win.id;
		} catch {
			/* id unreachable */
		}

		this.secondInstanceHandler = () => {
			if (!this.settings.focusOnRelaunch) return;
			this.lastRelaunchAt = Date.now();
			this.showWindow();
		};
		this.windowCreatedHandler = (
			_event: ElectronEvent,
			w: ElectronWindow
		) => {
			if (!this.settings.focusOnRelaunch) return;
			let id = -1;
			try {
				id = w.id;
			} catch {
				/* id unreachable */
			}
			if (id === myId) return; // never touch our own window
			// A window created right after second-instance (a short window) = the vault picker.
			if (
				this.lastRelaunchAt > 0 &&
				Date.now() - this.lastRelaunchAt < 4000
			) {
				// Obsidian builds the picker with resizable:false; vault windows and pop-outs are
				// resizable. A relaunch via an obsidian:// link can open another vault in that same
				// window of time — leave anything resizable alone.
				let resizable = true;
				try {
					resizable = w.isResizable();
				} catch {
					/* unknown → treat as a vault window */
				}
				if (resizable) return;
				// ★ Avoids both the flicker and the quit regression:
				//   - Hide the picker every time it tries to appear (ready-to-show/show) so it never paints.
				//   - Never close it. On Obsidian 1.12 / Electron 39, closing the picker can trigger the
				//     window-all-closed quit path even when a hidden main window exists.
				//   - Drop it from the taskbar instead and bring only the existing window forward.
				const hidePicker = () => {
					try {
						if (!w.isDestroyed()) w.hide();
					} catch {
						/* ignore hide failure */
					}
					try {
						if (!w.isDestroyed()) w.setSkipTaskbar(true);
					} catch {
						/* unsupported on some platforms/windows */
					}
				};
				try {
					w.on("ready-to-show", hidePicker);
				} catch {
					/* event unsupported */
				}
				try {
					w.on("show", hidePicker);
				} catch {
					/* event unsupported */
				}
				this.hiddenPickers.push(w);
				window.setTimeout(hidePicker, 0);
				window.setTimeout(() => {
					try {
						const win = this.win;
						if (!this.remote || !win || win.isDestroyed()) return;
						hidePicker();
						this.showWindow();
					} catch {
						/* ignore restore failure */
					}
				}, 150);
			}
		};
		try {
			// prepend so the existing window is restored first.
			app.prependListener("second-instance", this.secondInstanceHandler);
			app.on("browser-window-created", this.windowCreatedHandler);
		} catch (e) {
			console.error("Background Tray: failed to register single-instance handling", e);
		}
	}

	private removeSingleInstance() {
		const app = this.remote?.app;
		if (app) {
			try {
				if (this.secondInstanceHandler)
					app.removeListener(
						"second-instance",
						this.secondInstanceHandler
					);
			} catch {
				/* already removed */
			}
			try {
				if (this.windowCreatedHandler)
					app.removeListener(
						"browser-window-created",
						this.windowCreatedHandler
					);
			} catch {
				/* already removed */
			}
		}
		this.secondInstanceHandler = null;
		this.windowCreatedHandler = null;
	}

	// Destroy (not close) the pickers we kept hidden. destroy() skips the close/beforeunload
	// round trip; Obsidian's own picker "closed" handler only clears its reference.
	destroyHiddenPickers() {
		for (const w of this.hiddenPickers) {
			try {
				if (!w.isDestroyed()) w.destroy();
			} catch {
				/* already gone */
			}
		}
		this.hiddenPickers = [];
	}

	// ── Tray ──────────────────────────────────────
	private async createTray() {
		const remote = this.remote;
		if (!remote) return;
		this.destroyTray(); // guard against duplicates
		const generation = this.trayGeneration;
		try {
			const { Tray, Menu } = remote;
			const icon = await this.resolveTrayIcon(remote);
			if (generation !== this.trayGeneration) return;

			const tray = new Tray(icon);
			this.tray = tray;
			this.applyTrayLabels(tray, Menu);
			tray.on("click", () => this.toggleWindow());
		} catch (e) {
			console.error("Background Tray: failed to create the tray icon", e);
			new Notice("Background Tray: failed to create the tray icon.");
			this.tray = null;
		}
	}

	// Tray icon: custom path → the real Obsidian app icon → fallback.
	private async resolveTrayIcon(
		remote: ElectronRemote
	): Promise<NativeImageLike> {
		const { nativeImage, app } = remote;
		// 1) user-supplied path
		if (this.settings.trayIconPath) {
			try {
				const c = nativeImage.createFromPath(
					this.settings.trayIconPath
				);
				if (!c.isEmpty()) return c;
			} catch {
				/* invalid path → next candidate */
			}
		}
		// 2) On macOS, the executable itself has a generic "exec" file icon.
		// Ask Finder for the enclosing .app bundle icon instead.
		if (process.platform === "darwin") {
			const bundlePath = resolve(process.execPath, "../../..");
			if (bundlePath.endsWith(".app")) {
				try {
					const img = await app.getFileIcon(bundlePath, { size: "normal" });
					if (!img.isEmpty()) return img;
				} catch {
					/* bundle unavailable → next candidate */
				}
			}
		}
		// 3) other platforms, or a macOS bundle lookup failure.
		try {
			const img = await app.getFileIcon(process.execPath, {
				size: "normal",
			});
			if (!img.isEmpty()) return img;
		} catch {
			/* extraction failed → fallback */
		}
		// 4) last-resort fallback
		return nativeImage.createFromDataURL(DEFAULT_TRAY_ICON);
	}

	private destroyTray() {
		this.trayGeneration++;
		if (this.tray) {
			try {
				this.tray.destroy();
			} catch {
				/* already destroyed */
			}
		}
		this.tray = null;
	}

	// Show the current vault in the tooltip and the right-click menu. With one tray icon per
	// vault open, this is what makes the icons tellable apart. (91 #22)
	private applyTrayLabels(
		tray: ElectronTray,
		Menu: ElectronRemote["Menu"]
	) {
		const vault = this.resolveVaultName();
		try {
			tray.setToolTip(this.renderTooltip(vault));
		} catch (e) {
			console.error("Background Tray: failed to set the tooltip", e);
		}
		try {
			tray.setContextMenu(
				Menu.buildFromTemplate([
					// Disabled header — not clickable, it just says which vault this icon belongs to.
					{ label: vault, enabled: false },
					{ type: "separator" },
					{ label: "Show / Hide", click: () => this.toggleWindow() },
					{ type: "separator" },
					{
						label: "Relaunch Obsidian",
						click: () => this.relaunch(),
					},
					{
						label: "Quit completely",
						click: () => this.quitCompletely(),
					},
				])
			);
		} catch (e) {
			console.error("Background Tray: failed to set the context menu", e);
		}
	}

	// Resolve the vault name through several routes: app.vault.getName() returns an empty string
	// in some environments, which is why every tray tooltip looked identical up to 1.0.7.
	resolveVaultName(): string {
		try {
			const name = this.app.vault.getName();
			if (name && name.trim()) return name.trim();
		} catch {
			/* API unreachable → next candidate */
		}
		// last segment of the vault folder path
		try {
			const adapter = this.app.vault.adapter as unknown as {
				getBasePath?: () => string;
				basePath?: string;
			};
			const base = adapter?.getBasePath?.() ?? adapter?.basePath;
			if (base) {
				// Normalise separators to "/" — the last segment is the vault folder name.
				const seg = base
					.split("\\")
					.join("/")
					.split("/")
					.filter((part) => part.trim())
					.pop();
				if (seg && seg.trim()) return seg.trim();
			}
		} catch {
			/* adapter unreachable → next candidate */
		}
		// Window title "<note> - <vault> - Obsidian v1.x" → second-to-last segment
		try {
			const parts = document.title.split(" - ");
			if (parts.length >= 2) {
				const cand = parts[parts.length - 2]?.trim();
				if (cand) return cand;
			}
		} catch {
			/* document unreachable → final fallback */
		}
		return "Obsidian";
	}

	private renderTooltip(vault = this.resolveVaultName()): string {
		const template =
			this.settings.trayTooltip?.trim() || DEFAULT_SETTINGS.trayTooltip;
		const text = template.replace(/\{\{vault\}\}/g, vault).trim();
		// If the template renders empty, keep at least the vault name. Win32 szTip caps at 127 chars.
		return (text || vault).slice(0, 127);
	}

	// ── Window actions ───────────────────────────────
	// ── Start hidden ─────────────────────────────────
	private static readonly START_HIDDEN_DONE_SWITCH =
		"background-tray-start-hidden-done";
	private static readonly START_HIDDEN_CONSUMED_KEY =
		"__backgroundTrayStartHiddenConsumed";

	private isStartHiddenConsumed(): boolean {
		try {
			const cmdLine = this.remote?.app?.commandLine;
			if (cmdLine && typeof cmdLine.hasSwitch === "function") {
				return cmdLine.hasSwitch(BackgroundTrayPlugin.START_HIDDEN_DONE_SWITCH);
			}
		} catch {
			/* commandLine unreachable → fall back to globalThis */
		}
		try {
			return (
				(globalThis as unknown as Record<string, unknown>)[
					BackgroundTrayPlugin.START_HIDDEN_CONSUMED_KEY
				] === true
			);
		} catch {
			return false;
		}
	}

	private markStartHiddenConsumed(): void {
		try {
			const cmdLine = this.remote?.app?.commandLine;
			if (cmdLine && typeof cmdLine.appendSwitch === "function") {
				cmdLine.appendSwitch(BackgroundTrayPlugin.START_HIDDEN_DONE_SWITCH);
				return;
			}
		} catch {
			/* commandLine unreachable → fall back to globalThis */
		}
		try {
			(globalThis as unknown as Record<string, unknown>)[
				BackgroundTrayPlugin.START_HIDDEN_CONSUMED_KEY
			] = true;
		} catch {
			/* ignore */
		}
	}

	// Launched with the flag (e.g. --hidden from an autostart entry)? Then boot into the tray.
	// Only applies once per Obsidian launch so re-enabling the plugin or opening another vault
	// will not hide the window again. The consumed mark is set when the guard is released so
	// multiple vaults restored together at startup all hide.
	private isStartHiddenRequested(): boolean {
		if (!this.settings.startHidden) return false;
		if (this.isStartHiddenConsumed()) return false;
		const flag = (this.settings.startHiddenFlag || "--hidden").trim();
		if (!flag) return false;
		let argv: string[] = [];
		try {
			argv = this.remote?.process?.argv ?? [];
		} catch {
			/* process unreachable → no flag, behave normally */
		}
		// Fallback for builds where the main-process process object is not exposed.
		if (argv.length === 0) {
			try {
				const proc = (
					window as unknown as {
						require?: (id: string) => { argv?: string[] };
					}
				).require?.("node:process");
				argv = proc?.argv ?? [];
			} catch {
				/* no node integration in the renderer */
			}
		}
		if (!Array.isArray(argv)) return false;
		return argv.includes(flag);
	}

	// Hide the window as early as possible and keep it hidden until the user asks for it
	// (tray click, command, second launch). Because a renderer plugin cannot patch main-process
	// BrowserWindow.show() through @electron/remote (overriding win.show only mutates the
	// renderer's proxy wrapper), we hide immediately, drop it from the taskbar, make it
	// unfocusable, and listen for main-process ready-to-show / show events to re-hide it.
	private applyStartHidden() {
		const win = this.win;
		if (!win) return;
		this.startHiddenPending = true;

		const hide = () => {
			if (!this.startHiddenPending) return;
			try {
				if (!this.win || this.win.isDestroyed()) return;
				// Unconditional: isVisible() can still report false while Electron has already
				// queued the map, and skipping the hide there is what let the window appear.
				this.win.hide();
			} catch {
				/* ignore hide failure */
			}
		};

		hide();
		// Also drop it from the taskbar so a frame that slips through does not look like a real
		// window, and make it unfocusable so the compositor cannot steal focus while Electron
		// finishes setting the window up. Both restored by releaseStartHiddenGuard().
		try {
			win.setSkipTaskbar(true);
		} catch {
			/* unsupported on some platforms */
		}
		try {
			this.startHiddenWasFocusable = win.isFocusable?.() ?? true;
			win.setFocusable?.(false);
		} catch {
			/* unsupported on some platforms */
		}

		this.startHiddenShowGuard = hide;
		try {
			win.on("ready-to-show", this.startHiddenShowGuard);
			win.on("show", this.startHiddenShowGuard);
		} catch (e) {
			console.error("Background Tray: failed to guard the start-hidden window", e);
			this.startHiddenShowGuard = null;
		}
		// A slow machine can paint well after onload; stop guarding and release the timer.
		if (this.startHiddenTimer) clearTimeout(this.startHiddenTimer);
		this.startHiddenTimer = window.setTimeout(
			() => this.releaseStartHiddenGuard(),
			10000
		);
	}

	// The user asked for the window (or the grace period expired): stop forcing it hidden.
	private releaseStartHiddenGuard() {
		if (
			!this.startHiddenPending &&
			!this.startHiddenTimer &&
			!this.startHiddenShowGuard &&
			this.startHiddenWasFocusable === undefined
		) {
			return;
		}
		// Mark once the first guard releases so vaults restored together at startup all hide,
		// while any vault opened afterwards stays visible.
		this.markStartHiddenConsumed();
		this.startHiddenPending = false;
		if (this.startHiddenTimer) {
			clearTimeout(this.startHiddenTimer);
			this.startHiddenTimer = null;
		}
		try {
			this.win?.setSkipTaskbar(false);
		} catch {
			/* unsupported on some platforms */
		}
		if (this.startHiddenWasFocusable !== undefined) {
			try {
				this.win?.setFocusable?.(this.startHiddenWasFocusable);
			} catch {
				/* unsupported on some platforms */
			}
			this.startHiddenWasFocusable = undefined;
		}
		const guard = this.startHiddenShowGuard;
		if (!guard) return;
		try {
			this.win?.removeListener("show", guard as unknown as ElectronListener);
		} catch {
			/* already gone */
		}
		try {
			this.win?.removeListener(
				"ready-to-show",
				guard as unknown as ElectronListener
			);
		} catch {
			/* already gone */
		}
		this.startHiddenShowGuard = null;
	}

	toggleWindow() {
		const win = this.win;
		if (!win) return;
		try {
			if (win.isVisible() && !win.isMinimized()) {
				this.hideWindow();
			} else {
				this.showWindow();
			}
		} catch (e) {
			console.error("Background Tray: toggleWindow failed", e);
		}
	}

	// Show = the main window plus every secondary window that was hidden with it.
	showWindow() {
		const win = this.win;
		if (!win) return;
		this.releaseStartHiddenGuard();
		try {
			if (win.isMinimized()) win.restore();
			win.show();
		} catch {
			/* ignore restore failure */
		}
		this.restoreSecondaries();
		try {
			win.focus();
		} catch {
			/* ignore focus failure */
		}
	}

	// Hide = the whole vault: pop-outs and the Settings window go to the tray with the main window.
	hideWindow() {
		const win = this.win;
		if (!win) return;
		this.hideSecondaries();
		try {
			win.hide();
		} catch {
			/* ignore hide failure */
		}
	}

	private isLastVaultWindow(): boolean {
		const remote = this.remote;
		const win = this.win;
		if (!remote?.BrowserWindow || !win) return false;
		try {
			const mine = new Set([
				win.id,
				...this.collectSecondaryWindows().map((w) => w.id),
				...this.hiddenPickers.map((w) => w.id),
			]);
			const live = remote.BrowserWindow.getAllWindows().filter(
				(w) => !w.isDestroyed()
			);
			return live.some((w) => w.id === win.id) && live.every((w) => mine.has(w.id));
		} catch {
			// Uncertain ownership: close only this vault, never another vault.
			return false;
		}
	}

	quitCompletely() {
		this.reallyQuitting = true;
		if (this.closeRecoveryTimer) clearTimeout(this.closeRecoveryTimer);
		this.destroyTray();
		// Drop a hidden vault picker before closing. With other vaults open, close only this
		// vault; with no other windows, quit the macOS app itself rather than leaving it alive
		// without a window or tray.
		this.destroyHiddenPickers();
		try {
			if (this.win) {
				const win = this.win;
				// macOS can keep an app alive with no windows. If this is the final vault,
				// quit the app itself; otherwise close only this vault's window.
				if (this.isLastVaultWindow()) this.remote?.app.quit();
				else win.close();
				// Close can be vetoed by another plugin or beforeunload. Give an accepted
				// close time to finish before restoring a tray for a still-open vault.
				if (!win.isDestroyed()) this.closeRecoveryTimer = setTimeout(() => {
					this.closeRecoveryTimer = null;
					if (win.isDestroyed()) return;
					this.reallyQuitting = false;
					if (this.settings.createTrayIcon) void this.createTray();
				}, 5000);
			} else this.remote?.app?.quit();
		} catch (e) {
			console.error("Background Tray: quit failed", e);
			try {
				this.remote?.app?.quit();
			} catch {
				/* ignore quit failure */
			}
		}
	}

	relaunch() {
		try {
			this.reallyQuitting = true;
			const app = this.remote?.app;
			// app.exit() destroys the windows one by one without a before-quit. Obsidian's "closed"
			// handler then sees other windows still alive and marks THIS vault as not open — so
			// the relaunched Obsidian showed the vault picker instead of the vault. Two windows
			// can still be alive at that point: a hidden vault picker (drop it first) and, with
			// several vaults open, the other vaults (tell Obsidian a quit is under way, which is
			// what a real before-quit would have done).
			this.destroyHiddenPickers();
			try {
				app?.emit("before-quit");
			} catch {
				/* not reachable → single-vault relaunch still works */
			}
			app?.relaunch();
			app?.exit(0);
		} catch (e) {
			console.error("Background Tray: relaunch failed", e);
		}
	}

	async loadSettings() {
		const data = (await this.loadData()) as
			| Partial<BackgroundTraySettings>
			| null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data ?? {});
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	// Re-apply only the tooltip and menu labels (no icon re-extraction, no flicker).
	refreshTrayLabels() {
		const tray = this.tray;
		const remote = this.remote;
		if (!tray || !remote) return;
		this.applyTrayLabels(tray, remote.Menu);
	}

	// Rebuild the tray so setting changes take effect immediately
	async refreshTray() {
		this.destroyTray();
		if (this.remote && this.settings.createTrayIcon)
			await this.createTray();
	}
}

class BackgroundTraySettingTab extends PluginSettingTab {
	plugin: BackgroundTrayPlugin;

	constructor(app: App, plugin: BackgroundTrayPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName("Run in background")
			.setDesc("Closing the window (X) hides Obsidian to the tray instead of quitting.")
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.runInBackground)
					.onChange(async (v) => {
						this.plugin.settings.runInBackground = v;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Create tray icon")
			.setDesc("Add an icon to the system tray. Left-click toggles show/hide.")
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.createTrayIcon)
					.onChange(async (v) => {
						this.plugin.settings.createTrayIcon = v;
						await this.plugin.saveSettings();
						await this.plugin.refreshTray();
					})
			);

		new Setting(containerEl)
			.setName("Start hidden in the tray")
			.setDesc(
				"When Obsidian is launched with the flag below, it hides in the tray once the plugin loads. The window may appear briefly. Without the flag, it opens as usual."
			)
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.startHidden)
					.onChange(async (v) => {
						this.plugin.settings.startHidden = v;
						await this.plugin.saveSettings();
						this.display(); // the flag field is only meaningful while this is on
					})
			);

		if (this.plugin.settings.startHidden) {
			new Setting(containerEl)
				.setName("Start-hidden launch flag")
				.setDesc(
					`Command-line flag that requests a tray start (default ${DEFAULT_SETTINGS.startHiddenFlag}). Add it to the autostart entry, e.g. "obsidian ${this.plugin.settings.startHiddenFlag || DEFAULT_SETTINGS.startHiddenFlag}".`
				)
				.addText((txt) =>
					txt
						.setPlaceholder(DEFAULT_SETTINGS.startHiddenFlag)
						.setValue(this.plugin.settings.startHiddenFlag)
						.onChange(async (v) => {
							this.plugin.settings.startHiddenFlag =
								v.trim() || DEFAULT_SETTINGS.startHiddenFlag;
							await this.plugin.saveSettings();
						})
				);
		}

		new Setting(containerEl)
			.setName("Focus existing window on relaunch")
			.setDesc(
				"Relaunching Obsidian while it is hidden in the tray restores the existing window instead of opening the vault picker."
			)
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.focusOnRelaunch)
					.onChange(async (v) => {
						this.plugin.settings.focusOnRelaunch = v;
						await this.plugin.saveSettings();
						// Off: let go of any picker we hid, or Obsidian's next relaunch would
						// focus that invisible window and show nothing.
						if (!v) this.plugin.destroyHiddenPickers();
					})
			);

		new Setting(containerEl)
			.setName("Tray icon image")
			.setDesc(
				"Absolute path to a custom tray icon. Leave empty to use Obsidian's own icon (16x16 recommended)."
			)
			.addText((txt) =>
				txt
					.setPlaceholder("/path/to/icon.png")
					.setValue(this.plugin.settings.trayIconPath)
					.onChange(async (v) => {
						this.plugin.settings.trayIconPath = v.trim();
						await this.plugin.saveSettings();
						await this.plugin.refreshTray();
					})
			);

		new Setting(containerEl)
			.setName("Tray tooltip")
			.setDesc(
				`{{vault}} is replaced with the vault name. Current vault: "${this.plugin.resolveVaultName()}"`
			)
			.addText((txt) =>
				txt
					.setPlaceholder("{{vault}} — Obsidian")
					.setValue(this.plugin.settings.trayTooltip)
					.onChange(async (v) => {
						this.plugin.settings.trayTooltip = v;
						await this.plugin.saveSettings();
						this.plugin.refreshTrayLabels();
					})
			);
	}
}
