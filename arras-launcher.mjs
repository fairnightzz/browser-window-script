#!/usr/bin/env node
// arras proxy launcher
//
// Opens several browser windows on arras.io, each going out through its own Oxylabs proxy IP, for
// servers where arras allows several tanks per player (e.g. sandbox). You play every window yourself:
// this tool never clicks, types or sends input to the game.
//
//   node arras-launcher.mjs                 asks for everything
//   node arras-launcher.mjs --help          all options
//
// Needs: Node.js 18+ and Google Chrome (or Microsoft Edge on Windows). No other installs.

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import tls from "node:tls";

const HELP = `arras proxy launcher - one browser window per Oxylabs proxy IP

usage: node arras-launcher.mjs [options]        (with no options it asks for everything)

  --windows N        how many windows to open
  --server CODE      arras server code: the part after # in the arras.io address
  --type TYPE        isp (default) | dedicated-isp | datacenter | residential
  --first-port P     first proxy port to use (default 8001; window 2 uses P+1, ...)
  --screen WxH       screen size used to tile the windows (detected automatically)
  --browser PATH     browser executable, if Chrome/Edge is not found automatically
  --reset            ignore the saved login and ask again
  --minutes M        close everything after M minutes (default: run until you press Enter)

Login can also come from the environment: OXYLABS_USER and OXYLABS_PASS.
Saved settings and the per-window browser profiles live in ${path.join(os.homedir(), ".arras-proxy-launcher")}`;

// ---------------------------------------------------------------- options
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined; };
if (flag("help") || flag("h")) { console.log(HELP); process.exit(0); }

const DATA_DIR = path.resolve(opt("data-dir") || path.join(os.homedir(), ".arras-proxy-launcher"));
const CONFIG = path.join(DATA_DIR, "config.json");
const PROFILES = path.join(DATA_DIR, "profiles");
const IS_WIN = process.platform === "win32";

const TYPES = [
  { key: "isp", label: "ISP proxies", host: "isp.oxylabs.io", port: 8001, prefix: "user-" },
  { key: "dedicated-isp", label: "Dedicated ISP proxies", host: "disp.oxylabs.io", port: 8001, prefix: "user-" },
  { key: "datacenter", label: "Datacenter proxies", host: "dc.oxylabs.io", port: 8001, prefix: "user-" },
  { key: "residential", label: "Residential proxies", host: "pr.oxylabs.io", port: 7777, prefix: "customer-", sticky: true },
];

// Only these hosts go through the proxy. Everything else (ads, trackers, the browser's own background
// downloads - about 130 MB on a new profile) is refused locally: never billed, never sent from your IP.
const ALLOW = ["arras.io", "uvwx.xyz", "challenges.cloudflare.com", "ip.oxylabs.io", "fonts.googleapis.com", "fonts.gstatic.com"];
const isAllowed = (h) => ALLOW.some((a) => h === a || h.endsWith("." + a));
const isGame = (h) => h === "uvwx.xyz" || h.endsWith(".uvwx.xyz");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const die = (msg) => { console.error(`\n${msg}`); process.exit(1); };
const mb = (b) => `${(b / 1e6).toFixed(1)} MB`;

// ---------------------------------------------------------------- terminal input
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
let muted = false;
const writeOut = rl._writeToOutput?.bind(rl);
if (writeOut) rl._writeToOutput = (s) => { if (!muted) writeOut(s); };
const lineQueue = [];
let lineWaiter = null, inputClosed = false;
rl.on("line", (l) => { if (lineWaiter) { const w = lineWaiter; lineWaiter = null; w(l); } else lineQueue.push(l); });
rl.on("close", () => { inputClosed = true; if (lineWaiter) { const w = lineWaiter; lineWaiter = null; w(null); } });
rl.on("SIGINT", () => process.emit("SIGINT"));
const nextLine = () => lineQueue.length ? Promise.resolve(lineQueue.shift())
  : inputClosed ? Promise.resolve(null) : new Promise((r) => (lineWaiter = r));

async function ask(question, def) {
  rl.setPrompt(def !== undefined && def !== "" ? `${question} [${def}]: ` : `${question}: `);
  rl.prompt();
  const l = await nextLine();
  if (l === null) die("Input ended before all questions were answered.");
  if (!process.stdin.isTTY) process.stdout.write("\n");
  return l.trim() || (def ?? "");
}
async function askSecret(question) {
  rl.setPrompt(`${question}: `);
  rl.prompt();
  muted = !!process.stdin.isTTY;
  const l = await nextLine();
  muted = false;
  process.stdout.write("\n");
  if (l === null) die("Input ended before all questions were answered.");
  return l.trim();
}

// ---------------------------------------------------------------- settings
function readConfig() {
  try { return JSON.parse(readFileSync(CONFIG, "utf8")); } catch { return null; }
}
function saveConfig(c) {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(CONFIG, JSON.stringify(c, null, 2));
  try { chmodSync(CONFIG, 0o600); } catch {}
}

async function getSettings() {
  const saved = flag("reset") ? null : readConfig();
  let user = process.env.OXYLABS_USER, pass = process.env.OXYLABS_PASS, typeKey = opt("type");
  let usingSaved = false;

  if (!(user && pass) && saved?.user && saved?.pass) {
    const a = await ask(`Use the saved login for ${saved.user}? (Y/n)`, "Y");
    if (!/^n/i.test(a)) { user = saved.user; pass = saved.pass; typeKey ||= saved.type; usingSaved = true; }
  }
  if (!user) user = await ask("Oxylabs proxy username (dashboard > your proxy product > Users)");
  if (!pass) pass = await askSecret(`Oxylabs proxy password${process.stdin.isTTY ? " (not shown while typing)" : ""}`);
  user = user.trim().replace(/^(user-|customer-)/i, "");
  if (!user || !pass) die("A username and password are both needed.");

  if (!typeKey) {
    console.log("Proxy type:");
    TYPES.forEach((t, i) => console.log(`  ${i + 1}) ${t.label}`));
    const def = String(Math.max(1, TYPES.findIndex((t) => t.key === saved?.type) + 1));
    const a = await ask("Choose 1-4", def);
    typeKey = TYPES[Number(a) - 1]?.key ?? a;
  }
  const type = TYPES.find((t) => t.key === typeKey);
  if (!type) die(`Unknown proxy type "${typeKey}". Use one of: ${TYPES.map((t) => t.key).join(", ")}`);

  const windows = Number(opt("windows") ?? await ask("How many windows", String(saved?.windows ?? 2)));
  if (!Number.isInteger(windows) || windows < 1 || windows > 50) die("The number of windows must be a whole number from 1 to 50.");
  const server = String(opt("server") ?? await ask("arras server code (the part after # in the arras.io address)", saved?.server ?? "")).replace(/^#/, "").trim();
  if (!server) die("A server code is needed, e.g. na. Open arras.io, pick the server, and copy what comes after # in the address.");

  if (usingSaved) saveConfig({ ...saved, type: type.key, windows, server });
  else if (!process.env.OXYLABS_PASS) {
    const a = await ask(`Save this login on this computer? It is stored unencrypted in ${CONFIG} (y/N)`, "N");
    if (/^y/i.test(a)) saveConfig({ user, pass, type: type.key, windows, server });
  }
  return { user, pass, type, windows, server };
}

// ---------------------------------------------------------------- proxy plumbing
// Open a tunnel to `target` (host:port) through the Oxylabs proxy, logging in with the window's credentials.
function upstreamConnect(w, target) {
  return new Promise((resolve, reject) => {
    const up = net.connect(w.upPort, w.upHost);
    up.setNoDelay(true);
    let buf = Buffer.alloc(0);
    const fail = (e) => { clearTimeout(timer); up.destroy(); reject(e); };
    const timer = setTimeout(() => fail(new Error("the proxy did not answer within 20 s")), 20000);
    up.once("connect", () => {
      const auth = Buffer.from(`${w.user}:${w.pass}`).toString("base64");
      up.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
    });
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) { if (buf.length > 16384) fail(new Error("bad answer from the proxy")); return; }
      clearTimeout(timer);
      up.off("data", onData);
      up.off("error", fail);
      const statusLine = buf.subarray(0, buf.indexOf("\r\n")).toString();
      const code = Number(statusLine.split(" ")[1]);
      if (code === 200) return resolve({ up, rest: buf.subarray(end + 4) });
      up.destroy();
      const e = new Error(`proxy answered: ${statusLine}`);
      e.status = code;
      reject(e);
    };
    up.on("data", onData);
    up.on("error", fail);
  });
}

async function checkExitIp(w) {
  try {
    const { up } = await upstreamConnect(w, "ip.oxylabs.io:443");
    up.on("error", () => {});
    const raw = await new Promise((resolve, reject) => {
      const s = tls.connect({ socket: up, servername: "ip.oxylabs.io" }, () =>
        s.write("GET /location HTTP/1.0\r\nHost: ip.oxylabs.io\r\nUser-Agent: arras-launcher\r\n\r\n"));
      let data = "";
      s.setEncoding("utf8");
      s.on("data", (d) => (data += d));
      s.on("end", () => resolve(data));
      s.on("error", reject);
      s.setTimeout(20000, () => { s.destroy(); reject(new Error("IP check timed out")); });
    });
    const j = JSON.parse(raw.slice(raw.indexOf("\r\n\r\n") + 4));
    const geo = Object.values(j.providers || {}).find((v) => v && v.country) || {};
    w.ip = j.ip;
    w.where = [geo.city, geo.country, geo.org_name].filter(Boolean).join(", ");
  } catch (e) {
    if (e.status === 407) w.authRejected = true;
    w.error = e.message;
  }
}

function count(w, game, upBytes, downBytes) {
  w.up += upBytes; w.down += downBytes;
  if (game) { w.gameUp += upBytes; w.gameDown += downBytes; }
}

// Local proxy the browser talks to: allows only ALLOW hosts, forwards them through Oxylabs, counts bytes.
function startRelay(w) {
  return new Promise((resolve) => {
    const srv = net.createServer((client) => {
      client.setNoDelay(true);
      client.on("error", () => {});
      let buf = Buffer.alloc(0);
      const onHead = async (d) => {
        buf = Buffer.concat([buf, d]);
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) { if (buf.length > 65536) client.destroy(); return; }
        client.off("data", onHead);
        client.pause();
        const [method, target = ""] = buf.subarray(0, end).toString("latin1").split(" ");
        const early = buf.subarray(end + 4);
        const host = target.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
        if (method !== "CONNECT" || !isAllowed(host)) {
          w.blocked++;
          client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
          return;
        }
        let up, rest;
        try { ({ up, rest } = await upstreamConnect(w, target)); }
        catch (e) {
          if (e.status === 407 && !w.authRejected) { w.authRejected = true; console.log(`\nwindow ${w.n}: Oxylabs rejected the login (407)`); }
          w.error = e.message;
          client.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
          return;
        }
        const game = isGame(host);
        if (game) w.gameOpen++;
        up.on("error", () => client.destroy());
        up.on("close", () => { if (game) w.gameOpen--; client.destroy(); });
        client.on("close", () => up.destroy());
        client.write("HTTP/1.1 200 Connection established\r\n\r\n");
        if (rest.length) { client.write(rest); count(w, game, 0, rest.length); }
        if (early.length) { up.write(early); count(w, game, early.length, 0); }
        client.on("data", (c) => count(w, game, c.length, 0));
        up.on("data", (c) => count(w, game, 0, c.length));
        client.pipe(up);
        up.pipe(client);
        client.resume();
      };
      client.on("data", onHead);
    });
    srv.listen(0, "127.0.0.1", () => { w.relay = srv; w.localPort = srv.address().port; resolve(); });
  });
}

// ---------------------------------------------------------------- browser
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

function launchBrowser(exe, w, idx, total, scr, server) {
  const cols = Math.ceil(Math.sqrt(total)), rows = Math.ceil(total / cols);
  const cellW = Math.floor(scr.w / cols), cellH = Math.floor(scr.h / rows);
  const profile = path.join(PROFILES, `window-${w.n}`);
  mkdirSync(profile, { recursive: true });
  const args = [
    `--user-data-dir=${profile}`,
    `--proxy-server=http://127.0.0.1:${w.localPort}`,
    `--window-position=${(idx % cols) * cellW},${Math.floor(idx / cols) * cellH + scr.top}`,
    `--window-size=${Math.max(480, cellW)},${Math.max(360, cellH)}`,
    "--no-first-run", "--no-default-browser-check", "--hide-crash-restore-bubble",
    // keep WebRTC from reaching out around the proxy with the real IP
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    // the browser's own background downloads (they would be refused by the relay anyway)
    "--disable-background-networking", "--disable-component-update", "--disable-sync", "--disable-default-apps",
    "--no-pings", "--disable-domain-reliability", "--disable-breakpad", "--safebrowsing-disable-auto-update",
    "--disable-client-side-phishing-detection",
    "--disable-features=OptimizationHints,OptimizationGuideModelDownloading,OptimizationHintsFetching,OptimizationTargetPrediction,MediaRouter,Translate,AutofillServerCommunication",
  ];
  if (flag("headless")) args.push("--headless=new"); // for testing the tool only
  args.push(`https://arras.io/#${server}`);
  w.browser = spawn(exe, args, { stdio: "ignore" });
  w.browser.on("exit", () => { w.exited = true; });
  w.browser.on("error", (e) => { w.exited = true; w.error = `could not start the browser: ${e.message}`; });
}

function closeBrowser(w, force) {
  if (!w.browser || w.exited) return;
  try {
    if (IS_WIN) spawnSync("taskkill", ["/pid", String(w.browser.pid), "/T", ...(force ? ["/F"] : [])], { stdio: "ignore" });
    else w.browser.kill(force ? "SIGKILL" : "SIGTERM");
  } catch {}
}

// ---------------------------------------------------------------- main
let live = [];
let stopping = false;
let statusTimer = null;

async function stop(reason) {
  if (stopping) return;
  stopping = true;
  clearInterval(statusTimer);
  console.log(`\nClosing ${live.length} window(s) (${reason})...`);
  live.forEach((w) => closeBrowser(w, false));
  for (let i = 0; i < 30 && live.some((w) => !w.exited); i++) await sleep(100);
  live.forEach((w) => closeBrowser(w, true));
  live.forEach((w) => w.relay?.close());
  console.log("\nProxy data used this session (what Oxylabs counts):");
  for (const w of live) console.log(`  window ${w.n}  ${(w.ip || "").padEnd(15)}  ${mb(w.up + w.down).padStart(9)}  (game ${mb(w.gameUp + w.gameDown)}, ${w.blocked} non-game requests refused)`);
  console.log(`  total                     ${mb(live.reduce((a, w) => a + w.up + w.down, 0)).padStart(9)}`);
  process.exit(0);
}
process.on("SIGINT", () => stop("Ctrl-C"));
process.on("SIGTERM", () => stop("stopped"));
process.on("exit", () => live.forEach((w) => closeBrowser(w, true)));
process.on("uncaughtException", (e) => { console.error(e); stop(`error: ${e.message}`); });

async function main() {
  console.log("arras proxy launcher\n");
  const exe = findBrowser();
  if (!exe) die("Could not find Google Chrome or Microsoft Edge. Install Chrome, or pass its path with --browser.");

  const { user, pass, type, windows, server } = await getSettings();
  const firstPort = Number(opt("first-port") || type.port);
  const upHost = opt("proxy-host") || type.host; // advanced: e.g. a local test proxy
  const wins = Array.from({ length: windows }, (_, i) => ({
    n: i + 1,
    upHost,
    upPort: type.sticky ? firstPort : firstPort + i,
    // residential: one sticky session per window so each keeps its IP for the whole game
    user: type.prefix + user + (type.sticky ? `-sessid-${randomBytes(5).toString("hex")}-sesstime-1440` : ""),
    pass,
    up: 0, down: 0, gameUp: 0, gameDown: 0, gameOpen: 0, lastGame: 0, blocked: 0,
    ip: null, where: "", error: null, authRejected: false, exited: false,
  }));

  console.log(`\nChecking ${windows} proxy connection(s) on ${upHost}...`);
  await Promise.all(wins.map(checkExitIp));
  for (const w of wins)
    console.log(`  window ${w.n}  ${type.sticky ? "" : `port ${w.upPort}  `}${w.ip ? `${w.ip.padEnd(15)}  ${w.where}` : `FAILED - ${w.error}`}`);

  if (wins.some((w) => w.authRejected))
    die(`Oxylabs rejected the username or password (407). Check:\n`
      + `  - the username and password on the dashboard's Users page for your ${type.label} (copy, don't retype)\n`
      + `  - that the plan is active, and that you picked the right proxy type\n`
      + `  Run again with --reset to enter a different login.`);
  live = wins.filter((w) => w.ip);
  if (!live.length) die("No proxy connection worked, so no windows were opened.");
  if (live.length < wins.length)
    console.log(`\nOnly ${live.length} of ${windows} connections worked; opening ${live.length} window(s). Your plan may have fewer IPs than windows.`);
  const byIp = {};
  live.forEach((w) => (byIp[w.ip] ||= []).push(w.n));
  for (const [ip, ns] of Object.entries(byIp))
    if (ns.length > 1) console.log(`\nWarning: windows ${ns.join(", ")} share the IP ${ip}. arras disconnects the older of two connections from one IP.`);

  for (const w of live) await startRelay(w);
  const scr = screenSize();
  live.forEach((w, i) => launchBrowser(exe, w, i, live.length, scr, server));
  console.log(`\nOpened ${live.length} window(s) on arras.io/#${server}. In each: press Play and complete "Verify you are human".`);
  console.log(process.stdin.isTTY ? "Press Enter here to close all windows.\n" : "");

  const t0 = Date.now();
  let last = Date.now();
  statusTimer = setInterval(() => {
    const now = Date.now(), dt = (now - last) / 1000;
    last = now;
    const mins = Math.floor((now - t0) / 60000), secs = Math.floor((now - t0) / 1000) % 60;
    const rows = live.map((w) => {
      const rate = (w.gameDown - w.lastGame) / 1024 / dt;
      w.lastGame = w.gameDown;
      // In a game the server streams tens to hundreds of KiB/s; the menu and "Connecting..." stay near 0.
      const state = w.exited ? "closed" : w.authRejected ? "LOGIN REJECTED" : rate >= 10 ? "playing" : "menu/waiting";
      return `  window ${String(w.n).padEnd(3)} ${(w.ip || "").padEnd(15)}  ${state.padEnd(14)} game data ${rate.toFixed(1).padStart(6)} KiB/s   used ${mb(w.up + w.down)}`;
    });
    console.log(`[${mins}m${String(secs).padStart(2, "0")}s]\n${rows.join("\n")}`);
    if (live.every((w) => w.exited)) stop("all windows were closed");
  }, 10000);

  if (opt("minutes")) setTimeout(() => stop(`${opt("minutes")} minute limit`), Number(opt("minutes")) * 60000);
  for (;;) {
    const l = await nextLine();
    if (l !== null) return stop("Enter pressed");
    await sleep(3600 * 1000); // no terminal input (e.g. piped): wait for --minutes, Ctrl-C or the windows closing
  }
}

main().catch((e) => { console.error(e); stop(`error: ${e.message}`); });
