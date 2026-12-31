// Load the bundled main.js in a stub environment and exercise the core paths (no Electron runtime).
const Module = require("module");
const origLoad = Module._load;

// ── obsidian stub ──
class Plugin {
  constructor(app, manifest){ this.app=app; this.manifest=manifest; this._commands=[]; this._tabs=[]; this._data={}; }
  addCommand(c){ this._commands.push(c); return c; }
  addSettingTab(t){ this._tabs.push(t); }
  async loadData(){ return this._data; }
  async saveData(d){ this._data=d; }
}
class PluginSettingTab { constructor(app,plugin){ this.app=app; this.plugin=plugin; this.containerEl={empty(){},}; } }
class Setting { constructor(){} setName(){return this;} setDesc(){return this;} addToggle(cb){cb({setValue(){return this;},onChange(){return this;}});return this;} addButton(cb){cb({setButtonText(){return this;},onClick(){return this;}});return this;} addText(cb){cb({setPlaceholder(){return this;},setValue(){return this;},onChange(){return this;}});return this;} }
let notices=[]; class Notice { constructor(m){ notices.push(m); } }
const obsidianStub = { Plugin, PluginSettingTab, Setting, Notice, App: class {} };

// ── @electron/remote stub ──
const log = { listeners:{}, hidden:0, shown:0, focused:0, trayCreated:0, trayDestroyed:0, prevented:0, quit:0, appQuit:0, closeSeq:[], iconPaths:[], cancelClose:false, closeAttempted:false, skipTaskbar:false, skipTaskbarCalls:0, focusable:true };
const fakeWin = {
  _visible:true, _min:false,
  on(ev,fn){ (log.listeners[ev]=log.listeners[ev]||[]).push(fn); },
  removeListener(ev,fn){ log.listeners[ev]=(log.listeners[ev]||[]).filter(f=>f!==fn); },
  hide(){ this._visible=false; log.hidden++; },
  show(){ this._visible=true; log.shown++; },
  showInactive(){ this._visible=true; log.shownInactive=(log.shownInactive||0)+1; },
  focus(){ log.focused++; },
  isVisible(){ return this._visible; }, isMinimized(){ return this._min; }, restore(){ this._min=false; },
  close(){ log.quit++; log.closeAttempted=true; log.closeSeq.push("win.close"); },
  setSkipTaskbar(v){ log.skipTaskbar=v; log.skipTaskbarCalls++; },
  isFocusable(){ return log.focusable; },
  setFocusable(v){ log.focusable=v; },
  isDestroyed(){ return log.closeAttempted&&!log.cancelClose; }, id:1,
};
class Tray { constructor(i){ this.icon=i; log.trayCreated++; } setToolTip(t){ log.tooltip=t; } setContextMenu(){} on(){} destroy(){ log.trayDestroyed++; log.closeSeq.push("tray.destroy"); } }
const Menu = { buildFromTemplate(t){ log.menuTemplate=t; return {_t:t}; } };
const nativeImage = { createFromPath(){ return {isEmpty(){return true;}}; }, createFromDataURL(){ return {isEmpty(){return false;}}; }, createEmpty(){ return {}; } };
const emptyFileIcon = {isEmpty(){return true;}};
let fileIconFactory = () => emptyFileIcon;
let otherVaultPresent = true;
// Shared Electron main-process commandLine stub across simulated vault windows.
const cmdLineSwitches = new Map();
const sharedCommandLine = {
  hasSwitch(name){ return cmdLineSwitches.has(name); },
  getSwitchValue(name){ return cmdLineSwitches.get(name) ?? ""; },
  appendSwitch(name, value=""){ cmdLineSwitches.set(name, value); },
};
// What Obsidian answers to "vault-list": { vaultId: { path, ts, open } }. ts = last opened by the user.
let vaultList = {}; const ipcCalls = [];
// Registry of app (main-process) events — used to exercise the single-instance relaunch path.
const appEvents = {};
const ipcEvents = {}; // ipcMain: what Obsidian's own windows ask the main process for
const remoteStub = { getCurrentWindow(){ return fakeWin; }, Tray, Menu, nativeImage,
  ipcMain:{ on(ch,fn){ (ipcEvents[ch]=ipcEvents[ch]||[]).push(fn); }, removeListener(ch,fn){ ipcEvents[ch]=(ipcEvents[ch]||[]).filter(f=>f!==fn); } },
  BrowserWindow:{getAllWindows(){return otherVaultPresent ? [fakeWin,{id:99,isDestroyed(){return false;}}] : [fakeWin];}}, app:{
  commandLine: sharedCommandLine,
  quit(){log.quit++; log.appQuit++; this._emit("before-quit");}, relaunch(...a){ log.relaunchArgs=a; log.closeSeq.push("app.relaunch"); }, exit(){ log.closeSeq.push("app.exit"); }, dock:{show(){}},
  emit(ev){ log.closeSeq.push("emit:"+ev); return true; },
  async getFileIcon(path){ log.iconPaths.push(path); return fileIconFactory(path); },
  prependListener(ev,fn){ (appEvents[ev]=appEvents[ev]||[]).unshift(fn); },
  on(ev,fn){ (appEvents[ev]=appEvents[ev]||[]).push(fn); },
  // Like the real main process: once() drops the listener the moment the event fires, while the
  // renderer callback may only run later (callbackDelay simulates that asynchronous message).
  once(ev,fn){ const w=(...a)=>{ remoteStub.app.removeListener(ev,w); if(remoteStub.callbackDelay===undefined) fn(...a); else setTimeout(()=>fn(...a), remoteStub.callbackDelay); }; w.listener=fn; (appEvents[ev]=appEvents[ev]||[]).push(w); },
  listenerCount(ev,fn){ const l=appEvents[ev]||[]; return fn ? l.filter(f=>f===fn||f.listener===fn).length : l.length; },
  removeListener(ev,fn){ appEvents[ev]=(appEvents[ev]||[]).filter(f=>f!==fn&&f.listener!==fn); },
  _emit(ev,...args){ (appEvents[ev]||[]).slice().forEach(fn=>fn(...args)); },
} };

Module._load = function(req, parent, isMain){
  if (req === "obsidian") return obsidianStub;
  if (req === "@electron/remote") return remoteStub;
  if (req === "electron") return { remote: remoteStub, ipcRenderer: { sendSync(ch){ ipcCalls.push(ch); return ch==="vault-list" ? vaultList : null; } } };
  return origLoad.apply(this, arguments);
};

// ── global window stub ── mimics the renderer window.require / beforeunload / setTimeout.
const _winListeners = {}; const _winCapture = new Map();
// Secondary windows (pop-outs / the Settings window) are DOM windows from window.open, each tagged
// with its BrowserWindow the way Obsidian does (window.electronWindow).
const mkSecondary=(id)=>({ closed:false, electronWindow:{ id, _visible:true, hidden:0, shown:0, shownInactive:0, destroyed:false,
  hide(){ this._visible=false; this.hidden++; }, show(){ this._visible=true; this.shown++; }, showInactive(){ this._visible=true; this.shownInactive++; },
  isVisible(){ return this._visible; }, isDestroyed(){ return this.destroyed; } } });
const _origOpen = function(){ _origOpen.count=(_origOpen.count||0)+1; return mkSecondary(100+_origOpen.count); };
global.window = {
  require,
  addEventListener(ev, fn, opts){ (_winListeners[ev]=_winListeners[ev]||[]).push(fn); _winCapture.set(fn, !!(opts&&opts.capture)); },
  removeEventListener(ev, fn){ _winListeners[ev]=(_winListeners[ev]||[]).filter(f=>f!==fn); },
  setTimeout: (fn, t) => setTimeout(fn, t),
  open: _origOpen,
};

global.document = { title: "Some note - TitleVault - Obsidian v1.12.0" };

const PluginClass = require("./main.js").default || require("./main.js");
const storage = new Map(); // app.saveLocalStorage: per device, survives the plugin instance
const mkApp = (vault) => ({ loadLocalStorage(k){ const v=storage.get(k); return v===undefined?null:JSON.parse(v); }, saveLocalStorage(k,v){ if(v) storage.set(k,JSON.stringify(v)); else storage.delete(k); }, vault, workspace:{ onLayoutReady(cb){ cb(); }, floatingSplit:{ children:[] } }, setting:{ popout:null } });
const app = mkApp({ getName(){ return "TestVault"; }, adapter:{ getBasePath(){ return "C:\\Obsidian\\TestVault"; } } });
const p = new PluginClass(app, { id:"background-tray", version:"0.0.0" });

(async () => {
  let fail=0; const ok=(c,m)=>{ console.log((c?"  PASS":"  FAIL")+" — "+m); if(!c)fail++; };
  const originalExecPath=process.execPath;
  const bundleIcon={isEmpty(){return false;}};
  if(process.platform==="darwin") {
    process.execPath="/Applications/Obsidian.app/Contents/MacOS/Obsidian";
    fileIconFactory=path=>path.endsWith(".app")?bundleIcon:emptyFileIcon;
  }
  try { await p.onload(); } finally { process.execPath=originalExecPath; fileIconFactory=()=>emptyFileIcon; }
  if(process.platform==="darwin") ok(log.iconPaths.length===1 && log.iconPaths[0]==="/Applications/Obsidian.app" && p.tray.icon===bundleIcon, "macOS: the tray uses the bundle icon without falling back to the executable");
  ok(log.trayCreated===1, "creates exactly one tray");
  ok((log.listeners["close"]||[]).length===1, "registers exactly one close listener");
  ok(p._commands.length===3, "registers 3 commands (show/hide/toggle)");
  ok(p._commands.map(c=>c.id).sort().join(",")==="hide-window,show-window,toggle-window", "command ids = show/hide/toggle-window");
  // Simulate closing: runInBackground defaults to ON → preventDefault + hide
  let prevented=false; const ev={preventDefault(){prevented=true;}};
  (log.listeners["close"]||[]).forEach(fn=>fn(ev));
  ok(prevented===true, "close interception: calls preventDefault");
  ok(log.hidden===1, "hides the window on close");
  // toggle: currently hidden → show+focus
  p.toggleWindow();
  ok(log.shown===1 && log.focused===1, "toggleWindow brings the window back");
  // ── default tray tooltip ──
  ok(log.tooltip==="TestVault — Obsidian", "tray tooltip = '<vault> — Obsidian'");
  ok(log.menuTemplate[0].label==="TestVault" && log.menuTemplate[0].enabled===false, "first menu item = vault name (disabled header)");
  ok(log.menuTemplate.some(i=>i.label==="Show / Hide") && log.menuTemplate.some(i=>i.label==="Quit completely"), "existing menu items survive the added header");
  // ── single-instance relaunch, without the flicker ──
  //   Relaunching from the taskbar fires second-instance → restore the existing window and hide the vault picker at once.
  ok((appEvents["second-instance"]||[]).length===1, "registers the second-instance listener");
  ok((appEvents["browser-window-created"]||[]).length===1, "registers the browser-window-created listener");
  const shownBefore=log.shown, quitBefore=log.quit;
  remoteStub.app._emit("second-instance");
  ok(log.shown>shownBefore, "relaunch restores the existing window (show)");
  // The vault picker Obsidian opens right after (a new window, id=2) — supports show/ready-to-show.
  const mkPicker=(id)=>({ id, _visible:false, hidden:0, closed:0, destroyed:0, skipTaskbar:false, _ev:{},
    on(ev,fn){ (this._ev[ev]=this._ev[ev]||[]).push(fn); },
    fire(ev){ if(ev==="show") this._visible=true; (this._ev[ev]||[]).forEach(f=>f()); },
    hide(){ this._visible=false; this.hidden++; }, close(){ this.closed++; }, destroy(){ this.destroyed++; },
    setSkipTaskbar(v){ this.skipTaskbar=v; },
    isDestroyed(){ return this.closed>0 || this.destroyed>0; }, isVisible(){ return this._visible; }, isResizable(){ return false; } });
  const picker=mkPicker(2);
  remoteStub.app._emit("browser-window-created", {preventDefault(){}}, picker);
  picker.fire("ready-to-show");
  picker.fire("show");
  ok(picker.hidden>=1 && picker._visible===false, "vault picker: hidden the moment it tries to appear (no flicker)");
  await new Promise(r=>setTimeout(r,220));
  ok(picker.closed===0, "vault picker: never closed (guards the window-all-closed regression)");
  ok(picker.skipTaskbar===true, "vault picker: dropped from the taskbar");
  ok(log.quit===quitBefore, "★regression guard: the running Obsidian is never quit or closed");
  ok(picker.destroyed===0, "vault picker: not destroyed while Obsidian is still showing it");
  const pickerByHand=mkPicker(7); remoteStub.app._emit("browser-window-created", {preventDefault(){}}, pickerByHand); pickerByHand.fire("show");
  remoteStub.app._emit("second-instance"); const pickerEarly=mkPicker(10); pickerEarly._visible=true; remoteStub.app._emit("browser-window-created", {preventDefault(){}}, pickerEarly);
  remoteStub.app._emit("second-instance"); const pickerLoading=mkPicker(8); remoteStub.app._emit("browser-window-created", {preventDefault(){}}, pickerLoading);
  await new Promise(r=>setTimeout(r,560));
  ok(picker.destroyed===1 && picker.closed===0 && log.quit===quitBefore, "★vault picker: destroyed once it was shown, so 'Manage vaults' can open a new one");
  ok(pickerLoading.destroyed===0, "vault picker: one that is still loading is left alone");
  ok(pickerByHand._visible && pickerByHand.hidden===0 && pickerByHand.destroyed===0, "★vault picker: one the user opens right after a relaunch stays");
  ok(!pickerEarly._visible && pickerEarly.destroyed===1, "vault picker: one that was shown before we could listen is cleaned up too");
  // A resizable window (another vault opened via obsidian:// link, or a pop-out) in the same 4 s must be left alone.
  remoteStub.app._emit("second-instance"); const vaultWin=mkPicker(9); vaultWin.isResizable=()=>true;
  remoteStub.app._emit("browser-window-created", {preventDefault(){}}, vaultWin);
  vaultWin.fire("show");
  ok(vaultWin.hidden===0 && vaultWin.skipTaskbar===false, "resizable window created right after relaunch (vault window / pop-out): never hidden");
  // onunload: full cleanup (zero leaks)
  p.onunload();
  ok(pickerLoading.destroyed===1 && picker.destroyed===1, "onunload: the hidden vault picker is destroyed (issue #3: no headless leftover)");
  ok(vaultWin.destroyed===0, "onunload: the vault window is not tracked, so it is not destroyed");
  ok((appEvents["second-instance"]||[]).length===0 && (appEvents["browser-window-created"]||[]).length===0, "onunload: single-instance listeners removed (zero leaks)");
  ok((log.listeners["close"]||[]).length===0, "onunload: close listener removed (zero leaks)");
  ok(log.trayDestroyed===1, "onunload: tray destroyed");
  // ── vault-name fallback chain (1.0.8 fix: every vault showed the same tooltip) ──
  const pFallback = new PluginClass(mkApp({ getName(){ return "   "; }, adapter:{ getBasePath(){ return "D:\\Vaults\\PathVault\\"; } } }), {id:"background-tray"});
  await pFallback.onload();
  ok(log.tooltip==="PathVault — Obsidian", "getName() empty → vault name recovered from the vault path");
  ok(log.menuTemplate[0].label==="PathVault", "fallback vault name also reaches the menu header");
  pFallback.onunload();

  const pTitle = new PluginClass(mkApp({ getName(){ return ""; }, adapter:{} }), {id:"background-tray"});
  await pTitle.onload();
  ok(log.tooltip==="TitleVault — Obsidian", "getName() and path both fail → vault name recovered from the window title");
  pTitle.onunload();

  // ── issue #3: Quit completely must end the whole app, even with a hidden vault picker around ──
  //   Obsidian only quits on window-all-closed; a hidden picker left behind kept the process alive with no window.
  const p2 = new PluginClass(app, {id:"background-tray"}); await p2.onload();
  remoteStub.app._emit("second-instance");
  const picker2=mkPicker(3);
  remoteStub.app._emit("browser-window-created", {preventDefault(){}}, picker2);
  picker2.fire("show");
  const appQuitBefore=log.appQuit; log.closeSeq=[];
  picker2.destroy=function(){ this.destroyed++; log.closeSeq.push("picker.destroy"); };
  p2.quitCompletely();
  ok(log.closeSeq.join(">")==="tray.destroy>picker.destroy>win.close", "quitCompletely: removes the native icon and hidden picker BEFORE closing the vault window");
  ok(log.appQuit===appQuitBefore, "quitCompletely: closes only this vault's window — never app.quit() (other open vaults keep running)");
  // Bypass check: while reallyQuitting, a close event must not be preventDefault-ed
  let prevented2=false; (log.listeners["close"]||[]).forEach(fn=>fn({preventDefault(){prevented2=true;}}));
  ok(prevented2===false, "close interception is bypassed while reallyQuitting");
  p2.onunload();

  log.closeAttempted=false; otherVaultPresent=false;
  const pLast = new PluginClass(app, {id:"background-tray"}); await pLast.onload();
  const appQuitBeforeLast=log.appQuit;
  pLast.quitCompletely();
  ok(log.appQuit===appQuitBeforeLast+1 && pLast.tray===null, "last vault Quit completely exits the macOS app, rather than leaving a trayless process");
  pLast.onunload(); otherVaultPresent=true;

  const originalGetAllWindows=remoteStub.BrowserWindow.getAllWindows;
  const secondary={id:42,isDestroyed(){return false;}};
  remoteStub.BrowserWindow.getAllWindows=()=>[fakeWin,secondary];
  const pSecondary = new PluginClass(app, {id:"background-tray"}); await pSecondary.onload();
  pSecondary.collectSecondaryWindows=()=>[secondary];
  const appQuitBeforeSecondary=log.appQuit;
  pSecondary.quitCompletely();
  ok(log.appQuit===appQuitBeforeSecondary+1, "last vault with a known Settings/pop-out window exits the app");
  pSecondary.onunload();
  remoteStub.BrowserWindow.getAllWindows=()=>[fakeWin,{id:44,isDestroyed(){return false;}}];
  const pUnknown = new PluginClass(app, {id:"background-tray"}); await pUnknown.onload();
  pUnknown.collectSecondaryWindows=()=>[];
  const appQuitBeforeUnknown=log.appQuit;
  pUnknown.quitCompletely();
  ok(log.appQuit===appQuitBeforeUnknown, "an unrecognized window never causes app-wide Quit");
  pUnknown.onunload();
  remoteStub.BrowserWindow.getAllWindows=originalGetAllWindows;

  const pCancelled = new PluginClass(app, {id:"background-tray"}); await pCancelled.onload();
  log.cancelClose=true;
  pCancelled.quitCompletely();
  ok(pCancelled.reallyQuitting===true && pCancelled.tray===null, "cancelled Quit does not immediately restore the tray during a pending close");
  await new Promise(resolve=>setTimeout(resolve,5100));
  ok(pCancelled.reallyQuitting===false && pCancelled.tray!==null, "cancelled Quit completely restores the tray and normal background behavior");
  log.cancelClose=false;
  pCancelled.onunload();

  // ── issue #3 (b): a real close with "Run in background" OFF also takes the hidden picker along ──
  const p3 = new PluginClass(app, {id:"background-tray"}); await p3.onload();
  p3.settings.runInBackground=false;
  remoteStub.app._emit("second-instance");
  const picker3=mkPicker(4);
  remoteStub.app._emit("browser-window-created", {preventDefault(){}}, picker3);
  const hiddenBefore3=log.hidden;
  let prevented3=false; (log.listeners["close"]||[]).forEach(fn=>fn({preventDefault(){prevented3=true;}}));
  ok(prevented3===false && log.hidden===hiddenBefore3, "run-in-background OFF: close is not intercepted");
  ok(picker3.destroyed===1, "run-in-background OFF: the hidden vault picker is destroyed on the real close");
  p3.onunload();

  // A late icon lookup must not resurrect a tray after this vault closes.
  let lookupStarted; const started=new Promise(resolve=>{lookupStarted=resolve;});
  let finishLookup;
  fileIconFactory=()=>{lookupStarted();return new Promise(resolve=>{finishLookup=resolve;});};
  const pRace = new PluginClass(app, {id:"background-tray"});
  const loading=pRace.onload();
  await started;
  const createdBeforeRace=log.trayCreated;
  pRace.quitCompletely();
  finishLookup({isEmpty(){return false;}});
  await loading;
  ok(pRace.tray===null && log.trayCreated===createdBeforeRace, "late icon lookup cannot recreate a tray after Quit completely");
  fileIconFactory=()=>emptyFileIcon;
  pRace.onunload();

  // ── issue #3 (c): turning "Focus existing window on relaunch" off releases the hidden picker ──
  const p4 = new PluginClass(app, {id:"background-tray"}); await p4.onload();
  remoteStub.app._emit("second-instance");
  const picker4=mkPicker(5);
  remoteStub.app._emit("browser-window-created", {preventDefault(){}}, picker4);
  // The Setting stub swallows onChange callbacks, so call what the toggle's onChange(false) calls.
  p4.settings.focusOnRelaunch=false; p4.destroyHiddenPickers();
  ok(picker4.destroyed===1, "focusOnRelaunch OFF: the hidden vault picker is destroyed");
  p4.onunload();

  // ── issue #3 follow-up (a): pop-outs and the Settings window hide and come back with the main window ──
  //   Obsidian's own onbeforeunload treats a close of the main window as a quit and CLOSES every pop-out;
  //   the plugin must veto first (capture) and stop that hook, then hide the whole vault.
  const appS = mkApp({ getName(){ return "TestVault"; }, adapter:{ getBasePath(){ return "C:\\Obsidian\\TestVault"; } } });
  const p5 = new PluginClass(appS, {id:"background-tray"}); await p5.onload();
  const bu=(_winListeners["beforeunload"]||[]);
  ok(bu.length===1 && _winCapture.get(bu[0])===true, "beforeunload listener registered in the capture phase (runs before Obsidian's quit hook)");
  ok(global.window.open!==_origOpen, "window.open is wrapped to learn about pop-out / Settings windows");
  const popA = global.window.open("about:blank","_blank","popup");          // e.g. the Settings window
  const popB = global.window.open("about:blank","_blank","popup");          // e.g. Move to new window
  const popLayout = mkSecondary(300); appS.workspace.floatingSplit.children.push({ win: popLayout }); // pop-out restored with the layout, never seen by window.open
  const popHiddenAlready = global.window.open("about:blank","_blank","popup"); popHiddenAlready.electronWindow._visible=false;
  const closedPop = global.window.open("about:blank","_blank","popup"); closedPop.closed=true;
  fakeWin._visible=true; const hiddenB=log.hidden, shownB=log.shown, focusedB=log.focused;
  let prevented5=false, stopped5=false;
  bu.forEach(fn=>fn({ preventDefault(){prevented5=true;}, stopImmediatePropagation(){stopped5=true;} }));
  ok(prevented5===true && stopped5===true, "X while running in background: close vetoed AND Obsidian's quit hook stopped (pop-outs are not closed)");
  ok(log.hidden===hiddenB+1 && fakeWin._visible===false, "X: main window hidden");
  ok(popA.electronWindow.hidden===1 && popB.electronWindow.hidden===1 && popLayout.electronWindow.hidden===1, "X: every visible secondary window is hidden with it (window.open-tracked and layout pop-outs)");
  ok(popHiddenAlready.electronWindow.hidden===0, "a secondary window that was already hidden is left alone");
  p5.showWindow();
  ok(log.shown===shownB+1 && log.focused===focusedB+1, "show: main window shown and focused");
  ok(popA.electronWindow.shownInactive===1 && popB.electronWindow.shownInactive===1 && popLayout.electronWindow.shownInactive===1, "show: the hidden secondary windows come back (without stealing focus)");
  ok(popHiddenAlready.electronWindow.shownInactive===0 && popHiddenAlready.electronWindow.shown===0, "show: a window we did not hide is not shown");
  // The tray click and Show / Hide menu use toggleWindow, not hideWindow directly.
  p5.toggleWindow();
  ok(fakeWin._visible===false && popA.electronWindow.hidden===2 && popB.electronWindow.hidden===2 && popLayout.electronWindow.hidden===2, "tray toggle hides the main window, Settings, and pop-outs together");
  p5.toggleWindow();
  ok(fakeWin._visible===true && popA.electronWindow.shownInactive===2 && popB.electronWindow.shownInactive===2 && popLayout.electronWindow.shownInactive===2, "tray toggle restores the main window, Settings, and pop-outs together");
  // hide via tray / command → same treatment, and a window closed meanwhile is skipped
  p5.hideWindow(); popB.electronWindow.destroyed=true; p5.showWindow();
  ok(popA.electronWindow.hidden===3 && popA.electronWindow.shownInactive===3 && popB.electronWindow.shownInactive===2, "tray hide/show: same for secondaries; a window destroyed while hidden is skipped");
  // a real quit must NOT stop Obsidian's quit hook (it saves the layout and closes pop-outs itself)
  p5.reallyQuitting=true; let stopped5b=false, prevented5b=false;
  bu.forEach(fn=>fn({ preventDefault(){prevented5b=true;}, stopImmediatePropagation(){stopped5b=true;} }));
  ok(prevented5b===false && stopped5b===false, "real quit: beforeunload passes through untouched");
  p5.reallyQuitting=false; p5.hideWindow();
  p5.onunload();
  ok(global.window.open===_origOpen, "onunload: window.open restored");
  ok(popA.electronWindow.shownInactive===4, "onunload: secondary windows hidden by the plugin are shown again (nothing stays invisible)");

  // ── issue #3 follow-up (b): Relaunch with a hidden vault picker (or several vaults) around ──
  //   app.exit() fires "closed" per window without a before-quit; Obsidian's handler then marks the vault
  //   as not open when another window still exists → the relaunched Obsidian showed the vault picker.
  const p6 = new PluginClass(app, {id:"background-tray"}); await p6.onload();
  remoteStub.app._emit("second-instance");
  const picker6=mkPicker(6); picker6.destroy=function(){ this.destroyed++; log.closeSeq.push("picker.destroy"); };
  remoteStub.app._emit("browser-window-created", {preventDefault(){}}, picker6);
  log.closeSeq=[]; p6.relaunch();
  ok(log.closeSeq.join(">")==="picker.destroy>emit:before-quit>app.relaunch>app.exit", "relaunch: destroy hidden picker → before-quit → relaunch → exit (order verified)");
  // The tray's Relaunch comes back on screen after a hidden start: only the flag is dropped.
  const processBefore=remoteStub.process, relaunchWith=(argv,extra)=>{ remoteStub.process={ argv, argv0:"obsidian", execPath:"C:\\Obsidian\\Obsidian.exe", ...extra }; const given=JSON.stringify(argv); log.closeSeq=[]; p6.relaunch(); return JSON.stringify(argv)!==given ? "argv was changed" : log.closeSeq.join(">")!=="emit:before-quit>app.relaunch>app.exit" ? "wrong order: "+log.closeSeq : JSON.stringify(log.relaunchArgs); };
  ok(relaunchWith(["--user-data-dir=C:\\My profile","--hidden","obsidian://open?vault=A"])==='[{"args":["--user-data-dir=C:\\\\My profile","obsidian://open?vault=A"]}]', "★relaunch after a hidden start: the flag is dropped, every other argument stays");
  ok(relaunchWith(["--hidden"])==='[{"args":[]}]', "★relaunch, started with nothing but the flag: no arguments are left");
  ok(relaunchWith(["--hidden","--x","--hidden","--hidden-extra"])==='[{"args":["--x","--hidden-extra"]}]', "relaunch: the flag goes even if given twice, a similar argument stays");
  ok(relaunchWith(["obsidian","--hidden","--x"])==='[{"args":["--x"]}]' && relaunchWith(["C:\\Obsidian\\Obsidian.exe","--x","--hidden"])==='[{"args":["--x"]}]', "relaunch on older Obsidian versions: the program is not passed twice");
  ok(relaunchWith(["/usr/lib/obsidian/app.asar","--hidden"])==='[{"args":["/usr/lib/obsidian/app.asar"]}]', "relaunch with a separate Electron (Linux packages): the app path stays");
  ok(relaunchWith(["--user-data-dir=C:\\x"])==="[]" && relaunchWith(["--hidden-extra"])==="[]", "relaunch without the flag: Electron repeats its arguments itself, as before");
  p6.settings.startHiddenFlag=" --to-tray "; p6.settings.startHidden=false;
  ok(relaunchWith(["--to-tray","--hidden"])==='[{"args":["--hidden"]}]', "relaunch with a custom flag: that one is dropped, also with start hidden switched off here (another vault may use it)");
  p6.settings.startHiddenFlag="--hidden"; p6.settings.startHidden=true;
  remoteStub.process={ get argv(){ throw new Error("no access"); } }; log.relaunchArgs=null; log.closeSeq=[]; p6.relaunch();
  ok(JSON.stringify(log.relaunchArgs)==="[]" && log.closeSeq.at(-1)==="app.exit", "relaunch with unreadable arguments: still relaunches"); remoteStub.process=processBefore;
  p6.onunload();

  // ── issue #7: the app itself quitting (Cmd+Q, log out, shut down) must never be vetoed ──
  const realSetTimeout=global.setTimeout;
  const wait=(ms)=>new Promise(r=>realSetTimeout(r,ms));
  const closeOnce=()=>{ let veto=false; const h0=log.hidden; (_winListeners["beforeunload"]||[]).forEach(fn=>fn({preventDefault(){veto=true;},stopImmediatePropagation(){}})); (log.listeners["close"]||[]).forEach(fn=>fn({preventDefault(){veto=true;}})); return veto||log.hidden!==h0; };
  log.closeAttempted=false;
  const p7 = new PluginClass(app, {id:"background-tray"}); await p7.onload();
  ok((appEvents["before-quit"]||[]).length===1, "watches before-quit exactly once");
  ok(closeOnce()===true, "plain close: still hidden to the tray");
  ok((appEvents["before-quit"]||[]).length===1, "plain close is not mistaken for a quit");
  global.setTimeout=(fn,ms,...a)=>realSetTimeout(fn, ms===10000?60:ms, ...a); // shorten the grace period
  remoteStub.callbackDelay=30; // the renderer hears about before-quit only AFTER beforeunload
  remoteStub.app._emit("before-quit");
  ok(p7.appQuitting===false && closeOnce()===false, "★app quit: close passes through even when beforeunload beats the before-quit message");
  ok(p7.tray===null, "app quit: the tray icon goes with the window (another vault may keep the app alive)");
  await wait(45);
  ok(p7.appQuitting===true && closeOnce()===false, "app quit: a second close during the same quit passes through too");
  await wait(120);
  ok(p7.appQuitting===false && closeOnce()===true && (appEvents["before-quit"]||[]).length===1, "cancelled app quit: hiding on close resumes, one listener");
  ok(p7.tray!==null, "cancelled app quit: the tray icon comes back");
  // Older Electron: listenerCount ignores the listener argument → the asynchronous flag still works.
  delete remoteStub.callbackDelay; const realCount=remoteStub.app.listenerCount;
  remoteStub.app.listenerCount=(ev)=>(appEvents[ev]||[]).length+1;
  ok(closeOnce()===true, "older Electron: plain close still hidden");
  remoteStub.app._emit("before-quit");
  ok(closeOnce()===false, "older Electron: app quit passes through via the before-quit callback");
  remoteStub.app.listenerCount=realCount;
  p7.onunload();
  ok((appEvents["before-quit"]||[]).length===0 && p7.appQuitTimer===null, "onunload: before-quit listener and timer removed (zero leaks)");

  // A cancelled Quit completely on the last vault restores the tray AND hiding on close together.
  otherVaultPresent=false; log.cancelClose=true;
  global.setTimeout=(fn,ms,...a)=>realSetTimeout(fn, ms===5000?30:ms, ...a);
  const p7b = new PluginClass(app, {id:"background-tray"}); await p7b.onload();
  p7b.quitCompletely(); ok(closeOnce()===false, "Quit completely on the last vault: close passes through");
  await wait(80);
  ok(p7b.tray!==null && closeOnce()===true && p7b.appQuitTimer===null, "cancelled Quit completely: tray and hiding on close come back at the same moment");
  p7b.onunload(); otherVaultPresent=true; log.cancelClose=false; log.closeAttempted=false; global.setTimeout=realSetTimeout;
  // before-quit was sent, the plugin is switched off, then the message arrives.
  remoteStub.callbackDelay=20;
  const p7c = new PluginClass(app, {id:"background-tray"}); await p7c.onload(); p7c.setDebugLog(true);
  remoteStub.app._emit("before-quit"); p7c.onunload(); storage.clear();
  await wait(50); delete remoteStub.callbackDelay;
  ok(p7c.appQuitTimer===null && storage.size===0, "a before-quit message that arrives after unload does nothing");
  // Switched off while the settings are still loading.
  const p7d = new PluginClass(app, {id:"background-tray"}); let finishLoad; p7d.loadData=()=>new Promise(r=>{finishLoad=r;});
  const pending=p7d.onload(); let threw=false; try { p7d.onunload(); } catch { threw=true; }
  ok(!threw, "unload before the settings are loaded does not throw"); finishLoad({}); await pending; p7d.onunload();
  // remote loads, but every access to app throws.
  const appDesc=Object.getOwnPropertyDescriptor(remoteStub,"app"), realCurrent=remoteStub.getCurrentWindow, quiet=console.error;
  Object.defineProperty(remoteStub,"app",{configurable:true,get(){throw new Error("remote disabled");}}); remoteStub.getCurrentWindow=()=>{throw new Error("remote disabled");}; console.error=()=>{};
  const p7e = new PluginClass(app, {id:"background-tray"}); let loadThrew=false; try { await p7e.onload(); } catch { loadThrew=true; }
  ok(!loadThrew && p7e._tabs.length===1, "remote access disabled: the settings tab is still there"); try { p7e.onunload(); } catch { ok(false,"unload with remote disabled throws"); }
  Object.defineProperty(remoteStub,"app",appDesc); remoteStub.getCurrentWindow=realCurrent; console.error=quiet;

  // ── debug log ──
  const KEY="background-tray-debug-log";
  const secretApp = mkApp({ getName(){ return "SecretVault"; }, adapter:{ getBasePath(){ return "C:\\Users\\someone\\SecretVault"; } } });
  const p8 = new PluginClass(secretApp, {id:"background-tray", version:"9.9.9"}); await p8.onload();
  p8.hideWindow(); p8.showWindow();
  ok(!storage.has(KEY) && !p8.debugLog.enabled && !p8.hiddenMonitor.active, "debug log is off by default: nothing stored, no timer");
  p8.settings.trayIconPath="C:\\Users\\someone\\icon.png"; p8.settings.trayTooltip="private words";
  p8.setDebugLog(true);
  p8.hideWindow(); p8.hideWindow();
  ok(p8.hiddenMonitor.active, "debug log on: the hidden window is watched");
  p8.showWindow();
  ok(!p8.hiddenMonitor.active, "show stops the watch");
  p8.logError=p8.logError.bind(p8); const ce=console.error; console.error=()=>{};
  p8.logError("one", new Error("ENOENT: no such file, open 'C:\\Users\\someone\\SecretVault\\Diary.md'"));
  p8.logError("path", new Error("cannot read D:\\Private\\plan.md"));
  p8.logError("url", new Error("cannot read /home/me/plan.md"));
  p8.logError("file", new Error("cannot read Diary.md")); const odd=new Error("x"); odd.name="SecretVaultError"; p8.logError("name", odd);
  p8.logError("two", new TypeError("cannot open secretvault"));
  p8.logError("three", new Error("Object has been destroyed\n    at C:\\Users\\someone\\main.js:1"));
  p8.logError("four", undefined);
  console.error=ce;
  remoteStub.clipboard={ writeText(t){ remoteStub.copied=t; } };
  await p8.copyDebugLog(); const text=remoteStub.copied;
  ok(/Background Tray 9\.9\.9 debug log/.test(text) && /window hidden to the tray/.test(text) && /window shown \(hidden for /.test(text), "copied log has the version, hide and show");
  ok(text.split("window hidden to the tray").length===2, "one hide = one line, although a close reaches hideWindow twice");
  ok(/three: Error: Object has been destroyed$/m.test(text), "harmless error text is kept, its stack is not");
  ok(!/secretvault|someone|diary|plan\.md|icon\.png|private words|[A-Z]:\\/i.test(text+storage.get(KEY)), "★no vault name, note title, path, icon path or tooltip in the log");
  ok(p8._data && !JSON.stringify(p8._data).includes("debug"), "the switch is not in the synced plugin settings");
  for(let i=0;i<500;i++) p8.debugLog.add("line "+i+" "+"x".repeat(500));
  const kept=JSON.parse(storage.get(KEY));
  ok(kept.length===200 && /line 499/.test(kept[199]) && kept.every(l=>l.length<=240), "keeps only the newest 200 lines, each capped");
  p8.onunload();
  const p9 = new PluginClass(secretApp, {id:"background-tray"}); await p9.onload();
  ok(p9.debugLog.enabled && /plugin loaded/.test(JSON.parse(storage.get(KEY)).pop()+storage.get(KEY)), "the log survives a restart and keeps recording");
  // Background watch, with a compressed clock: 1 min tick → 20 ms, 1 s probe → 5 ms.
  const realNow=Date.now; let skew=0; Date.now=()=>realNow()+skew;
  let probes=0;
  global.setTimeout=(fn,ms,...a)=>realSetTimeout(()=>{ if(ms===1000&&++probes===2) skew+=59000; fn(...a); }, ms===60000?20:ms===1000?5:ms);
  p9.hideWindow(); skew+=600000; await wait(150); p9.showWindow();
  global.setTimeout=realSetTimeout; Date.now=realNow;
  const watched=JSON.parse(storage.get(KEY)).join("\n");
  ok(watched.split("no activity for ").length===2 && /no activity for 600/.test(watched), "a long pause while hidden is logged once");
  ok(watched.split("timers are slowed down").length===2 && /slowest 1 s timer 59/.test(watched), "slowed-down timers are logged once and summarised on show");
  // Once-a-minute throttling: tick to tick just over 3 minutes is a slowdown, not a sleeping PC.
  skew=0; Date.now=()=>realNow()+skew; const before=JSON.parse(storage.get(KEY)).filter(l=>/no activity/.test(l)).length;
  global.setTimeout=(fn,ms)=>realSetTimeout(()=>{ if(ms===1000) skew+=60000; if(ms===60000) skew+=120005; fn(); }, ms>=1000?3:ms);
  p9.hideWindow(); await wait(80); p9.showWindow(); global.setTimeout=realSetTimeout; Date.now=realNow;
  ok(JSON.parse(storage.get(KEY)).filter(l=>/no activity/.test(l)).length===before, "throttled timers are not reported as a sleeping PC");
  const realHide=fakeWin.hide; fakeWin.hide=()=>{throw new Error("Object has been destroyed");}; p9.hideWindow(); fakeWin.hide=realHide;
  ok(!p9.hiddenMonitor.active && /hiding the window failed: Error: Object has been destroyed/.test(storage.get(KEY)), "a hide that fails is logged as an error, not as hidden");
  p9.hideWindow(); p9.setDebugLog(false);
  ok(!storage.has(KEY) && !p9.hiddenMonitor.active, "turning the log off deletes it and stops the watch");
  p9.onunload();
  ok(!storage.has(KEY), "nothing is written after it was turned off");
  // Obsidian without the localStorage helpers: everything still works, the log just is not kept.
  const oldApp=mkApp({ getName(){ return "V"; }, adapter:{} }); delete oldApp.loadLocalStorage; delete oldApp.saveLocalStorage;
  const p10 = new PluginClass(oldApp, {id:"background-tray"}); await p10.onload(); p10.setDebugLog(true); p10.hideWindow(); p10.showWindow(); p10.onunload();
  ok(p10.debugLog.enabled, "older Obsidian without saveLocalStorage: no crash, log kept in memory");

  // ── start-hidden launch flag (--hidden) ──
  const resetStartHiddenConsumed = () => {
    cmdLineSwitches.clear();
    delete globalThis.__backgroundTrayStartHiddenConsumed;
  };
  const origRemoteProcess = remoteStub.process;
  const origWinShow = fakeWin.show;
  const origWinShowInactive = fakeWin.showInactive;
  const origWinRequire = global.window.require;
  const origSkipCalls = () => log.skipTaskbarCalls;

  resetStartHiddenConsumed();
  log.closeAttempted = false;
  log.cancelClose = false;
  remoteStub.process = { argv: ["obsidian", "--hidden"] };
  fakeWin._visible = true;
  log.skipTaskbar = false;
  log.focusable = true;
  const hiddenBeforeSH = log.hidden;
  const pHidden = new PluginClass(app, { id: "background-tray" });
  await pHidden.onload();
  ok(log.hidden >= hiddenBeforeSH + 1 && fakeWin._visible === false, "start-hidden: hides the window on launch with --hidden");
  ok(log.skipTaskbar === true && log.focusable === false, "start-hidden: skips taskbar and makes window unfocusable while guarded");
  ok(fakeWin.show === origWinShow && fakeWin.showInactive === origWinShowInactive, "start-hidden: does not monkey-patch win.show / win.showInactive on the remote proxy");
  ok((log.listeners["show"] || []).length === 1 && (log.listeners["ready-to-show"] || []).length === 1, "start-hidden: registers show and ready-to-show listeners");
  ok(!cmdLineSwitches.has("background-tray-start-hidden-done"), "start-hidden: does not mark consumed until the guard is released");
  const hiddenBeforeShowEv = log.hidden;
  (log.listeners["ready-to-show"] || []).slice().forEach(fn => fn());
  (log.listeners["show"] || []).slice().forEach(fn => fn());
  ok(log.hidden === hiddenBeforeShowEv + 2, "start-hidden: re-hides the window when ready-to-show / show fires");

  // Two vaults restored together at startup must BOTH hide (isolated remote/app/process, shared commandLine only).
  const savedApp = remoteStub.app;
  const savedGetCurrentWindow = remoteStub.getCurrentWindow;
  const restoredWin = {
    id: 202, _visible: true, _min: false, hidden: 0, skipTaskbar: false, focusable: true,
    on(){}, removeListener(){},
    hide(){ this._visible = false; this.hidden++; }, show(){ this._visible = true; },
    showInactive(){ this._visible = true; }, focus(){}, restore(){ this._min = false; },
    isVisible(){ return this._visible; }, isMinimized(){ return this._min; }, isDestroyed(){ return false; },
    setSkipTaskbar(v){ this.skipTaskbar = v; }, isFocusable(){ return this.focusable; }, setFocusable(v){ this.focusable = v; },
  };
  remoteStub.app = { ...savedApp, commandLine: sharedCommandLine };
  remoteStub.process = { argv: ["obsidian", "--hidden"] };
  remoteStub.getCurrentWindow = () => restoredWin;
  delete globalThis.__backgroundTrayStartHiddenConsumed;
  const pRestored = new PluginClass(mkApp({ getName(){ return "RestoredVault"; }, adapter:{} }), { id: "background-tray" });
  await pRestored.onload();
  ok(restoredWin.hidden >= 1 && restoredWin._visible === false, "start-hidden: a second vault restored at startup also hides");

  // Restore first vault stubs, then show the first window (releases guard & sets shared commandLine switch).
  remoteStub.app = savedApp;
  remoteStub.getCurrentWindow = savedGetCurrentWindow;
  pHidden.showWindow();
  ok(fakeWin._visible === true && log.skipTaskbar === false && log.focusable === true, "start-hidden: showWindow releases guard and restores taskbar/focusable");
  ok((log.listeners["show"] || []).length === 0 && (log.listeners["ready-to-show"] || []).length === 0, "start-hidden: showWindow removes show and ready-to-show listeners");
  ok(pHidden.startHiddenTimer === null, "start-hidden: showWindow clears the grace timer");
  ok(cmdLineSwitches.has("background-tray-start-hidden-done"), "start-hidden: releaseStartHiddenGuard sets the shared commandLine switch");
  const skipBeforeNoop = origSkipCalls();
  pHidden.releaseStartHiddenGuard();
  ok(origSkipCalls() === skipBeforeNoop, "start-hidden: releaseStartHiddenGuard is a no-op when no guard is active");
  pRestored.onunload();
  pHidden.onunload();

  // Re-enabling the plugin while --hidden is still in argv must NOT hide again.
  const hiddenBeforeReenable = log.hidden;
  const pReenable = new PluginClass(app, { id: "background-tray" });
  await pReenable.onload();
  ok(log.hidden === hiddenBeforeReenable && fakeWin._visible === true, "start-hidden: re-enabling the plugin does not hide again (flag consumed once)");
  pReenable.onunload();

  // Opening a second vault AFTER the first window was shown must stay visible (fresh remote/app/process/globalThis, shared commandLine only).
  const laterWin = {
    id: 203, _visible: true, _min: false, hidden: 0, skipTaskbar: false, focusable: true,
    on(){}, removeListener(){},
    hide(){ this._visible = false; this.hidden++; }, show(){ this._visible = true; },
    showInactive(){ this._visible = true; }, focus(){}, restore(){ this._min = false; },
    isVisible(){ return this._visible; }, isMinimized(){ return this._min; }, isDestroyed(){ return false; },
    setSkipTaskbar(v){ this.skipTaskbar = v; }, isFocusable(){ return this.focusable; }, setFocusable(v){ this.focusable = v; },
  };
  remoteStub.app = { ...savedApp, commandLine: sharedCommandLine };
  remoteStub.process = { argv: ["obsidian", "--hidden"], uptime: () => process.uptime() };
  remoteStub.getCurrentWindow = () => laterWin;
  delete globalThis.__backgroundTrayStartHiddenConsumed;
  const secondVault = async (ts) => {
    laterWin._visible = true; laterWin.hidden = 0; vaultList = { v2: { path: "y", ts, open: true } };
    const a = mkApp({ getName(){ return "SecondVault"; }, adapter:{} }); a.appId = "v2";
    const q = new PluginClass(a, { id: "background-tray" }); await q.onload(); return q;
  };
  const pSecondVault = await secondVault(Date.now());
  ok(laterWin.hidden === 0 && laterWin._visible === true, "start-hidden: a vault opened after the first window was shown stays visible");
  pSecondVault.onunload(); cmdLineSwitches.delete("background-tray-start-hidden-done-v2");
  const pSlowVault = await secondVault(1);
  ok(laterWin._visible === false, "★start-hidden: a restored vault that loads after the first one was opened still goes to the tray");
  pSlowVault.onunload(); vaultList = {};
  remoteStub.app = savedApp;
  remoteStub.getCurrentWindow = savedGetCurrentWindow;

  // Fallback to window.require("node:process").argv when remote.process is unavailable.
  resetStartHiddenConsumed();
  remoteStub.process = undefined;
  global.window.require = (id) => id === "node:process" ? { argv: ["obsidian", "--hidden"] } : origWinRequire(id);
  const hiddenBeforeFallback = log.hidden;
  const pArgvFallback = new PluginClass(app, { id: "background-tray" });
  await pArgvFallback.onload();
  ok(log.hidden >= hiddenBeforeFallback + 1 && fakeWin._visible === false, "start-hidden: falls back to require('node:process').argv when remote.process is absent");
  pArgvFallback.onunload();
  global.window.require = origWinRequire;

  // If the tray icon cannot be created, showWindow() must bring the window back.
  resetStartHiddenConsumed();
  log.closeAttempted = false;
  log.cancelClose = false;
  remoteStub.process = { argv: ["obsidian", "--hidden"] };
  fakeWin._visible = true;
  const origTray = remoteStub.Tray;
  remoteStub.Tray = function() { throw new Error("no tray"); };
  const shownBeforeNoTray = log.shown;
  const pNoTray = new PluginClass(app, { id: "background-tray" });
  const plainShow = fakeWin.show; // like Electron: showing the window fires "show", which the guard listens to
  fakeWin.show = function () { plainShow.call(this); setImmediate(() => (log.listeners["show"] || []).slice().forEach((f) => f())); };
  await pNoTray.onload(); await wait(5);
  fakeWin.show = plainShow;
  ok(pNoTray.tray === null && log.shown > shownBeforeNoTray && fakeWin._visible === true, "start-hidden: restores and shows the window if tray creation fails");
  pNoTray.onunload();

  remoteStub.Tray = origTray;

  // ── start hidden together with the app-quit watch and the debug log ──
  const startHiddenNow = async (settings, { argv=["obsidian", settings?.startHiddenFlag ?? "--hidden"], uptime, inApp=app, sameLaunch=false }={}) => {
    if(!sameLaunch) resetStartHiddenConsumed(); log.closeAttempted=false; log.cancelClose=false; fakeWin._visible=true; log.focusable=true; log.skipTaskbar=false;
    remoteStub.process={ argv, ...(uptime===undefined ? {} : { uptime:()=>uptime }) };
    const q=new PluginClass(inApp, {id:"background-tray", version:"0.0.0"}); if(settings) q._data=settings; await q.onload(); return q;
  };
  const lines=()=>JSON.parse(storage.get(KEY)).map(l=>l.slice(l.indexOf(" ")+1));
  storage.clear();
  const p11=await startHiddenNow();
  ok(!storage.has(KEY) && !p11.hiddenMonitor.active, "hidden start with the debug log off: nothing stored, no watch");
  p11.onunload();

  storage.set(KEY,"[]");
  const p12=await startHiddenNow({ startHiddenFlag:"--SecretFlag" });
  (log.listeners["show"]||[]).slice().forEach(fn=>fn());
  ok(lines().filter(l=>l==="started hidden in the tray").length===1 && p12.hiddenMonitor.active, "hidden start with the debug log on: one line, and the hidden window is watched");
  p12.showWindow();
  ok(/^window shown \(hidden for /.test(lines().pop()) && !p12.hiddenMonitor.active, "first show after a hidden start: the log says how long it was hidden");
  ok(/start hidden on, custom launch flag on/.test(storage.get(KEY)) && !/SecretFlag/.test(storage.get(KEY)), "★the launch flag text never reaches the log");
  p12.onunload(); storage.clear();

  // The app quits (log out, shut down) while the window is still held hidden.
  const p13=await startHiddenNow();
  ok(closeOnce()===true, "guarded hidden start: a plain close is still vetoed");
  remoteStub.callbackDelay=30; remoteStub.app._emit("before-quit");
  ok(closeOnce()===false && p13.tray===null && fakeWin._visible===false, "★guarded hidden start: an app quit passes through and nothing is shown");
  p13.onunload(); await wait(40); delete remoteStub.callbackDelay;
  ok(p13.appQuitTimer===null && p13.startHiddenTimer===null && (appEvents["before-quit"]||[]).length===0 && (log.listeners["show"]||[]).length===0, "unload during that quit: both timers and all listeners are gone");

  // Both 10 s timers run out: the guard ends, the quit was cancelled, the window stays in the tray.
  global.setTimeout=(fn,ms,...a)=>realSetTimeout(fn, ms===10000?40:ms, ...a);
  const p14=await startHiddenNow(); const shown14=log.shown;
  remoteStub.app._emit("before-quit"); closeOnce();
  await wait(90); global.setTimeout=realSetTimeout;
  ok(p14.startHiddenPending===false && log.focusable===true && fakeWin._visible===false && log.shown===shown14, "both grace periods over: guard released, window still in the tray");
  ok(p14.tray!==null && closeOnce()===true, "cancelled quit after a hidden start: tray icon and hiding on close are back");
  p14.toggleWindow();
  ok(fakeWin._visible===true, "…and the tray icon opens the window");
  p14.onunload();

  global.setTimeout=(fn,ms,...a)=>realSetTimeout(fn, ms===10000?40:ms, ...a);
  const p14b=await startHiddenNow(); remoteStub.app._emit("before-quit"); closeOnce();
  remoteStub.Tray=function(){ throw new Error("no tray"); };
  await wait(90); global.setTimeout=realSetTimeout; remoteStub.Tray=origTray;
  ok(p14b.tray===null && fakeWin._visible===true, "cancelled quit, but the tray icon cannot be created again: the window comes back");
  p14b.onunload();

  // ── start hidden: only what Obsidian restores at launch, never a window the user opened ──
  const vaultApp = (id, layoutReady=false) => { const a=mkApp({ getName(){ return id; }, adapter:{} }); a.appId=id; a.workspace.layoutReady=layoutReady; return a; };
  const hides = async (settings, opts) => { const q=await startHiddenNow(settings, opts); const hidden=!fakeWin._visible; q.onunload(); return hidden; };
  const old=Date.now()-86400000, nodeUp=process.uptime(); // page start in Node = process start
  vaultList={ v1:{ path:"x", ts:old, open:true } };
  ok(await hides(null, { uptime:nodeUp, inApp:vaultApp("v1") }), "start-hidden: a vault restored at launch hides");
  vaultList={ v1:{ path:"x", ts:Date.now(), open:true } };
  ok(!await hides(null, { uptime:nodeUp, inApp:vaultApp("v1") }), "★start-hidden: a vault the user just opened (vault picker) stays visible");
  vaultList={ v1:{ path:"x", ts:old, open:true } };
  ok(!await hides(null, { uptime:nodeUp, inApp:vaultApp("v1"), sameLaunch:true }), "…also after a reload of its window");
  ok(await hides(null, { uptime:nodeUp, inApp:vaultApp("v3"), sameLaunch:true }), "…and does not use up the hidden start of a vault that is still loading");
  vaultList={ v1:{ path:"x", ts:Date.now()-30000, open:true } };
  ok(!await hides(null, { uptime:nodeUp+60, inApp:vaultApp("v1") }), "start-hidden: picked 30 s ago, 60 s after launch → stays visible");
  vaultList={ v1:{ path:"x", ts:Date.now()-process.uptime()*1000-5000, open:true } };
  ok(await hides(null, { uptime:process.uptime(), inApp:vaultApp("v1") }), "start-hidden: opened 5 s before this launch → hides");
  vaultList={ v1:{ path:"x", ts:old, open:true } };
  // No stamp and no link (Obsidian.exe <vault folder>): only the time tells. v1 ends the launch at `nodeUp` seconds.
  ok(await hides(null, { uptime:nodeUp, inApp:vaultApp("v1") }) && !await hides(null, { uptime:nodeUp+40, inApp:vaultApp("v2"), sameLaunch:true }), "★start-hidden: a window created after the first vault was done with its hidden start stays visible");
  ok(await hides(null, { uptime:nodeUp, inApp:vaultApp("v3"), sameLaunch:true }), "…but one created at launch that is only slow to load hides");
  const pageAge=performance.now; performance.now=()=>59000;
  const slowHides=await hides(null, { uptime:60, inApp:vaultApp("v4"), sameLaunch:true }); performance.now=()=>21000;
  ok(slowHides && !await hides(null, { uptime:61, inApp:vaultApp("v5"), sameLaunch:true }), "…and that slow vault does not extend the launch"); performance.now=pageAge;
  global.window.OBS_ACT={action:"open"}; const withLink=["obsidian","--hidden","obsidian://open?vault=x"];
  ok(await hides(null, { argv:withLink, uptime:nodeUp, inApp:vaultApp("v1") }) && !await hides(null, { argv:withLink, uptime:nodeUp+40, inApp:vaultApp("v2"), sameLaunch:true }), "★start-hidden: launched with a link, then another link → that second vault stays visible");
  delete global.window.OBS_ACT;
  ok(await hides(null, { inApp:vaultApp("v1") }) && !await hides(null, { inApp:vaultApp("v2"), sameLaunch:true }), "start-hidden: running time unknown → hides at launch, but not a vault opened after the first one was done");
  for (const [key,value] of [["OBS_ACT",{action:"open"}],["OBS_OPEN_FILE","note.md"],["cliQueue",[{}]]]) {
    global.window[key]=value;
    ok(!await hides(null, { uptime:nodeUp+20, inApp:vaultApp("v1") }), `★start-hidden: a window opened for a link, file or command stays visible (${key})`);
    global.window[key]=()=>{}; ok(await hides(null, { uptime:nodeUp, inApp:vaultApp("v1") }), "…but Obsidian's own handler there is no sign of that");
    if(key==="OBS_ACT"){ global.window[key]=value; ok(await hides(null, { argv:["obsidian","--hidden","obsidian://open?vault=x"], uptime:nodeUp, inApp:vaultApp("v1") }), "start-hidden: launched with the flag and a link → hides"); }
    delete global.window[key];
  }
  const note=require("path").resolve("vault","note.md"); global.window.OBS_OPEN_FILE=note;
  ok(await hides(null, { argv:["obsidian","--hidden",note], uptime:nodeUp, inApp:vaultApp("v1") }), "start-hidden: launched with the flag and a note → hides");
  ok(!await hides(null, { argv:["obsidian","--hidden",note+"x"], uptime:nodeUp, inApp:vaultApp("v1") }), "…but another note opened by the user stays visible"); delete global.window.OBS_OPEN_FILE;
  vaultList={ v1:{ path:"x", ts:old, open:true }, v2:{ path:"y", ts:Date.now(), open:true } };
  ok(await hides(null, { uptime:nodeUp, inApp:vaultApp("v1") }), "start-hidden: another vault's stamp does not count");
  ok(!await hides(null, { uptime:nodeUp, inApp:vaultApp("v2") }), "…and the stamped vault itself stays visible, wherever it is in the list");
  ok(!await hides(null, { uptime:nodeUp+150, inApp:vaultApp("v1") }), "start-hidden: a window opened long after launch without any other sign stays visible");
  const perfNow=performance.now; performance.now=()=>200000;
  ok(await hides(null, { uptime:205, inApp:vaultApp("v1") }), "start-hidden: page started at once but took minutes to reach the plugin → hides"); performance.now=perfNow;
  ok(!await hides(null, { uptime:nodeUp, inApp:vaultApp("v1", true) }), "start-hidden: switching the plugin on in an open window does not hide it");
  vaultList={ v1:{ path:"x", ts:Date.now()+3600000, open:true } };
  ok(await hides(null, { uptime:nodeUp, inApp:vaultApp("v1") }), "start-hidden: clock behind the last session at boot → a restored vault still hides");
  ok(await hides(null, { uptime:nodeUp+90, inApp:vaultApp("v1") }), "start-hidden: a slow boot (90 s until the page starts) still hides");
  vaultList=null;
  ok(await hides(null, { uptime:nodeUp, inApp:vaultApp("v1") }), "start-hidden: no vault list → falls back to the page's age");
  global.window.require=(id)=>{ if(id==="electron") throw new Error("gone"); return origWinRequire(id); };
  ok(await hides(null, { uptime:nodeUp, inApp:vaultApp("v1") }), "start-hidden: vault list unreachable → no crash, still hides"); global.window.require=origWinRequire;
  vaultList={};
  ipcCalls.length=0;
  ok(!await hides(null, { argv:["obsidian"], uptime:nodeUp }) && ipcCalls.length===0, "no flag: the window stays, and Obsidian is not even asked for its vaults");
  ok(!await hides({ startHidden:false }), "start-hidden switched off: the flag does nothing");
  const hiddenBefore=log.hidden;
  ok(!await hides({ createTrayIcon:false }) && log.hidden===hiddenBefore, "start-hidden without a tray icon: the window stays, without a blink");
  ok(!await hides({ startHiddenFlag:"--tray" }, { argv:["obsidian","--hidden"] }) && await hides({ startHiddenFlag:"--tray" }), "custom flag: only that flag hides");
  ok(!await hides(null, { argv:["obsidian","obsidian://open?file=a--hidden-b"] }), "the flag has to be a whole argument");

  // Unload during the guard, and the guard running out.
  const guardGone=(q)=>q.startHiddenTimer===null && log.focusable===true && log.skipTaskbar===false && (log.listeners["show"]||[]).length===0 && (log.listeners["ready-to-show"]||[]).length===0 && cmdLineSwitches.has("background-tray-start-hidden-done");
  const p15=await startHiddenNow(); p15.onunload();
  ok(guardGone(p15), "unload during the guard: timer, listeners, taskbar and focus are restored and the launch is marked done");
  let graceMs=0, grace=null; const stubTimeout=global.window.setTimeout;
  global.window.setTimeout=(fn,ms)=>{ graceMs=ms; grace=fn; return stubTimeout(()=>{},0); };
  const p16=await startHiddenNow(); global.window.setTimeout=stubTimeout;
  ok(graceMs===10000 && p16.startHiddenPending, "the guard is set for 10 s"); grace();
  ok(guardGone(p16) && fakeWin._visible===false, "guard over: everything restored, the window stays in the tray");
  p16.onunload();
  let visibleAtLookup=null; fileIconFactory=()=>{ visibleAtLookup??=fakeWin._visible; return emptyFileIcon; };
  const p17=await startHiddenNow(); fileIconFactory=()=>emptyFileIcon;
  ok(visibleAtLookup===false, "the window is hidden before the tray icon is looked up"); p17.onunload();
  let shownInQuit=null; fileIconFactory=async()=>{ remoteStub.app._emit("before-quit"); closeOnce(); return emptyFileIcon; };
  const p17b=await startHiddenNow(); fileIconFactory=()=>emptyFileIcon; shownInQuit=fakeWin._visible;
  ok(!p17b.tray && shownInQuit===false, "★app quit while the tray icon is still being looked up: no window pops up"); p17b.onunload();
  log.focusable=false; // left over from a page reload during the guard (onunload does not run then)
  const p18=new PluginClass(app, {id:"background-tray"}); resetStartHiddenConsumed(); await p18.onload(); p18.showWindow();
  ok(log.focusable===true, "★reload during the guard: the window can take focus again"); p18.onunload();

  // Pop-outs that come back with the layout. Obsidian 1.12 shows them at once, 1.16 in a microtask.
  const layoutApp=()=>{ const a=mkApp(app.vault); const cbs=[]; a.workspace.onLayoutReady=(cb)=>cbs.push(cb); a.layoutDone=()=>cbs.forEach(cb=>cb()); return a; };
  const popout=(how)=>{ const w=global.window.open("about:blank"); const e=w.electronWindow; e._visible=false; if(how==="now") e.show(); if(how==="microtask") queueMicrotask(()=>e.show()); return e; };
  const a19=layoutApp(), p19=await startHiddenNow(null, { inApp:a19 });
  const now=popout("now"); await wait(5);
  ok(now.shown===1 && !now._visible, "★hidden start: a pop-out restored with the layout goes to the tray too");
  const micro=popout("microtask"); for(let i=0;i<4;i++) await null; // no timers: nothing may be painted in between
  ok(micro.shown===1 && !micro._visible, "★…also when Obsidian shows it in a microtask");
  const late=popout(); await wait(5); late.show(); a19.layoutDone(); await wait(5);
  ok(!late._visible, "hidden start: a pop-out shown later is caught when the layout is ready");
  const after=popout("now"); await wait(5);
  ok(after._visible, "hidden start: a pop-out opened after the layout is ready is left alone");
  p19.showWindow();
  ok(now._visible && micro._visible && late._visible && now.shownInactive===1, "showing the window brings those pop-outs back, without focus");
  p19.onunload();
  const a19b=layoutApp(), p19b=await startHiddenNow(null, { inApp:a19b });
  const last=popout("microtask"); a19b.layoutDone(); await wait(5);
  ok(last.shown===1 && !last._visible, "hidden start: a pop-out opened just before the layout is ready is caught too"); p19b.onunload();
  const a20=layoutApp(), p20=await startHiddenNow(null, { inApp:a20 }); p20.showWindow();
  const wanted=popout("microtask"); await wait(5); a20.layoutDone(); await wait(5);
  ok(wanted._visible, "window shown before the layout is ready: its pop-outs stay visible"); p20.onunload();
  const a21=layoutApp(), p21=await startHiddenNow(null, { argv:["obsidian"], inApp:a21 });
  const usual=popout("microtask"); await wait(5); a21.layoutDone(); await wait(5);
  ok(usual._visible, "normal start: restored pop-outs stay visible"); p21.onunload();
  const a21a=mkApp(app.vault), p21a=await startHiddenNow(null, { argv:["obsidian"], inApp:a21a }); await wait(5);
  a21a.workspace.layoutReady=false; p21a.hideWindow(); a21a.workspace.layoutReady=true; const later=popout("now"); await wait(5);
  ok(later._visible, "closed while switching workspaces: a pop-out opened later is left alone"); p21a.showWindow(); p21a.onunload();
  const a21b=layoutApp(), p21b=await startHiddenNow(null, { argv:["obsidian"], inApp:a21b });
  p21b.hideWindow(); const popLoading=popout("microtask"); await wait(5);
  ok(!popLoading._visible, "closed while still loading: restored pop-outs go to the tray too"); p21b.showWindow();
  ok(popLoading._visible, "…and come back with the window"); p21b.onunload();
  let grace2=null; global.window.setTimeout=(fn)=>{ grace2=fn; return stubTimeout(()=>{},0); };
  const a23=layoutApp(), p23=await startHiddenNow(null, { inApp:a23 }); global.window.setTimeout=stubTimeout; grace2();
  const slow=popout("now"); await wait(5);
  ok(!p23.startHiddenPending && !slow._visible, "guard over but the layout is still loading: pop-outs go to the tray"); p23.onunload();
  const a22=layoutApp(), p22=await startHiddenNow(null, { inApp:a22 }); const trapped=popout("now"); await wait(5);
  a22.workspace.floatingSplit={ children:[{ win:{ electronWindow:trapped } }] }; const wasHidden=!trapped._visible; p22.onunload(); a22.layoutDone(); await wait(5);
  ok(wasHidden && trapped._visible, "unload before the layout is ready: no pop-out is left hidden");

  // ── picking a vault that is in the tray, from Obsidian's own vault list ──
  const nodePath=require("path"), home=nodePath.resolve("vaults","Home"), pickVault=(...args)=>(ipcEvents["vault-open"]||[]).slice().forEach(fn=>fn({},...args));
  const homeApp=()=>mkApp({ getName(){ return "Home"; }, adapter:{ getBasePath(){ return home; } } });
  storage.clear(); storage.set(KEY,"[]");
  const p24=await startHiddenNow({ focusOnRelaunch:false }, { argv:["obsidian"], inApp:homeApp() });
  ok((ipcEvents["vault-open"]||[]).length===1, "listens for vaults being opened, once");
  const side=popout("now"); p24.hideWindow();
  pickVault(nodePath.resolve("vaults","Other"),false); pickVault(home+"2",false); pickVault(undefined); pickVault(home,true);
  ok(!fakeWin._visible && !side._visible, "another vault, a broken request or a new vault is picked: this one stays in the tray");
  const focusPicked=log.focused; pickVault(home,false);
  ok(fakeWin._visible && side._visible && log.focused>focusPicked, "★picked in Obsidian while in the tray: the window comes back with its pop-outs and the focus");
  ok(lines().includes("this vault was picked in Obsidian: showing this window") && !/Home/.test(storage.get(KEY)), "…and the log says why, without the vault name");
  p24.hideWindow(); fakeWin._visible=true; pickVault(home,false);
  ok(side._visible && !p24.hiddenMonitor.active, "★was minimized when it went to the tray (Obsidian restores the main window itself): its pop-outs come back too");
  p24.hideWindow(); pickVault(home+nodePath.sep,false);
  ok(fakeWin._visible, "a trailing separator does not matter");
  p24.hideWindow(); p24.onunload(); pickVault(home,false);
  ok(ipcEvents["vault-open"].length===0 && !fakeWin._visible, "onunload: no longer listening"); storage.clear();
  const p25=await startHiddenNow(null, { inApp:homeApp() }); pickVault(home,false); (log.listeners["show"]||[]).slice().forEach(fn=>fn());
  ok(fakeWin._visible && !p25.startHiddenPending && log.focusable===true, "★picked within 10 s of a hidden start: it comes up and stays"); p25.onunload();
  const plainHide=fakeWin.hide, listening=[]; fakeWin.hide=function(){ listening.push((ipcEvents["vault-open"]||[]).length); return plainHide.call(this); };
  storage.set(KEY,"[]"); resetStartHiddenConsumed(); const p28=await startHiddenNow(null, { inApp:homeApp() }); fakeWin.hide=plainHide;
  ok(listening[0]===1, "a hidden start listens before it hides the window: no pick is lost in between");
  fakeWin._visible=true; pickVault(home,false); (log.listeners["show"]||[]).slice().forEach(fn=>fn());
  ok(fakeWin._visible && !p28.startHiddenPending, "★picked while Electron is just showing the window that start hidden wants to hide: it stays"); p28.onunload();
  const ipcMain=remoteStub.ipcMain; delete remoteStub.ipcMain;
  const p26=await startHiddenNow(null, { argv:["obsidian"], inApp:homeApp() }); const tray26=p26.tray; p26.onunload(); remoteStub.ipcMain=ipcMain;
  const p27=await startHiddenNow(null, { argv:["obsidian"], inApp:mkApp({ getName(){ return "x"; }, adapter:{} }) });
  ok(tray26!==null && !ipcEvents["vault-open"].length && p27.tray!==null, "no ipcMain or no vault path: everything else still works"); p27.onunload();

  remoteStub.process = origRemoteProcess;
  resetStartHiddenConsumed();

  console.log(fail===0 ? "\nALL PASS" : `\n${fail} FAIL`);
  process.exit(fail===0?0:1);
})();
