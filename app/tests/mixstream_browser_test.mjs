// The server-mixed stream in a browser (2026-12-01, a test: src/MixStream.php): the listener page with ?mix=1 plays the
// stream alone (hls.js), its crossfades mixed on the server, on Laragon in headless Edge (or Firefox with --firefox, or the
// phone's Brave with --phone; or VLC with --vlc, a player with none of the station's code, its sound recorded to a file
// and measured the same way). Six tone songs, each a steady tone of its own pitch, play in order (a block, as in the
// rate-switch test), with the station's jingles and ads between them as they come, and a Skip during the third. An
// analyser on the page's output reads each tone's level every 50 ms beside the moment the player says is heard, and the
// test checks that against the two-deck player's fades (player.js), worked out from the timeline:
//   - the page plays the mixed playlist (stream.php?mix=1) and its mixed pieces (storage/mix/…), and the server mixed
//     every crossfade in time (none went out as stored pieces);
//   - in every crossfade between two tone songs (the Skip's too), each tone's level follows its fade;
//   - away from the fades each tone is steady, and the song before is gone;
//   - no gaps (the output silent where a tone should be heard), no dropouts, stalls or waits, the speed never changed;
//   - the output strip and the spectrum, which this page draws from the stream's own pieces (no sound engine to measure):
//     the strip's line follows each tone's level with no dips at the pieces' joins, each song alone in its own colour,
//     in each crossfade the colours share the line as the fades do (and the picture shows both stacked), and the
//     spectrum's loudest bar sits on the tone heard.
//   node app/tests/mixstream_browser_test.mjs http://localhost:8080/stationwagon-app [--firefox | --phone | --vlc]
// The browsers are driven as in rate_switch_browser_test.mjs (DevTools protocol, WebDriver BiDi, the phone over USB with
// `adb reverse tcp:8080 tcp:8080`, unlocked). Needs SW_PHP (php.exe) unless php is on PATH. Changes the station's schedule
// for a few minutes (a block and a playlist named "[ww-test] Mix stream", removed at the end) and turns on song prep on
// the server (this PC's Node, which the mixer uses) if it was off, put back at the end: Laragon only.
import { spawn, execFileSync } from "node:child_process";
import { writeFileSync, readFileSync, statSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const base = (process.argv.slice(2).find((a) => !a.startsWith("--")) || "").replace(/\/$/, "");
const FIREFOX = process.argv.includes("--firefox"), PHONE = process.argv.includes("--phone"), VLC = process.argv.includes("--vlc");
if (!base) { console.error("Usage: node app/tests/mixstream_browser_test.mjs <base url> [--firefox | --phone | --vlc]"); process.exit(1); }
const here = dirname(fileURLToPath(import.meta.url));
const php = process.env.SW_PHP || "php";
const helper = (...args) => JSON.parse(execFileSync(php, [join(here, "browser_helper.php"), ...args], { encoding: "utf8", maxBuffer: 1 << 28 }));
const require = createRequire(import.meta.url);
globalThis.window = globalThis;
require("../assets/fades.js");
const SwFade = globalThis.SwFade;
const core = require("../assets/prep-core.js");
let failed = 0, passed = 0;
const check = (label, ok, detail = "") => {
  ok ? passed++ : failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail !== "" ? `  (${detail})` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (a) => { const b = a.filter((x) => x !== null && isFinite(x)).sort((x, y) => x - y); return b.length ? b[b.length >> 1] : null; };
const dB = (g) => 20 * Math.log10(Math.max(g, 1e-9));

// ---- the songs: a steady tone each (away from the station's own test tones at 523, 659 and 784 Hz) ------------------
const TONES = [450, 570, 690, 870, 990, 1110], SECONDS = 36, RATE = 44100;
const lame = await require("../assets/vendor/lame-3.100.js")();
const tag = Math.random().toString(16).slice(2, 8);
const dir = mkdtempSync(join(tmpdir(), "sw-mixplay-"));
const songs = TONES.map((hz, k) => {
  const n = SECONDS * RATE, x = new Float32Array(n), fade = 0.02 * RATE;
  for (let i = 0; i < n; i++) x[i] = 0.2 * Math.sin(2 * Math.PI * hz * i / RATE) * Math.min(1, i / fade, (n - 1 - i) / fade);
  // LAME 3.100 at 224 kbps with the bit reservoir on, as song prep makes them (a steady tone borrows a lot)
  const enc = core.encodeLame(lame, core.toInt16([x, x.slice()], true, core.rng(parseInt(tag, 16) + k)), RATE, 224, 2, null, true);
  const file = join(dir, `tone${k}.mp3`), title = `[ww-test] Mix ${hz} Hz ${tag}`;
  writeFileSync(file, Buffer.concat(enc.chunks.map((c) => Buffer.from(c))));
  return { hz, file, title };
});
const toneOf = (e) => songs.findIndex((s) => s.title === e.title);

// ---- the page: an analyser on its output; every 50 ms the moment heard, the output's level and each tone's ----------
const TAP = `(() => {
  const TONES = ${JSON.stringify(TONES)};
  const taps = window.__taps = [], els = window.__els = new Set(), log = window.__mixLog = [];
  try { performance.setResourceTimingBufferSize(20000); } catch (_) {} // every piece and playlist fetched, not the first 250
  const connect = AudioNode.prototype.connect;
  const pair = (ctx) => { const an = ctx.createAnalyser(), sh = ctx.createAnalyser(); an.fftSize = 8192; an.smoothingTimeConstant = 0; sh.fftSize = 1024; return [an, sh]; };
  const tapOf = (node) => { const p = pair(node.context); connect.call(node, p[0]); connect.call(node, p[1]); taps.push(p); };
  AudioNode.prototype.connect = function (dest, ...rest) {
    const r = connect.call(this, dest, ...rest);
    try { if (dest instanceof AudioDestinationNode && !this.__tapped) { this.__tapped = true; tapOf(this); } } catch (_) {}
    return r;
  };
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () { els.add(this); return play.apply(this, arguments); };
  // without a Web Audio path to the speakers: the playing element's own sound, copied with captureStream
  const elTaps = new Map();
  let own = null;
  const elementTap = () => {
    const el = [...els].find((e) => !e.paused);
    if (!el) return [];
    if (!elTaps.has(el)) {
      const stream = (el.captureStream || el.mozCaptureStream).call(el), tracks = stream.getAudioTracks();
      if (!tracks.length) return [];
      own = own || new AudioContext();
      if (own.state === "suspended") own.resume().catch(() => {});
      const p = pair(own), mute = own.createGain();
      mute.gain.value = 0;
      for (const t of tracks) { const s = own.createMediaStreamSource(new MediaStream([t])); s.connect(p[0]); s.connect(p[1]); }
      connect.call(p[0], mute); connect.call(mute, own.destination);
      elTaps.set(el, p);
    }
    return [elTaps.get(el)];
  };
  const read = () => {
    let best = null;
    for (const [an, sh] of (taps.length ? taps : elementTap())) {
      const t = new Float32Array(sh.fftSize); sh.getFloatTimeDomainData(t);
      let e = 0; for (let i = 0; i < t.length; i++) e += t[i] * t[i];
      const rms = 10 * Math.log10(e / t.length + 1e-20);
      if (!best || rms > best.rms) best = { an, rms };
    }
    if (!best) return null;
    const d = new Float32Array(best.an.frequencyBinCount), w = best.an.context.sampleRate / best.an.fftSize;
    best.an.getFloatFrequencyData(d);
    const lv = TONES.map((f) => { const k = Math.round(f / w); let m = -200; for (let i = k - 2; i <= k + 2; i++) if (d[i] > m) m = d[i]; return Math.round(m * 100) / 100; });
    return [Math.round(best.rms * 100) / 100, lv];
  };
  setInterval(() => { try { const s = window.SwPlayer && SwPlayer.state && SwPlayer.state(), h = s && s.heard;
    const r = h === null || h === undefined ? null : read(); if (r) log.push([Math.round(h * 1000) / 1000, r[0], r[1]]); } catch (_) {} }, 50);
  // the output strip and the spectrum (?mix=1 draws them from the stream's own pieces): every 100 ms what the strip
  // measured just left of now (A, B, live, output) and the spectrum's loudest bar; in a crossfade, now and then, the
  // strip's picture: how many columns just left of now hold both song colours
  const wlog = window.__waveLog = [], shots = window.__waveShots = [];
  const hex = (s) => { s = (s || "").trim().replace("#", ""); if (s.length === 3) s = s.split("").map((c) => c + c).join(""); const n = parseInt(s, 16); return s.length === 6 && !isNaN(n) ? [(n >> 16) & 255, (n >> 8) & 255, n & 255] : null; };
  setInterval(() => { try {
    const w = window.SwPlayer && SwPlayer.wave, b = w && w.base ? w.base() : null;
    if (b === null) return;
    const n = w.now(), m = w.measured(n - 0.3, n - 0.2), sp = SwPlayer.state().spectrum;
    wlog.push([Math.round((n - 0.25 + b) * 1000) / 1000, m ? m.map((x) => Math.round(x * 1000) / 1000) : null, sp.lit, sp.topHz]);
    if (m && m[0] > 0.03 && m[1] > 0.03 && shots.length < 20 && (!shots.length || n - shots[shots.length - 1].at > 1.5)) {
      const cv = document.getElementById("lpWave") || document.getElementById("emWave"), root = document.getElementById("player") || document.getElementById("embed");
      const ca = hex(getComputedStyle(root).getPropertyValue("--src-a")), cb = hex(getComputedStyle(root).getPropertyValue("--src-b"));
      const W = cv.width, H = cv.height, px = cv.getContext("2d").getImageData(0, 0, W, H).data;
      const near = (i, c) => c && Math.abs(px[i] - c[0]) + Math.abs(px[i + 1] - c[1]) + Math.abs(px[i + 2] - c[2]) < 90;
      const x0 = Math.floor(W * 0.35), x1 = Math.floor(W * 0.5) - 4;
      let a = 0, bb = 0, both = 0;
      for (let x = x0; x < x1; x++) {
        let ha = false, hb = false;
        for (let y = 0; y < H; y++) { const i = (y * W + x) * 4; if (near(i, ca)) ha = true; else if (near(i, cb)) hb = true; }
        if (ha) a++;
        if (hb) bb++;
        if (ha && hb) both++;
      }
      shots.push({ at: n, cols: x1 - x0, a, b: bb, both, w: W, h: H });
    }
  } catch (_) {} }, 100);
})();`;

// ---- the browser (as rate_switch_browser_test.mjs): open(url) gives a page, evaluate(page, expression) its value ------
const profile = mkdtempSync(join(tmpdir(), "sw-mixplay-profile-"));
const port = 9300 + Math.floor(Math.random() * 500);
let proc, ws, id = 0;
const pending = new Map();
const send = (msg) => new Promise((ok) => { const i = ++id; pending.set(i, ok); ws.send(JSON.stringify({ id: i, ...msg })); });
const connectWs = async (url) => {
  ws = new WebSocket(url);
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } };
};
const waitFor = async (url) => { for (let i = 0; i < 100; i++) { try { const r = await fetch(url); if (r.status < 500) return; } catch { /* starting */ } await sleep(200); } };
let browser;
if (VLC) {
  // VLC plays the mixed playlist as any HLS player does; its sound goes to a WAV file (exactly what it decoded) and each
  // piece it fetched to its log. The test keeps its own copies of the playlist for the moment each piece starts.
  const exe = process.env.SW_VLC || "C:/Program Files/VideoLAN/VLC/vlc.exe";
  const wav = join(dir, "vlc.wav"), logf = join(dir, "vlc.log");
  const starts = new Map(); // msn -> when the piece starts (its #EXT-X-PROGRAM-DATE-TIME)
  let poller = null;
  const pollPlaylist = async () => {
    try {
      const body = await (await fetch(`${base}/api/stream.php?mix=1`)).text();
      let msn = Number((body.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1]), at = null;
      for (const line of body.split("\n")) {
        if (line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) at = Date.parse(line.slice(25)) / 1000;
        else if (line && !line.startsWith("#")) { if (at !== null) starts.set(msn, at); msn++; at = null; }
      }
    } catch { /* next time */ }
  };
  const logText = () => { try { return readFileSync(logf, "utf8"); } catch { return ""; } };
  /** The pieces VLC fetched, in order: [msn, url] */
  const fetched = () => {
    const log = logText(), msnsOf = new Map();
    for (const m of log.matchAll(/Segment #(\d+) url=(\S+)/g)) (msnsOf.get(m[2]) || msnsOf.set(m[2], new Set()).get(m[2])).add(Number(m[1]));
    // the same address comes back when the same piece plays again (a jingle, a song played twice): the first one after
    // the piece before (so a piece skipped or fetched twice shows as a gap)
    let last = -Infinity;
    return [...log.matchAll(/Retrieving (\S+)/g)].map((m) => m[1]).filter((u) => !/stream\.php/.test(u)).map((u) => {
      const n = [...(msnsOf.get(u) || [])].sort((a, b) => a - b).find((x) => x > last) ?? null;
      if (n !== null) last = n;
      return [n, u];
    });
  };
  /** When the recording's first sample was due: the start of the first piece VLC fetched */
  const first = () => { const p = fetched()[0]; return p && starts.has(p[0]) ? starts.get(p[0]) : null; };
  browser = {
    name: "VLC",
    async start() { if (!existsSync(exe)) throw new Error(`VLC is not at ${exe} (set SW_VLC)`); },
    async open(url) {
      await pollPlaylist();
      poller = setInterval(pollPlaylist, 3000);
      proc = spawn(exe, ["-I", "dummy", "--dummy-quiet", "--no-video", "--verbose=2", "--file-logging", `--logfile=${logf}`,
        "--sout", `#transcode{acodec=s16l,channels=2,samplerate=${RATE}}:std{access=file,mux=wav,dst=${wav.replace(/\\/g, "/")}}`, url], { stdio: "ignore" });
      return null;
    },
    async evaluate() { throw new Error("VLC has no page"); },
    async close() {
      clearInterval(poller);
      if (proc) try { execFileSync("taskkill", ["/F", "/T", "/PID", String(proc.pid)], { stdio: "ignore" }); } catch { /* gone */ }
      await sleep(500);
    },
    logText,
    fetched,
    /** The moment the recording has reached */
    heard() { const t = first(); if (t === null) return null; try { return t + (statSync(wav).size - 44) / (RATE * 4); } catch { return null; } },
    /** As the page's analyser (an 8192-sample Blackman window, each tone's loudest bin of five; the level of the last 1024
     *  samples) every 50 ms of the recording: [the moment, level dB, [each tone's dB]] */
    readings() {
      const buf = readFileSync(wav);
      let p = 12, data = -1, fmt = null;
      while (p + 8 <= buf.length) {
        const name = buf.toString("ascii", p, p + 4), len = buf.readUInt32LE(p + 4);
        if (name === "fmt ") fmt = { ch: buf.readUInt16LE(p + 10), rate: buf.readUInt32LE(p + 12), bits: buf.readUInt16LE(p + 22) };
        if (name === "data") { data = p + 8; break; } // (its length may be unwritten: VLC was stopped, so to the end)
        p += 8 + len + (len & 1);
      }
      if (data < 0 || !fmt || fmt.ch !== 2 || fmt.rate !== RATE || fmt.bits !== 16) throw new Error("VLC's recording is not 16-bit stereo at " + RATE + " Hz: " + JSON.stringify(fmt));
      const n = Math.floor((buf.length - data) / 4), x = new Float32Array(n);
      for (let i = 0; i < n; i++) x[i] = (buf.readInt16LE(data + 4 * i) + buf.readInt16LE(data + 4 * i + 2)) / 65536;
      const N = 8192, win = new Float32Array(N);
      for (let i = 0; i < N; i++) win[i] = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / N) + 0.08 * Math.cos((4 * Math.PI * i) / N);
      const coefs = TONES.map((hz) => { const k = Math.round(hz / (RATE / N)); return [-2, -1, 0, 1, 2].map((d) => 2 * Math.cos((2 * Math.PI * (k + d)) / N)); });
      const y = new Float32Array(N), out = [], t0 = first();
      for (let end = N; end <= n; end += RATE / 20) {
        for (let i = 0; i < N; i++) y[i] = x[end - N + i] * win[i];
        let e = 0;
        for (let i = end - 1024; i < end; i++) e += x[i] * x[i];
        const lv = coefs.map((cs) => {
          let m = -200;
          for (const c of cs) { // Goertzel: the one bin
            let s1 = 0, s2 = 0;
            for (let i = 0; i < N; i++) { const s0 = y[i] + c * s1 - s2; s2 = s1; s1 = s0; }
            m = Math.max(m, 10 * Math.log10((s1 * s1 + s2 * s2 - c * s1 * s2) / (N * N) + 1e-30));
          }
          return Math.round(m * 100) / 100;
        });
        out.push([Math.round((t0 + end / RATE) * 1000) / 1000, Math.round(10 * Math.log10(e / 1024 + 1e-20) * 100) / 100, lv]);
      }
      return out;
    },
  };
} else if (PHONE) {
  const adbPath = process.env.SW_ADB || "D:/Android/platform-tools/adb.exe";
  const APP = process.env.SW_PHONE_BROWSER || "com.brave.browser";
  const adb = (...args) => execFileSync(adbPath, ["shell", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const call = (method, params = {}) => send({ method, params });
  browser = {
    name: `the phone's ${APP}`,
    async start() {
      if (adb("dumpsys", "window").includes("isKeyguardShowing=true")) throw new Error("the phone is locked: unlock it and run this again");
      execFileSync(adbPath, ["reverse", "tcp:8080", "tcp:8080"], { stdio: "ignore" });
      adb("monkey", "-p", APP, "-c", "android.intent.category.LAUNCHER", "1");
      await sleep(2000);
      const pid = adb("pidof", APP).trim().split(/\s+/)[0];
      const own = pid && adb("cat", "/proc/net/unix").includes(`@chrome_devtools_remote_${pid}`) ? `chrome_devtools_remote_${pid}` : "chrome_devtools_remote";
      execFileSync(adbPath, ["forward", "tcp:9222", `localabstract:${own}`], { stdio: "ignore" });
      const held = await fetch("http://localhost:9222/json/version").then((r) => r.json()).catch(() => ({}));
      if (held["Android-Package"] !== APP) throw new Error(`port 9222 leads to ${held["Android-Package"] || "nothing"}, not ${APP}: open it on the phone`);
      const find = async () => (await (await fetch("http://localhost:9222/json")).json()).find((t) => t.type === "page");
      let pg = await find();
      if (!pg) { adb("am", "start", "-a", "android.intent.action.VIEW", "-d", `${base}/privacy`, "-p", APP); for (let i = 0; i < 20 && !pg; i++) { await sleep(500); pg = await find(); } }
      await connectWs(pg.webSocketDebuggerUrl);
      await call("Page.enable"); await call("Runtime.enable");
      const ua = (await call("Runtime.evaluate", { expression: "navigator.userAgent", returnByValue: true })).result?.result?.value || "";
      await call("Network.setUserAgentOverride", { userAgent: ua + " StationwagonTest" }); // kept out of the station's stats
      await call("Page.addScriptToEvaluateOnNewDocument", { source: TAP });
    },
    async open(url) {
      await call("Page.navigate", { url });
      for (let i = 0; i < 30; i++) { if ((await this.evaluate(null, "typeof SwPlayer").catch(() => "")) === "object") break; await sleep(1000); }
      return null;
    },
    async evaluate(_, expression) {
      const r = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
      if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "page error");
      return r.result?.result?.value;
    },
    async close() { try { await call("Page.navigate", { url: `${base}/privacy` }); } catch { /* gone */ } },
  };
} else if (!FIREFOX) {
  const exe = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((b) => existsSync(b));
  proc = spawn(exe, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-sync", "--disable-extensions",
    "--autoplay-policy=no-user-gesture-required", "--disable-background-media-suspend", "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows", "about:blank"], { stdio: "ignore" });
  const call = (method, params = {}, sessionId = undefined) => send({ method, params, sessionId });
  browser = {
    name: "Edge",
    async start() { await waitFor(`http://127.0.0.1:${port}/json/version`); await connectWs((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl); },
    async open(url) {
      const t = await call("Target.createTarget", { url: "about:blank", newWindow: true });
      const sid = (await call("Target.attachToTarget", { targetId: t.result.targetId, flatten: true })).result.sessionId;
      await call("Page.enable", {}, sid); await call("Runtime.enable", {}, sid);
      await call("Network.setUserAgentOverride", { userAgent: (await call("Browser.getVersion")).result.userAgent + " StationwagonTest" }, sid);
      await call("Page.addScriptToEvaluateOnNewDocument", { source: TAP }, sid);
      await call("Page.navigate", { url }, sid);
      for (let i = 0; i < 30; i++) { if ((await this.evaluate(sid, "typeof SwPlayer").catch(() => "")) === "object") break; await sleep(500); }
      return sid;
    },
    async evaluate(sid, expression) {
      const r = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true }, sid);
      if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "page error");
      return r.result?.result?.value;
    },
    async close() { ws.send(JSON.stringify({ id: ++id, method: "Browser.close" })); },
  };
} else {
  const exe = "C:/Program Files/Mozilla Firefox/firefox.exe";
  writeFileSync(join(profile, "user.js"), [
    ["media.autoplay.default", 0], ["media.autoplay.blocking_policy", 0], ["media.block-autoplay-until-in-foreground", false],
    ["browser.shell.checkDefaultBrowser", false], ["browser.aboutwelcome.enabled", false], ["datareporting.policy.dataSubmissionEnabled", false],
    ["app.update.disabledForTesting", true], ["dom.timeout.enable_budget_timer_throttling", false], ["dom.min_background_timeout_value", 4],
    ["media.suspend-background-video.enabled", false], ["browser.startup.homepage_override.mstone", "ignore"],
    ["general.useragent.override", "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0 StationwagonTest"],
  ].map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join("\n"));
  proc = spawn(exe, ["-headless", "-no-remote", "-profile", profile, `--remote-debugging-port=${port}`, "about:blank"], { stdio: "ignore" });
  const call = async (method, params = {}) => {
    const r = await send({ method, params });
    if (r.type === "error" || r.error) throw new Error(`${method}: ${r.error} ${r.message || ""}`);
    return r.result;
  };
  browser = {
    name: "Firefox",
    async start() {
      await waitFor(`http://127.0.0.1:${port}/`);
      await connectWs(`ws://127.0.0.1:${port}/session`);
      await call("session.new", { capabilities: { alwaysMatch: { acceptInsecureCerts: true } } });
    },
    async open(url) {
      const { context } = await call("browsingContext.create", { type: "window" });
      await call("script.addPreloadScript", { functionDeclaration: `() => ${TAP.trim().replace(/;$/, "")}`, contexts: [context] });
      await call("browsingContext.navigate", { context, url, wait: "complete" });
      return context;
    },
    async evaluate(context, expression) {
      const r = await call("script.evaluate", { expression: `(async () => JSON.stringify(await (${expression})))()`, target: { context }, awaitPromise: true, userActivation: true });
      if (r.type === "exception") throw new Error(r.exceptionDetails?.text || "page error");
      return r.result?.value === undefined ? undefined : JSON.parse(r.result.value);
    },
    async close() { await call("browser.close").catch(() => {}); },
  };
}
const evaluate = (page, expression) => browser.evaluate(page, expression);

// ---- the fades the two-deck player makes (player.js), from the timeline's entries --------------------------------------
const fadeOf = (e) => (e.type === "live" ? 0.5 : Math.max(0.3, Math.min(e.fade_out, (e.full || e.play) - e.play + 0.001)));
function gains(list, shape) {
  const contig = (i) => i > 0 && list[i - 1].type === "song" && list[i].type === "song" && Math.abs(list[i - 1].end - list[i].start) <= 0.05;
  return list.map((e, i) => (t) => {
    if (e.type !== "song" || t < e.start) return 0;
    const pos = t - e.start, inN = contig(i) ? fadeOf(list[i - 1]) : 0;
    let g = inN && pos < inN ? SwFade.in(shape, pos / inN) : 1;
    const nx = list[i + 1];
    if (nx && contig(i + 1)) { if (t >= nx.start) { const x = (t - nx.start) / fadeOf(e); g *= x >= 1 ? 0 : SwFade.out(shape, x); } }
    else if (t >= e.end) g = 0;
    return g;
  });
}

let fixture = null, prepState = null;
const entries = new Map(); // n -> the newest copy of each timeline entry seen
const pollTimeline = async () => {
  const tl = await (await fetch(`${base}/api/timeline.php`)).json();
  for (const e of tl.entries) entries.set(e.n, e);
  return tl;
};
try {
  helper("mix-fixture-clean");
  // the mixer runs on Node: song prep on the server's setting (this PC's Node), put back at the end
  prepState = helper("server-prep", "state").state;
  if (!helper("server-prep", "state").ready) helper("server-prep", "on");
  check("the mixer has Node (song prep on the server set up)", !!helper("server-prep", "state").ready);
  const since = Date.now() / 1000;
  console.log(`Six tone songs (${TONES.join(", ")} Hz), in order`);
  fixture = helper("mix-fixture", ...songs.map((s) => `${s.file}|${s.title}`));
  check("a block plays them from now", !!fixture.block && !Object.keys(fixture.error || {}).length, JSON.stringify(fixture.error));

  console.log(`In ${browser.name}`);
  await browser.start();
  const page = await browser.open(VLC ? `${base}/api/stream.php?mix=1` : `${base}/?mix=1`);
  if (!VLC) {
    await sleep(2000);
    await evaluate(page, "SwPlayer.start()");
  }

  // when the songs come; the Skip 7 s into the third (on the server's clock: the listener hears it 20 s later)
  let tl = await pollTimeline();
  const settings = tl.settings || {};
  const shape = settings.fade_shape || "equal_power";
  const find = (k) => [...entries.values()].find((e) => e.type === "song" && e.title === songs[k].title);
  const deadline = Date.now() + 15 * 60 * 1000;
  let skipped = null;
  console.log(`  (listening until the sixth song has played: some ${Math.round(((find(5)?.end ?? tl.server_now + 300) + 30 - tl.server_now) / 60)} minutes)`);
  for (;;) {
    tl = await pollTimeline();
    const third = find(2);
    if (!skipped && third && tl.server_now >= third.start + 7 && tl.server_now < third.end - 3) {
      skipped = { at: tl.server_now, result: helper("mix-skip") };
      console.log(`  (Skip at ${(tl.server_now - third.start).toFixed(1)} s into the third song)`);
    }
    const sixth = find(5), h = VLC ? browser.heard() : await evaluate(page, "SwPlayer.state().heard").catch(() => null);
    if (sixth && h !== null && h > sixth.end + fadeOf(sixth) + 2) break;
    if (Date.now() > deadline) throw new Error("the songs never all played");
    await sleep(5000);
  }
  if (VLC) await browser.close(); // (the recording read whole below)
  check("the Skip during the third song cut it", !!skipped && !!find(2)?.cut, skipped ? JSON.stringify(skipped.result).slice(0, 120) : "no Skip");

  // ---- what the page fetched and what the server did -------------------------------------------------------------------
  console.log("The mixed stream");
  const urls = VLC ? [...browser.logText().matchAll(/(?:Updated playlist ID|Retrieving) (https?:\/\/[^\s,]+)/g)].map((m) => m[1])
    : await evaluate(page, "performance.getEntriesByType('resource').map((r) => r.name)");
  check("the page played the mixed playlist (stream.php?mix=1)", urls.some((u) => /api\/stream\.php\?(.*&)?mix=1/.test(u)) && !urls.some((u) => /api\/stream\.php(\?(?!.*mix=1).*)?$/.test(u)));
  const mixed = urls.filter((u) => /\/storage\/mix\/[0-9a-f]{16}-\d+\.mp3$/.test(u)).length;
  check("  and its mixed pieces (storage/mix/…)", mixed >= 5, `${mixed} mixed pieces, ${urls.filter((u) => /\/seg\//.test(u)).length} stored`);
  const st = helper("mix-state", String(since));
  const marks = Object.values(st.window); // the crossfades in the plan since the test began
  check("the server mixed every crossfade in time (none went out as stored pieces)", marks.filter((m) => m === "m").length >= 5 && !marks.includes("f"),
    `${marks.filter((m) => m === "m").length} mixed, ${marks.filter((m) => m === "f").length} stored, ${marks.filter((m) => m === null).length} not listed`);
  const runs = st.runs, cpu = runs.reduce((a, r) => a + (r.cpu_ms || 0), 0), made = runs.reduce((a, r) => a + (r.made || 0), 0);
  console.log(`  the mixer ran ${runs.length} times, ${made} regions, ${(cpu / 1000).toFixed(1)} s of CPU in all (${made ? Math.round(cpu / made) : "-"} ms a region), memory at most ${Math.max(0, ...runs.map((r) => r.rss_mb || 0))} MB`);

  // ---- what was heard --------------------------------------------------------------------------------------------------
  console.log("What was heard");
  const log = (VLC ? browser.readings() : await evaluate(page, "window.__mixLog")).filter(([h]) => h !== null);
  const list = [...entries.values()].sort((a, b) => a.start - b.start);
  const g = gains(list, shape);
  const t0 = find(0).start, t1 = find(5).end + fadeOf(find(5));
  const ours = log.filter(([h]) => h >= t0 - 10 && h <= t1);
  check(VLC ? "VLC's recording covers the songs (a reading every 50 ms)" : "the page reported what it heard, every 50 ms", ours.length > ((t1 - t0) / 0.05) * 0.9, `${ours.length} readings for ${(t1 - t0).toFixed(0)} s`);
  // each reading: the planned gain of each tone song, and whether anything else (a jingle, an ad, another song) is heard
  const plan = (t) => {
    const tone = TONES.map(() => 0);
    let other = 0;
    list.forEach((e, i) => { const x = g[i](t); if (x <= 0) return; const k = toneOf(e); if (k >= 0) tone[k] = Math.max(tone[k], x); else other = Math.max(other, x); });
    return { tone, other };
  };
  // the analyser looks back over 8192 samples and the sound leaves some time after: the best common offset (within 0.4 s)
  const fit = (off, rows = ours) => {
    let e = 0, n = 0;
    for (const [h, , lv] of rows) {
      const p = plan(h - off);
      if (p.other > 0.003) continue;
      p.tone.forEach((x, k) => { if (x >= 0.1 && x <= 0.95) { e += (lv[k] - (refs[k] ?? 0) - dB(x)) ** 2; n++; } });
    }
    return n ? e / n : Infinity;
  };
  // each tone's own level: where it plays alone at full gain
  const refs = TONES.map((_, k) => median(ours.filter(([h]) => { const p = plan(h); return p.other === 0 && p.tone[k] === 1 && p.tone.every((x, j) => j === k || x === 0); }).map(([, , lv]) => lv[k])));
  check("each tone heard alone at a steady level", refs.every((r) => r !== null && r > -60), refs.map((r) => (r === null ? "never" : r.toFixed(1) + " dB")).join(", "));
  const bestOff = (rows) => { let o0 = 0, best = Infinity; for (let o = -0.4; o <= 0.4001; o += 0.01) { const e = fit(o, rows); if (e < best) { best = e; o0 = o; } } return o0; };
  const off = bestOff(ours);
  console.log(VLC ? `  (the recording runs ${(off * 1000).toFixed(0)} ms behind the pieces' start times)` : `  (the sound reaches the analyser ${(off * 1000).toFixed(0)} ms after the moment the player reports)`);
  // in the crossfades: each tone's level against its fade (a little slack in time for the analyser's window)
  let fadeN = 0, within = 0, worst = 0, worstAt = "";
  const joins = new Set();
  for (const [h, , lv] of ours) {
    const t = h - off, p = plan(t);
    if (p.other > 0.003) continue;
    const fading = p.tone.filter((x) => x > 0 && x < 0.999).length;
    if (!fading) continue;
    p.tone.forEach((x, k) => {
      if (x < 0.1 || refs[k] === null) return;
      const lo = Math.min(...[-0.06, 0, 0.06].map((d) => plan(t + d).tone[k])), hi = Math.max(...[-0.06, 0, 0.06].map((d) => plan(t + d).tone[k]));
      const got = lv[k] - refs[k], err = got < dB(lo) ? dB(lo) - got : got > dB(hi) ? got - dB(hi) : 0;
      fadeN++;
      if (err <= 1.5) within++;
      if (err > worst) { worst = err; worstAt = `${TONES[k]} Hz at gain ${x.toFixed(2)}`; }
      const e = list.find((q) => toneOf(q) === k);
      joins.add(e && t < e.start + 10 ? `into ${TONES[k]}` : `out of ${TONES[k]}`);
    });
  }
  check("crossfades between tone songs heard (the Skip's too)", joins.size >= 6, `${fadeN} readings: ${[...joins].join(", ")}`);
  check("  each tone's level follows its fade (within 1.5 dB in 98 % of readings, 4 dB at most)", fadeN > 0 && within >= fadeN * 0.98 && worst <= 4,
    `${fadeN ? ((100 * within) / fadeN).toFixed(1) : 0} % within 1.5 dB; worst ${worst.toFixed(1)} dB (${worstAt})`);
  // away from the fades: steady, and the song before gone
  let steadyN = 0, steadyBad = 0, leftN = 0;
  for (const [h, , lv] of ours) {
    const t = h - off, p = plan(t);
    if (p.other > 0) continue;
    const on = p.tone.findIndex((x) => x === 1);
    if (on < 0 || p.tone.some((x, j) => j !== on && x > 0) || [-0.3, 0.3].some((d) => plan(t + d).tone.some((x, j) => (j === on ? x !== 1 : x > 0)))) continue;
    steadyN++;
    if (Math.abs(lv[on] - refs[on]) > 1) steadyBad++;
    if (lv.some((v, j) => j !== on && refs[j] !== null && v > refs[j] - 35)) leftN++;
  }
  check("  away from the fades each tone is steady (within 1 dB)", steadyN > 100 && steadyBad <= steadyN * 0.01, `${steadyBad} of ${steadyN} readings off`);
  check("  and no other tone is heard there", leftN <= steadyN * 0.01, `${leftN} of ${steadyN} readings`);
  // gaps: the output quiet where a tone should be heard at half its level or more
  let gaps = 0, inGap = false;
  for (const [h, rms] of ours) {
    const p = plan(h - off), quiet = rms < -60 && p.other === 0 && Math.max(...p.tone) >= 0.5;
    if (quiet && !inGap) gaps++;
    inGap = quiet;
  }
  check("no gaps (the output silent where a tone should be heard)", gaps === 0, `${gaps} found`);

  // ---- the output strip and the spectrum: drawn from the stream's own pieces (player.js mixWave) ------------------------
  if (!VLC) {
    console.log("The output strip and the spectrum");
    const shown = await evaluate(page, "(() => { const c = document.getElementById('lpWave'), s = SwPlayer.state(); return { hidden: c.hidden, w: c.clientWidth, h: c.clientHeight, strip: s.diag.cost.strip, cost: s.diag.cost, wave: s.wave }; })()");
    // what drawing them costs the page: its time over the next 10 s
    const c0 = await evaluate(page, "({ c: SwPlayer.state().diag.cost, t: performance.now() })");
    await sleep(10000);
    const c1 = await evaluate(page, "({ c: SwPlayer.state().diag.cost, t: performance.now() })"), secs = (c1.t - c0.t) / 1000, per = (k) => ((c1.c[k] - c0.c[k]) / secs).toFixed(1);
    console.log(`  (the page's time a second: strip ${per("strip")} ms, spectrum ${per("spectrum")} ms, decoding the pieces and sharing out ${per("mix")} ms)`);
    check("the strip is shown and drawn", !shown.hidden && shown.w > 100 && shown.h > 20 && shown.strip > 0 && !!shown.wave,
      `${shown.w}×${shown.h}${shown.hidden ? ", hidden" : ""}; ${JSON.stringify(shown.wave)}`);
    const wl = (await evaluate(page, "window.__waveLog")).filter(([h]) => h >= t0 && h <= t1);
    const shots = await evaluate(page, "window.__waveShots");
    const slot = (k) => find(k).n % 2; // the songs take turns (player.js mixWave.slot)
    const alone = (t) => { const p = plan(t); return p.other === 0 && p.tone.filter((x) => x > 0).length === 1 ? p.tone.findIndex((x) => x === 1) : -1; };
    const solo = wl.filter(([h]) => { const k = alone(h); return k >= 0 && alone(h - 0.3) === k && alone(h + 0.3) === k; });
    const sref = TONES.map((_, k) => median(solo.filter(([h, m]) => m && alone(h) === k).map(([, m]) => m[3])));
    const held = wl.filter(([h]) => { const p = plan(h); return p.other === 0 && Math.max(...p.tone) >= 0.5; });
    check("  it has the sound wherever a tone plays (a reading every 100 ms)", held.length > ((t1 - t0) / 0.1) * 0.5 && held.filter(([, m]) => m).length >= held.length * 0.98,
      `${held.filter(([, m]) => m).length} of ${held.length} readings`);
    let off = 0, low = 0, wrong = 0;
    for (const [h, m] of solo) {
      if (!m) continue;
      const k = alone(h), r = sref[k];
      if (Math.abs(dB(m[3]) - dB(r)) > 1) off++;
      if (dB(m[3]) < dB(r) - 6) low++;
      if (m[slot(k)] < 0.95 * m[3] || m[1 - slot(k)] > 0.05 * m[3] || m[2] > 0.05 * m[3]) wrong++;
    }
    check("  its output line follows the stream's sound: each tone steady at its level (within 1 dB)", solo.length > 100 && off <= solo.length * 0.02,
      `${off} of ${solo.length} readings off; the tones at ${sref.map((r) => (r ? dB(r).toFixed(1) + " dB" : "-")).join(", ")}`);
    check("  no dips where the stream's pieces join", low === 0, `${low} readings 6 dB or more below the tone`);
    check("  each song alone in its own colour (A and B taking turns)", wrong <= solo.length * 0.02, `${wrong} of ${solo.length} readings in the wrong colour`);
    // in a crossfade the colours share the output as the songs' fades (and levels) do
    let xN = 0, xIn = 0, worstX = 0, same = 0;
    const xJoins = new Set();
    for (const [h, m] of wl) {
      if (!m || !(m[3] > 0.01)) continue;
      const p = plan(h);
      if (p.other > 0) continue;
      const on = p.tone.map((x, k) => [x, k]).filter(([x]) => x > 0);
      if (on.length !== 2 || on.every(([x]) => x > 0.97) || on.some(([, k]) => sref[k] === null)) continue;
      const [[, a], [, b]] = on, shareA = m[slot(a)] / (m[0] + m[1] + 1e-9);
      const want = (d) => { const q = plan(h + d), wa = sref[a] * q.tone[a], wb = sref[b] * q.tone[b]; return wa / (wa + wb + 1e-9); };
      const lo = Math.min(want(-0.08), want(0), want(0.08)) - 0.08, hi = Math.max(want(-0.08), want(0), want(0.08)) + 0.08;
      const err = shareA < lo ? lo - shareA : shareA > hi ? shareA - hi : 0;
      xN++;
      if (err === 0) xIn++;
      worstX = Math.max(worstX, err);
      xJoins.add(`${TONES[a]}/${TONES[b]}`);
      if (slot(a) === slot(b)) same++;
    }
    check("  in each crossfade one colour gives way to the other as the fades go (within 0.08 of its share)", xJoins.size >= 4 && xIn >= xN * 0.95 && same === 0,
      `${xN} readings in ${xJoins.size} crossfades, ${xN ? ((100 * xIn) / xN).toFixed(1) : 0} % within; worst ${worstX.toFixed(2)} off${same ? `; ${same} in one colour` : ""}`);
    const stacked = shots.filter((s) => s.cols > 0 && s.both >= s.cols * 0.5);
    check("  and the picture shows both colours stacked in a crossfade", stacked.length >= 3,
      `${stacked.length} of ${shots.length} pictures; ${shots.slice(0, 6).map((s) => `${s.both}/${s.cols}`).join(", ")}`);
    // the spectrum: its loudest bar on the tone heard (a second after the tone began alone: the bars fall slowly)
    const settled = solo.filter(([h]) => alone(h - 1) === alone(h));
    const onTone = settled.filter(([h, , lit, hz]) => { const f = TONES[alone(h)]; return lit >= 1 && hz && hz[0] - 11 <= f && f <= hz[1] + 11; });
    check("the spectrum moves with the stream: its loudest bar on the tone heard", settled.length > 100 && onTone.length >= settled.length * 0.95,
      `${onTone.length} of ${settled.length} readings`);
  }
  if (VLC) {
    const got = browser.fetched(), ms = got.map(([m]) => m);
    check("VLC fetched every piece in order, none skipped or twice", ms.length >= 20 && ms.every((m, i) => m !== null && m === ms[0] + i),
      `${ms.length} pieces, ${ms[0]} to ${ms[ms.length - 1]}${ms.some((m, i) => m !== ms[0] + i) ? "; " + got.map(([m, u], i) => [m, u, i]).filter(([m, , i]) => m !== ms[0] + i).slice(0, 3).map(([m, u, i]) => `#${i}: ${m} ${u}`).join(", ") : ""}`);
    const errs = browser.logText().split("\n").filter((l) => /^\S+ error: /.test(l));
    check("  and reported no errors", errs.length === 0, errs.length ? `${errs.length}: ${errs.slice(0, 3).join(" | ")}` : "none");
    // a stretch skipped or played twice would move the sound against the pieces' times: the same offset early and late
    const third = (t1 - t0) / 3, early = bestOff(ours.filter(([h]) => h < t0 + third)), late = bestOff(ours.filter(([h]) => h > t1 - third));
    check("  and the sound runs on with the stream, no jump (the same offset in the first and last third)", Math.abs(early - late) <= 0.03,
      `${(early * 1000).toFixed(0)} ms, ${(late * 1000).toFixed(0)} ms`);
  } else {
    const s = await evaluate(page, "SwPlayer.state()"), d = s.diag || {};
    const wallLessHeard = await evaluate(page, "Date.now() / 1000 - SwPlayer.state().heard"); // the page's clock against the moment heard
    check("no dropouts, stalls or waits", s.drops === 0 && d.stalls === 0 && d.waits === 0 && (d.dropLog || []).length === 0,
      `${s.drops} drops, ${d.stalls} stalls, ${d.waits} waits${(d.dropLog || []).length ? ": " + d.dropLog.slice(0, 4).map((x) => {
        // where it fell: the moment heard then, against the tone songs
        const h = x.at / 1000 - wallLessHeard, k = songs.map((_, j) => find(j)).findLastIndex((e) => e && e.start <= h);
        return `${x.cause} (${x.detail}) at ${k < 0 ? `${(t0 - h).toFixed(1)} s before the first tone song` : `${TONES[k]} Hz + ${(h - find(k).start).toFixed(1)} s`}`;
      }).join("; ") : ""}`);
    check("  and the stream never changed speed", s.stream && s.stream.rate === 1, s.stream && String(s.stream.rate));
  }
} catch (ex) {
  check("the test ran to the end", false, ex.message);
} finally {
  if (VLC) await browser.close().catch(() => {});
  const c = helper("mix-fixture-clean");
  console.log(`Cleanup: the block, playlist and ${c.cleaned} test songs removed`);
  if (prepState !== null) helper("server-prep", "restore", JSON.stringify(prepState));
  try {
    if (ws) { await Promise.race([browser.close(), sleep(3000)]); await sleep(1000); ws.close(); }
  } catch { /* closed */ }
  if (proc) proc.kill();
  if (FIREFOX && proc) try { execFileSync("taskkill", ["/F", "/T", "/PID", String(proc.pid)], { stdio: "ignore" }); } catch { /* gone */ }
  await sleep(500);
  if (PHONE) try { execFileSync(process.env.SW_ADB || "D:/Android/platform-tools/adb.exe", ["forward", "--remove", "tcp:9222"], { stdio: "ignore" }); } catch { /* none */ }
  for (const x of [dir, profile]) try { rmSync(x, { recursive: true, force: true }); } catch { /* still held */ }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
