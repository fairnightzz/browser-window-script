// End-to-end test for openbox, on a real Chrome.
//
//   node --experimental-websocket test/e2e.mjs              3 headless windows opened by openbox
//   node --experimental-websocket test/e2e.mjs --headful    the same in visible windows (they open on screen)
//   node --experimental-websocket test/e2e.mjs --attach DIR --port P --headful
//        openbox --attach to windows already open, e.g. from browser-window-script --openbox --url http://127.0.0.1:P/
//        (test/fake-proxy.mjs stands in for the paid proxy; see README)
//
// (--experimental-websocket is for Node 20; Node 22+ has WebSocket built in and ignores it.)
// Serves page.html, starts openbox, drives the LEADER through a second DevTools connection (those events are
// trusted, like real hardware input), and checks what the followers' pages actually received.
import { spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const OPENBOX = path.join(HERE, "..", "openbox.mjs");
const DATA = path.join(os.tmpdir(), "openbox-e2e");
const HEADFUL = process.argv.includes("--headful");
const ATTACH = process.argv.includes("--attach") ? process.argv[process.argv.indexOf("--attach") + 1] : null; // profiles folder of browser-window-script
const PROFILES = ATTACH || path.join(DATA, "profiles");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`); if (!ok) fails++; };

const page = readFileSync(path.join(HERE, "page.html"));
const FIXED_PORT = process.argv.includes("--port") ? Number(process.argv[process.argv.indexOf("--port") + 1]) : 0;
const srv = http.createServer((q, s) => { s.writeHead(200, { "content-type": "text/html" }); s.end(page); });
await new Promise((r) => srv.listen(FIXED_PORT, "127.0.0.1", r));
const url = `http://127.0.0.1:${srv.address().port}/`;

if (!ATTACH) rmSync(DATA, { recursive: true, force: true });
const obArgs = ATTACH ? ["--attach", ATTACH] : ["--windows", "3", "--url", url, "--data-dir", DATA, "--screen", "1500x900", ...(HEADFUL ? [] : ["--headless"])];
const ob = spawn("node", [OPENBOX, ...obArgs],
  { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, OPENBOX_DEBUG: "1" } });
let out = "";
ob.stdout.on("data", (d) => { out += d; process.stdout.write(`  [openbox] ${d.toString().replace(/\n(?=.)/g, "\n  [openbox] ")}`); });
const obExit = new Promise((r) => ob.on("exit", r));
for (let i = 0; i < 300 && !out.includes("Mirroring window"); i++) await sleep(100);
if (!out.includes("Mirroring window")) { console.log("openbox did not start"); ob.kill(); process.exit(1); }

// our own DevTools connection to each window
async function open(n) {
  const [port, p] = readFileSync(path.join(PROFILES, `window-${n}`, "DevToolsActivePort"), "utf8").split("\n");
  const ws = new WebSocket(`ws://127.0.0.1:${port}${p}`);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pend = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { const x = pend.get(d.id); pend.delete(d.id); d.error ? x.j(new Error(d.error.message)) : x.r(d.result); } };
  const raw = (method, params = {}, sessionId) => new Promise((r, j) => { const my = ++id; pend.set(my, { r, j }); ws.send(JSON.stringify({ id: my, method, params, sessionId })); setTimeout(() => { if (pend.has(my)) { pend.delete(my); j(new Error(`window ${n}: ${method} timed out`)); } }, 5000); });
  const { targetInfos } = await raw("Target.getTargets");
  const tab = targetInfos.find((t) => t.type === "page");
  const { sessionId } = await raw("Target.attachToTarget", { targetId: tab.targetId, flatten: true });
  const send = (m, params) => raw(m, params, sessionId);
  const ev = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true })).result.value;
  for (let i = 0; i < 100 && !(await ev("typeof __log === 'object' && document.readyState === 'complete'")); i++) await sleep(100);
  return { n, raw, send, ev, tab, log: async () => JSON.parse(await ev("JSON.stringify(__log.splice(0))")) };
}
const [L, F2, F3] = await Promise.all([1, 2, 3].map(open));
if (ATTACH) { for (const w of [L, F2, F3]) await w.send("Page.navigate", { url }); await sleep(1500); for (const w of [L, F2, F3]) for (let i = 0; i < 50 && !(await w.ev("typeof __log === 'object'")); i++) await sleep(100); }
const followers = [F2, F3];
const clearAll = async () => { for (const w of [L, F2, F3]) await w.log(); };
const mouse = (p) => L.send("Input.dispatchMouseEvent", p);
const key = (type, k, code, kc, extra = {}) => L.send("Input.dispatchKeyEvent", { type, key: k, code, windowsVirtualKeyCode: kc, nativeVirtualKeyCode: kc, ...extra });
const types = (log) => log.map((e) => e.type).join(",");

await clearAll();
// A. move
await mouse({ type: "mouseMoved", x: 100, y: 50 });
await sleep(200);
for (const f of followers) {
  const lg = await f.log();
  const pm = lg.find((e) => e.type === "pointermove");
  check(`A move reaches window ${f.n}`, pm && pm.trusted && Math.abs(pm.x - 100) <= 1 && Math.abs(pm.y - 50) <= 1, JSON.stringify(pm));
}
// B. click into the text box
await clearAll();
await mouse({ type: "mouseMoved", x: 60, y: 35 });
await mouse({ type: "mousePressed", x: 60, y: 35, button: "left", buttons: 1, clickCount: 1 });
await mouse({ type: "mouseReleased", x: 60, y: 35, button: "left", buttons: 0, clickCount: 1 });
await sleep(200);
for (const f of followers) {
  const lg = await f.log();
  const seq = lg.filter((e) => ["mousedown", "mouseup", "click"].includes(e.type));
  check(`B click reaches window ${f.n}`, types(seq) === "mousedown,mouseup,click" && seq.every((e) => e.trusted), types(seq));
  check(`B click focuses the box in window ${f.n}`, (await f.ev("document.activeElement.id")) === "txt");
}
// F. wheel
await clearAll();
await Promise.race([mouse({ type: "mouseWheel", x: 300, y: 300, deltaX: 0, deltaY: 120 }), sleep(300)]);
await sleep(200);
for (const f of followers) { const w = (await f.log()).find((e) => e.type === "wheel"); check(`F wheel in window ${f.n}`, w && w.dy === 120, JSON.stringify(w)); }
// C. type "Hi!x", then Backspace -> "Hi!"
await clearAll();
// headless Chrome stops confirming mouse moves and wheel after a real Shift key press (measured), so
// headless runs send the capitals with the Shift modifier but without pressing the Shift key itself
const shiftKey = (type) => HEADFUL ? key(type, "Shift", "ShiftLeft", 16, { location: 1, ...(type === "keyUp" ? {} : { modifiers: 8 }) }) : null;
await shiftKey("rawKeyDown");
await key("keyDown", "H", "KeyH", 72, { text: "H", modifiers: 8 });
await key("keyUp", "H", "KeyH", 72, { modifiers: 8 });
await shiftKey("keyUp");
await key("keyDown", "i", "KeyI", 73, { text: "i" }); await key("keyUp", "i", "KeyI", 73);
await shiftKey("rawKeyDown");
await key("keyDown", "!", "Digit1", 49, { text: "!", modifiers: 8 }); await key("keyUp", "!", "Digit1", 49, { modifiers: 8 });
await shiftKey("keyUp");
await key("keyDown", "x", "KeyX", 88, { text: "x" }); await key("keyUp", "x", "KeyX", 88);
await key("rawKeyDown", "Backspace", "Backspace", 8); await key("keyUp", "Backspace", "Backspace", 8);
await sleep(300);
const leaderVal = await L.ev("txt.value");
for (const f of followers) check(`C typing in window ${f.n} matches the leader`, (await f.ev("txt.value")) === leaderVal, `leader "${leaderVal}", window ${f.n} "${await f.ev("txt.value")}"`);
check("C leader text is Hi! (Backspace works)", leaderVal === "Hi!", leaderVal);
// D. double click
await clearAll();
for (const c of [1, 2]) {
  await mouse({ type: "mousePressed", x: 400, y: 300, button: "left", buttons: 1, clickCount: c });
  await mouse({ type: "mouseReleased", x: 400, y: 300, button: "left", buttons: 0, clickCount: c });
}
await sleep(200);
for (const f of followers) check(`D double-click in window ${f.n}`, (await f.log()).some((e) => e.type === "dblclick"));
// E. right click
await clearAll();
await mouse({ type: "mousePressed", x: 400, y: 300, button: "right", buttons: 2, clickCount: 1 });
await mouse({ type: "mouseReleased", x: 400, y: 300, button: "right", buttons: 0, clickCount: 1 });
await sleep(200);
for (const f of followers) check(`E right-click in window ${f.n}`, (await f.log()).some((e) => e.type === "contextmenu" && e.button === 2));
// G. drag
await clearAll();
await mouse({ type: "mouseMoved", x: 300, y: 300 });
await mouse({ type: "mousePressed", x: 300, y: 300, button: "left", buttons: 1, clickCount: 1 });
for (let i = 1; i <= 5; i++) await mouse({ type: "mouseMoved", x: 300 + i * 10, y: 300 + i * 4, button: "left", buttons: 1 });
await mouse({ type: "mouseReleased", x: 350, y: 320, button: "left", buttons: 0, clickCount: 1 });
await sleep(200);
for (const f of followers) {
  const lg = await f.log();
  const dragMoves = lg.filter((e) => e.type === "pointermove" && e.buttons === 1);
  const up = lg.find((e) => e.type === "mouseup");
  check(`G drag in window ${f.n}`, dragMoves.length >= 1 && up && Math.abs(up.x - 350) <= 1, `${dragMoves.length} drag moves, up at ${up?.x},${up?.y}`);
}
// H0. focus moving between elements in the leader must not let go of held keys in the followers
await clearAll();
await key("keyDown", "w", "KeyW", 87, { text: "w" });
await L.ev("txt.focus(); txt.blur()");
await sleep(400);
for (const f of followers) {
  const lg = (await f.log()).filter((e) => e.type.startsWith("key"));
  check(`H0 an element losing focus keeps W held in window ${f.n}`, lg.some((e) => e.type === "keydown") && !lg.some((e) => e.type === "keyup"), lg.map((e) => `${e.type}:${e.code}`).join(" "));
}
await key("keyUp", "w", "KeyW", 87);
await sleep(300);
// H1. window 1 losing focus lets go of held keys (visible windows only: headless has no window focus)
if (HEADFUL) {
  await clearAll();
  await key("keyDown", "w", "KeyW", 87, { text: "w" });
  await sleep(150);
  await F2.send("Page.bringToFront");
  await sleep(400);
  for (const f of followers) {
    const lg = (await f.log()).filter((e) => e.type.startsWith("key"));
    check(`H1 window 1 losing focus releases W in window ${f.n}`, lg.some((e) => e.type === "keyup" && e.code === "KeyW"), lg.map((e) => `${e.type}:${e.code}`).join(" ") || "no key events");
  }
  await L.send("Page.bringToFront");
  await key("keyUp", "w", "KeyW", 87);
  await sleep(300);
}
// H. pause lets go of held keys, ignores input while paused, resume works
await clearAll();
await key("keyDown", "w", "KeyW", 87, { text: "w" });
await sleep(150);
ob.stdin.write("p\n");
await sleep(300);
await key("keyDown", "a", "KeyA", 65, { text: "a" }); await key("keyUp", "a", "KeyA", 65);
await key("keyUp", "w", "KeyW", 87);
await sleep(1200);
for (const f of followers) {
  const lg = (await f.log()).filter((e) => e.type.startsWith("key"));
  check(`H pause releases held W in window ${f.n}`, types(lg) === "keydown,keypress,keyup" && lg[2].code === "KeyW", lg.map((e) => `${e.type}:${e.code}`).join(" ") || "no key events");
}
ob.stdin.write("p\n");
await sleep(300);
await key("keyDown", "d", "KeyD", 68, { text: "d" }); await key("keyUp", "d", "KeyD", 68);
await sleep(200);
for (const f of followers) check(`H resume mirrors again in window ${f.n}`, (await f.log()).some((e) => e.type === "keydown" && e.code === "KeyD"));
// I. leader reload keeps mirroring
await L.send("Page.reload");
await sleep(1500);
await clearAll();
await mouse({ type: "mouseMoved", x: 222, y: 111 });
await sleep(200);
for (const f of followers) check(`I after leader reload, window ${f.n} still follows`, (await f.log()).some((e) => e.type === "pointermove" && Math.abs(e.x - 222) <= 1));
// J. different window size: positions scale
const { windowId } = await F3.raw("Browser.getWindowForTarget", { targetId: F3.tab.targetId });
await F3.raw("Browser.setWindowBounds", { windowId, bounds: { width: 600, height: 400 } });
await sleep(1600); // openbox re-reads sizes every second
const [lw, lh] = await L.ev("[innerWidth, innerHeight]");
const [fw, fh] = await F3.ev("[innerWidth, innerHeight]");
await clearAll();
await mouse({ type: "mouseMoved", x: lw / 2, y: lh / 4 });
await sleep(200);
{
  const pm = (await F3.log()).find((e) => e.type === "pointermove");
  check("J smaller window gets the scaled position", pm && Math.abs(pm.x - fw / 2) <= 2 && Math.abs(pm.y - fh / 4) <= 2,
    `leader ${lw}x${lh}, window 3 ${fw}x${fh}, got ${pm?.x},${pm?.y}, want ${fw / 2},${fh / 4}`);
}
// K. a page that swallows every event in the capture phase is still mirrored
for (const w of [L, F2, F3]) await w.send("Page.navigate", { url: url + "?cancel" });
await sleep(1500);
await clearAll();
await mouse({ type: "mouseMoved", x: 150, y: 150 });
await mouse({ type: "mousePressed", x: 150, y: 150, button: "left", buttons: 1, clickCount: 1 });
await mouse({ type: "mouseReleased", x: 150, y: 150, button: "left", buttons: 0, clickCount: 1 });
await key("keyDown", "w", "KeyW", 87, { text: "w" }); await key("keyUp", "w", "KeyW", 87);
await sleep(200);
for (const f of followers) {
  const t = types((await f.log()).filter((e) => !["mousedown", "mouseup", "click", "keypress"].includes(e.type)));
  check(`K hostile page still mirrored into window ${f.n}`, t.includes("pointerdown") && t.includes("pointerup") && t.includes("keydown") && t.includes("keyup"), t);
}
// latency: a burst of moves, compare leader and follower timestamps
await clearAll();
for (let i = 0; i < 40; i++) { await mouse({ type: "mouseMoved", x: 100 + i * 5, y: 200 }); await sleep(8); }
await sleep(300);
{
  const lt = Object.fromEntries((await L.log()).filter((e) => e.type === "pointermove").map((e) => [e.x, e.t]));
  const ft = (await F2.log()).filter((e) => e.type === "pointermove" && lt[e.x] !== undefined).map((e) => e.t - lt[e.x]);
  ft.sort((a, b) => a - b);
  console.log(`      latency leader->window 2 over ${ft.length} moves: median ${ft[ft.length >> 1]} ms, max ${ft[ft.length - 1]} ms`);
}
// L. a follower closing does not stop the others
await F2.raw("Target.closeTarget", { targetId: F2.tab.targetId });
await sleep(500);
await clearAll().catch(() => {});
await F3.log();
await mouse({ type: "mouseMoved", x: 77, y: 77 });
await sleep(200);
check("L window 2 closed, window 3 still follows", (await F3.log()).some((e) => e.type === "pointermove"));
check("L openbox reported the closed window", out.includes("window 2 was closed"));
// M. quit (lets go of held keys first; in attach mode the windows stay open, so that can be checked)
await F3.log();
await key("keyDown", "w", "KeyW", 87, { text: "w" });
await sleep(300);
ob.stdin.write("q\n");
const code = await Promise.race([obExit, sleep(8000).then(() => "timeout")]);
if (ATTACH) {
  const lg = (await F3.log()).filter((e) => e.type.startsWith("key"));
  check("M quitting releases W in window 3", lg.some((e) => e.type === "keyup" && e.code === "KeyW"), lg.map((e) => `${e.type}:${e.code}`).join(" ") || "no key events");
}
check(ATTACH ? "M q quits openbox" : "M q quits and closes the windows", code === 0, `exit ${code}`);
srv.close();
console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
