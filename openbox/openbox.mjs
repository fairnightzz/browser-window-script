#!/usr/bin/env node
// openbox: mirror your mouse and keyboard from one Chrome window into the others.
//
// You use the leader window (window 1, top-left) as normal. What your mouse and keyboard do in its page is
// replayed into the page of every other window. Each event is sent to one specific tab over Chrome's
// DevTools protocol, so nothing lands on whatever app happens to be in front, and macOS needs no
// Accessibility permission.
//
//   node openbox.mjs --windows 3 --url example.com   open 3 windows, mirror window 1 into windows 2 and 3
//   node openbox.mjs --attach                        mirror the windows browser-window-script opened with --openbox
//   node openbox.mjs --help                          all options
//
// Needs Node.js 18+ and Google Chrome (or Edge / Chromium). Nothing else to install.

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const IS_WIN = process.platform === "win32";
const BWS_PROFILES = path.join(os.homedir(), ".browser-window-script", "profiles");

const HELP = `openbox - mirror mouse and keyboard from one Chrome window into the others

usage:
  node openbox.mjs [--windows N] [--url LINK]   open N windows (asks if not given) and mirror window 1
  node openbox.mjs --attach [FOLDER]            mirror windows that are already open from
                                                browser-window-script --openbox
                                                (FOLDER is its profiles folder, default ${BWS_PROFILES})

  --leader N        the window you play in (default 1, the top-left one)
  --screen WxH      screen size used to tile the windows (detected automatically)
  --browser PATH    browser executable, if Chrome is not found automatically

While it runs, type in this terminal:
  p then Enter      pause / resume mirroring (keys and buttons held in the other windows are let go)
  q then Enter      quit (Ctrl-C works too)

Only the leader's page is mirrored: not its address bar, tabs or menus, and not what happens inside frames
from other sites embedded in the page (for example a "Verify you are human" check). Do those in each
window yourself.`;

// ---------------------------------------------------------------- options
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n) => {
  const i = argv.indexOf(`--${n}`), v = argv[i + 1];
  return i >= 0 && v !== undefined && !v.startsWith("--") ? v : undefined;
};
if (flag("help") || flag("h")) { console.log(HELP); process.exit(0); }
const DATA_DIR = path.resolve(opt("data-dir") || path.join(os.homedir(), ".openbox"));
const DEBUG = !!process.env.OPENBOX_DEBUG;
const ACK_WAIT_MS = 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const die = (msg) => { console.error(`\n${msg}`); stop("error", 1); };

// ---------------------------------------------------------------- a minimal WebSocket client
// Enough for the DevTools protocol on 127.0.0.1: text frames, fragmentation, ping/pong, close.
// A Chrome whose remote debugging was switched on at chrome://inspect/#remote-debugging (instead of with
// --remote-debugging-port) asks its user to Allow each connection, and holds the handshake until they do.
// onWaiting is called once the connection is open but unanswered for a moment, i.e. Chrome is asking.
function wsConnect(url, { timeoutMs = 5000, onWaiting } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
      host: u.hostname, port: u.port, path: u.pathname,
      headers: {
        Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
      },
    });
    let asking = null;
    req.on("socket", (s) => s.once("connect", () => { if (onWaiting) asking = setTimeout(onWaiting, 1500); }));
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error("the browser did not answer"), { timedOut: true })));
    req.on("upgrade", (res, socket, head) => { clearTimeout(asking); resolve(new WS(socket, head)); });
    req.on("response", (res) => { clearTimeout(asking); res.resume(); reject(new Error(`the browser refused (HTTP ${res.statusCode})`)); });
    req.on("error", (e) => { clearTimeout(asking); reject(e); });
    req.end();
  });
}

class WS extends EventEmitter {
  constructor(socket, head) {
    super();
    Object.assign(this, { socket, buf: head, frags: [], open: true });
    socket.setTimeout(0);
    socket.setNoDelay(true);
    socket.on("data", (d) => { this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d; this.parse(); });
    socket.on("close", () => { this.open = false; this.emit("close"); });
    socket.on("error", () => {});
    if (head.length) setImmediate(() => this.parse());
  }
  parse() {
    while (this.buf.length >= 2) {
      const b = this.buf;
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
      if (b.length < off + len) return;
      const op = b[0] & 0x0f, fin = b[0] & 0x80, data = b.subarray(off, off + len);
      this.buf = b.subarray(off + len);
      if (op === 8) { this.close(); return; }
      if (op === 9) { this.frame(10, data); continue; }
      if (op > 2) continue;
      this.frags.push(data);
      if (fin) { const msg = Buffer.concat(this.frags).toString("utf8"); this.frags = []; this.emit("message", msg); }
    }
  }
  frame(op, data) {
    if (!this.open) throw new Error("the browser connection is closed");
    const n = data.length, mask = randomBytes(4);
    let head;
    if (n < 126) head = Buffer.from([0x80 | op, 0x80 | n]);
    else if (n < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 0x80 | 126; head.writeUInt16BE(n, 2); }
    else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(n), 2); }
    const body = Buffer.alloc(n);
    for (let i = 0; i < n; i++) body[i] = data[i] ^ mask[i & 3];
    this.socket.write(Buffer.concat([head, mask, body]));
  }
  send(text) { this.frame(1, Buffer.from(text)); }
  close() { this.open = false; this.socket.end(); }
}

// ---------------------------------------------------------------- DevTools protocol
class CDP extends EventEmitter {
  constructor(ws) {
    super();
    Object.assign(this, { ws, id: 0, pending: new Map() });
    ws.on("message", (s) => {
      const m = JSON.parse(s);
      if (m.id === undefined) return this.emit(m.method, m.params, m.sessionId);
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (p) m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    });
    ws.on("close", () => {
      for (const p of this.pending.values()) p.reject(new Error("the browser connection closed"));
      this.pending.clear();
      this.emit("close");
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }
      catch (e) { this.pending.delete(id); reject(e); }
    });
  }
}

// Chrome started with --remote-debugging-port=0 picks a free port and writes it, with the browser's
// WebSocket path, to DevToolsActivePort in its profile folder. Connect there and attach to its tab.
async function connect(w, waitMs, allowMs = 5000) {
  const file = path.join(w.profile, "DevToolsActivePort");
  const deadline = Date.now() + waitMs;
  let lines;
  for (;;) {
    try { lines = readFileSync(file, "utf8").split("\n").map((s) => s.trim()); if (lines[1]) break; } catch {}
    if (Date.now() > deadline) throw new Error("not linked for openbox");
    await sleep(150);
  }
  let ws, asked = false;
  const onWaiting = () => { asked = true; console.log(`  window ${w.n}  Chrome is asking: click "Allow" in that window`); };
  try { ws = await wsConnect(`ws://127.0.0.1:${lines[0]}${lines[1]}`, { timeoutMs: allowMs, onWaiting }); }
  catch (e) {
    if (!asked) throw new Error("not open");
    throw new Error(e.timedOut ? `"Allow" was not clicked within ${Math.round(allowMs / 1000)} s` : "the connection was not allowed");
  }
  w.cdp = new CDP(ws);
  for (;;) {
    const { targetInfos } = await w.cdp.send("Target.getTargets");
    const pages = targetInfos.filter((t) => t.type === "page" && !/^(devtools|chrome-extension):/.test(t.url));
    // the web page, not a chrome:// tab such as the one used to switch remote debugging on
    const tab = pages.find((t) => !/^chrome(-untrusted)?:/.test(t.url)) || pages[0];
    if (tab) {
      const { sessionId } = await w.cdp.send("Target.attachToTarget", { targetId: tab.targetId, flatten: true });
      w.sessionId = sessionId;
      break;
    }
    if (Date.now() > deadline) throw new Error("it has no open tab");
    await sleep(150);
  }
  w.send = (method, params) => w.cdp.send(method, params, w.sessionId);
  const lost = () => {
    if (w.gone) return;
    w.gone = true;
    if (w === leader) stop(`window ${w.n}, the leader, was closed`);
    else if (!stopping) console.log(`window ${w.n} was closed; still mirroring into the others`);
  };
  w.cdp.on("Target.detachedFromTarget", (p) => { if (p.sessionId === w.sessionId) lost(); });
  w.cdp.on("close", lost);
}

// ---------------------------------------------------------------- capturing input in the leader
// Runs inside the leader's page, in an isolated world: the page cannot see it or remove its listeners.
// Capture-phase listeners on window, added before any page script runs, see every event the page gets.
// Pointer events rather than mouse events, because a page can cancel the mouse events but not these.
// openbox hands it a function to call (the binding) only once each page has loaded, so until then the
// events wait in a queue. Running it again just delivers the queue.
function capture(binding) {
  if (window !== window.top) return; // top frame only: coordinates are the viewport's
  const on = `${binding}_on`;
  if (window[on]) return window[on]();
  const q = [];
  const flush = () => {
    const deliver = window[binding];
    if (typeof deliver !== "function") return;
    try { while (q.length) deliver(q.shift()); } catch {}
  };
  window[on] = flush;
  const send = (o) => { q.push(JSON.stringify(o)); if (q.length > 500) q.shift(); flush(); };
  const mods = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
  const o = { capture: true, passive: true };
  const pointer = (e) => {
    if (!e.isTrusted || e.pointerType !== "mouse") return;
    send({ t: "p", x: e.clientX, y: e.clientY, b: e.buttons, m: mods(e), w: innerWidth, h: innerHeight });
  };
  for (const type of ["pointerdown", "pointermove", "pointerup"]) addEventListener(type, pointer, o);
  addEventListener("wheel", (e) => {
    if (!e.isTrusted) return;
    const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? innerHeight : 1; // lines / pages to pixels
    send({ t: "w", x: e.clientX, y: e.clientY, dx: e.deltaX * k, dy: e.deltaY * k, m: mods(e), w: innerWidth, h: innerHeight });
  }, o);
  const key = (e) => {
    if (!e.isTrusted || e.isComposing) return;
    send({ t: e.type === "keydown" ? "kd" : "ku", key: e.key, code: e.code, kc: e.keyCode, loc: e.location, rep: e.repeat, m: mods(e) });
  };
  addEventListener("keydown", key, o);
  addEventListener("keyup", key, o);
  // the window itself losing focus; in the capture phase every element's blur passes through here too
  addEventListener("blur", (e) => { if (e.isTrusted && e.target === window) send({ t: "blur" }); }, o);
  flush();
}

// Measured on Chrome 158: a binding given by world name only reaches isolated worlds once the Runtime domain
// is enabled, and that is the part of DevTools pages can most easily notice. So the Runtime domain stays off
// and the binding goes to the world's context directly, once per page load: asking for the world by name
// again returns the context the start-of-page script already runs in.
async function installCapture(w) {
  const tag = randomBytes(4).toString("hex"); // unique per run, so a world left over from an earlier run stays deaf
  const binding = `__openbox_${tag}`, world = `openbox_${tag}`;
  const source = `(${capture})(${JSON.stringify(binding)})`;
  w.cdp.on("Runtime.bindingCalled", (p, sid) => {
    if (sid !== w.sessionId || p.name !== binding) return;
    let e;
    try { e = JSON.parse(p.payload); } catch { return; }
    onLeaderEvent(e);
  });
  let byName = false; // fallback for a browser that refuses bindings by context
  const bind = async () => {
    try {
      const { frameTree } = await w.send("Page.getFrameTree");
      const { executionContextId: contextId } = await w.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: world });
      if (!byName) {
        try { await w.send("Runtime.addBinding", { name: binding, executionContextId: contextId }); }
        catch {
          byName = true;
          await w.send("Runtime.enable");
          await w.send("Runtime.addBinding", { name: binding, executionContextName: world });
        }
      }
      await w.send("Runtime.evaluate", { expression: source, contextId }); // installs it on a page already open, then delivers the queue
    } catch {} // the page navigated meanwhile: the next frameNavigated binds the new one
  };
  w.cdp.on("Page.frameNavigated", (p, sid) => { if (sid === w.sessionId && !p.frame.parentId) bind(); });
  await w.send("Page.enable"); // needed for start-of-page scripts and navigation events
  await w.send("Page.addScriptToEvaluateOnNewDocument", { source, worldName: world });
  await bind();
}

// ---------------------------------------------------------------- replaying it in the followers
const ALT = 1, CTRL = 2, META = 4;
const BUTTONS = [[1, "left"], [2, "right"], [4, "middle"], [8, "back"], [16, "forward"]];
const state = {
  buttons: 0,              // mouse buttons the followers have been told are down
  keys: new Map(),         // keys the followers have been told are down, by code
  pos: { fx: 0.5, fy: 0.5 }, // last pointer position, as a fraction of the leader's viewport
  press: { at: 0, x: 0, y: 0, button: "", count: 0 },
};
let leader = null, followers = [], paused = false, stopping = false, launched = [];

function onLeaderEvent(e) {
  if (e.t === "blur") return releaseAll(); // the leader lost focus: it will not see the key-ups
  if (paused || stopping) return;
  if (e.t === "p" || e.t === "w") state.pos = { fx: e.x / e.w, fy: e.y / e.h };

  if (e.t === "p") {
    // Compare the buttons held now with what the followers were told, so chorded clicks work too
    let changed = false;
    for (const [bit, name] of BUTTONS) {
      if (!((e.b ^ state.buttons) & bit)) continue;
      changed = true;
      const down = !!(e.b & bit);
      state.buttons ^= bit;
      const p = state.press;
      if (down) {
        const now = Date.now();
        const again = p.button === name && now - p.at < 500 && Math.abs(e.x - p.x) < 5 && Math.abs(e.y - p.y) < 5;
        Object.assign(p, { at: now, x: e.x, y: e.y, button: name, count: again ? p.count + 1 : 1 });
      }
      mouse({ type: down ? "mousePressed" : "mouseReleased", button: name, buttons: state.buttons,
        clickCount: p.button === name ? p.count : 1, modifiers: e.m });
    }
    if (!changed) mouse({ type: "mouseMoved", button: heldButton(), buttons: state.buttons, modifiers: e.m }, true);
  } else if (e.t === "w") {
    mouse({ type: "mouseWheel", deltaX: e.dx, deltaY: e.dy, buttons: state.buttons, modifiers: e.m });
  } else if (e.t === "kd" || e.t === "ku") {
    const id = e.code || e.key;
    const p = { key: e.key, code: e.code, windowsVirtualKeyCode: e.kc, nativeVirtualKeyCode: e.kc,
      modifiers: e.m, location: e.loc, isKeypad: e.loc === 3 };
    if (e.t === "kd") {
      const text = e.key === "Enter" ? "\r" : [...e.key].length === 1 && !(e.m & (CTRL | META)) ? e.key : "";
      Object.assign(p, text ? { type: "keyDown", text, unmodifiedText: text } : { type: "rawKeyDown" }, { autoRepeat: !!e.rep });
      state.keys.set(id, p);
      broadcast("Input.dispatchKeyEvent", p);
    } else {
      if (!state.keys.delete(id)) return; // the followers never saw it go down (e.g. pressed while paused)
      broadcast("Input.dispatchKeyEvent", { ...p, type: "keyUp" });
      if (e.key === "Meta") releaseKeys(); // macOS sends no key-up for keys let go while Cmd is down
    }
  }
}

function heldButton() { return (BUTTONS.find(([bit]) => state.buttons & bit) || [0, "none"])[1]; }
function mouse(params, isMove = false) { broadcast("Input.dispatchMouseEvent", params, state.pos, isMove); }

function releaseKeys() {
  for (const p of state.keys.values())
    broadcast("Input.dispatchKeyEvent", { type: "keyUp", key: p.key, code: p.code, windowsVirtualKeyCode: p.windowsVirtualKeyCode,
      nativeVirtualKeyCode: p.nativeVirtualKeyCode, location: p.location, isKeypad: p.isKeypad });
  state.keys.clear();
}
function releaseAll() {
  releaseKeys();
  for (const [bit, name] of BUTTONS)
    if (state.buttons & bit) { state.buttons ^= bit; mouse({ type: "mouseReleased", button: name, buttons: state.buttons, clickCount: 1 }); }
}

// Keys, clicks and wheel go out at once: Chrome handles a tab's input events in the order they arrive.
// Only mouse moves wait for Chrome to confirm the last one, so moves that pile up while a window is busy
// collapse into the latest. A move still waiting goes out before the next click or key, so a click always
// lands where the pointer was. No wait is open-ended: headless Chrome 158 never confirms some events (a
// wheel or move after a Shift press, measured), and that must not freeze a window.
const pendingSends = new Set();
function broadcast(method, params, pos = null, isMove = false) {
  for (const f of followers) {
    if (f.gone) continue;
    const p = pos ? { ...params, x: +(pos.fx * f.size.w).toFixed(1), y: +(pos.fy * f.size.h).toFixed(1) } : params;
    if (isMove) {
      if (f.moving) f.nextMove = p;
      else sendMove(f, p);
      continue;
    }
    if (f.nextMove) { fire(f, "Input.dispatchMouseEvent", f.nextMove); f.nextMove = null; }
    fire(f, method, p);
  }
}
function fire(f, method, params) {
  const t0 = Date.now();
  const sent = f.send(method, params).then(
    () => { if (DEBUG && Date.now() - t0 > 50) console.log(`[debug] window ${f.n}: ${params.type} took ${Date.now() - t0} ms`); },
    (e) => { if (!f.gone && !f.errWarned) { f.errWarned = true; console.log(`window ${f.n}: ${e.message}`); } });
  const capped = Promise.race([sent, sleep(ACK_WAIT_MS)]);
  pendingSends.add(capped);
  capped.then(() => pendingSends.delete(capped));
  return capped;
}
function sendMove(f, params) {
  f.moving = true;
  fire(f, "Input.dispatchMouseEvent", params).then(() => {
    f.moving = false;
    if (f.nextMove && !f.gone) { const m = f.nextMove; f.nextMove = null; sendMove(f, m); }
  });
}
async function drained(ms) {
  await Promise.race([Promise.all([...pendingSends]), sleep(ms)]);
}

// The windows may differ in size: positions are sent as the same fraction of each window's page.
async function refreshSize(f) {
  try {
    const m = await f.send("Page.getLayoutMetrics");
    const v = m.cssLayoutViewport;
    if (v?.clientWidth > 0) f.size = { w: v.clientWidth, h: v.clientHeight };
  } catch {}
}

// ---------------------------------------------------------------- opening windows
function findBrowser() {
  if (opt("browser")) return existsSync(opt("browser")) ? opt("browser") : null;
  const c = [];
  if (process.platform === "darwin") {
    for (const base of ["/Applications", path.join(os.homedir(), "Applications")])
      c.push(`${base}/Google Chrome.app/Contents/MacOS/Google Chrome`);
    c.push("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "/Applications/Chromium.app/Contents/MacOS/Chromium");
  } else if (IS_WIN) {
    const bases = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean);
    for (const b of bases) c.push(path.join(b, "Google", "Chrome", "Application", "chrome.exe"));
    for (const b of bases) c.push(path.join(b, "Microsoft", "Edge", "Application", "msedge.exe"));
  } else {
    c.push("/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium");
  }
  return c.find((p) => existsSync(p)) || null;
}

function screenSize() {
  const o = opt("screen");
  if (o && /^\d+x\d+$/.test(o)) { const [w, h] = o.split("x").map(Number); return { w, h, top: 0 }; }
  try {
    if (process.platform === "darwin") {
      const r = spawnSync("system_profiler", ["SPDisplaysDataType"], { encoding: "utf8", timeout: 8000 });
      const m = r.stdout?.match(/UI Looks like: (\d+) x (\d+)/) || r.stdout?.match(/Resolution: (\d+) x (\d+)/);
      if (m) return { w: +m[1], h: +m[2] - 25, top: 25 };
    } else if (IS_WIN) {
      const ps = "Add-Type -AssemblyName System.Windows.Forms; $a=[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea; \"$($a.Width)x$($a.Height)\"";
      const r = spawnSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8", timeout: 10000 });
      const m = r.stdout?.match(/(\d+)x(\d+)/);
      if (m) return { w: +m[1], h: +m[2], top: 0 };
    }
  } catch {}
  return { w: 1920, h: 1040, top: 0 };
}

// Windows in the background must keep running at full speed, or the followers would lag or freeze
const KEEP_RUNNING = ["--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling"];

function launch(exe, n, total, scr, url) {
  const cols = Math.ceil(Math.sqrt(total)), rows = Math.ceil(total / cols);
  const cellW = Math.floor(scr.w / cols), cellH = Math.floor(scr.h / rows), i = n - 1;
  const profile = path.join(DATA_DIR, "profiles", `window-${n}`);
  mkdirSync(profile, { recursive: true });
  rmSync(path.join(profile, "DevToolsActivePort"), { force: true }); // a stale one would point at a dead port
  const args = [
    `--user-data-dir=${profile}`,
    "--remote-debugging-port=0", // a free port on 127.0.0.1 only
    `--window-position=${(i % cols) * cellW},${Math.floor(i / cols) * cellH + scr.top}`,
    `--window-size=${Math.max(480, cellW)},${Math.max(360, cellH)}`,
    "--no-first-run", "--no-default-browser-check", "--hide-crash-restore-bubble",
    ...KEEP_RUNNING,
  ];
  if (flag("headless")) args.push("--headless=new"); // for testing the script only
  args.push(url);
  const w = { n, profile };
  w.proc = spawn(exe, args, { stdio: "ignore" });
  w.proc.on("exit", () => { w.exited = true; });
  w.proc.on("error", () => { w.exited = true; });
  launched.push(w);
  return w;
}

function normaliseUrl(s) {
  s = s.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  try { const u = new URL(s); if (!/^https?:$/.test(u.protocol)) throw 0; return u.href; } catch { return null; }
}

// ---------------------------------------------------------------- start and stop
const rl = readline.createInterface({ input: process.stdin, terminal: false });
const ask = (q, def) => new Promise((resolve) => {
  rl.question(def ? `${q} [${def}]: ` : `${q}: `, (a) => resolve(a.trim() || def || ""));
  rl.once("close", () => resolve(def || ""));
});

async function stop(reason, code = 0) {
  if (stopping) return;
  stopping = true;
  if (leader || launched.length) console.log(`\nStopping (${reason})...`);
  releaseAll(); // never leave a key or button held down in a window
  await drained(1500);
  for (const w of launched) await Promise.race([w.cdp?.send("Browser.close").catch(() => {}), sleep(1000)]);
  for (let i = 0; i < 30 && launched.some((w) => !w.exited); i++) await sleep(100);
  for (const w of launched) if (!w.exited) try { w.proc.kill("SIGKILL"); } catch {}
  process.exit(code);
}
process.on("SIGINT", () => stop("Ctrl-C"));
process.on("SIGTERM", () => stop("stopped"));
process.on("uncaughtException", (e) => { console.error(e); stop(`error: ${e.message}`, 1); });

async function main() {
  console.log("openbox\n");
  let wins;
  if (flag("attach")) {
    const dir = path.resolve(opt("attach") || BWS_PROFILES);
    const num = (d) => Number(d.split("-")[1]);
    const names = existsSync(dir) ? readdirSync(dir).filter((d) => /^window-\d+$/.test(d)).sort((a, b) => num(a) - num(b)) : [];
    wins = names.map((d) => ({ n: num(d), profile: path.join(dir, d) }));
    const results = await Promise.allSettled(wins.map((w) => connect(w, 0, 120000)));
    results.forEach((r, i) => console.log(`  window ${wins[i].n}  ${r.status === "fulfilled" ? "connected" : r.reason.message}`));
    wins = wins.filter((w, i) => results[i].status === "fulfilled");
    if (wins.length < 2)
      return die(`Need at least two linked windows to mirror between, found ${wins.length} in ${dir}.\n\n`
        + "To link windows that are already open: in each one, open a new tab, go to chrome://inspect/#remote-debugging\n"
        + "and tick \"Allow remote debugging for this browser instance\". Then run this again and click \"Allow\" in each window.\n"
        + "To link them as they open: answer yes to \"Link the windows for openbox\" in browser-window-script.");
  } else {
    const exe = findBrowser();
    if (!exe) return die("Could not find Google Chrome. Install it, or pass its path with --browser.");
    const count = Number(opt("windows") ?? await ask("How many windows", "2"));
    if (!Number.isInteger(count) || count < 2 || count > 20) return die("The number of windows must be a whole number from 2 to 20.");
    const raw = opt("url") ?? await ask("Link to open in every window");
    const url = normaliseUrl(raw);
    if (!url) return die(`"${raw}" is not a web address. Example: https://example.com`);
    const scr = screenSize();
    wins = Array.from({ length: count }, (_, i) => launch(exe, i + 1, count, scr, url));
    try { await Promise.all(wins.map((w) => connect(w, 20000))); }
    catch (e) { return die(`A window did not start properly: ${e.message}`); }
  }

  leader = wins.find((w) => w.n === Number(opt("leader") ?? 1)) || wins[0];
  followers = wins.filter((w) => w !== leader);
  for (const f of followers) {
    // so pages that pause or ignore keys when their window is not focused keep playing along
    await f.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
    await refreshSize(f);
    f.size ||= { w: 1, h: 1 };
  }
  setInterval(() => followers.forEach(refreshSize), 1000);
  await installCapture(leader);
  // show the mirrored tab in every window (a chrome:// tab may be in front), leader last so it ends up on top
  for (const w of [...followers, leader]) await w.send("Page.bringToFront").catch(() => {});

  console.log(`\nMirroring window ${leader.n} into window${followers.length > 1 ? "s" : ""} ${followers.map((f) => f.n).join(", ")}.`);
  console.log(`Use window ${leader.n}${leader.n === 1 ? " (top-left)" : ""}. Type p + Enter here to pause or resume, q + Enter to quit.`);
  if (launched.length) console.log("Quitting closes the windows.");

  rl.on("line", (l) => {
    const c = l.trim().toLowerCase();
    if (c === "q") stop("quit");
    else if (c === "p") {
      paused = !paused;
      if (paused) releaseAll();
      console.log(paused ? "Paused: the other windows are yours to use one by one. p + Enter to mirror again." : "Mirroring again.");
    } else if (c) console.log("p + Enter: pause / resume    q + Enter: quit");
  });
}

main().catch((e) => { console.error(e); stop(`error: ${e.message}`, 1); });
