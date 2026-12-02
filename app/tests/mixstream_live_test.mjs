// The server-mixed stream on a live station (round 90, a test: src/MixStream.php), listen-only: it changes nothing on the
// station (the mixer runs because someone listens to ?mix=1, as it would for a real listener). For some minutes it:
//   - fetches the plain playlist (api/stream.php?mix=0; no parameter is the mixed one since round 93) and the mixed one (?mix=1) side by side every 2 s, as a player does:
//     the mixed one answers every time, keeps every piece's address and discontinuity number, has the plain one's pieces,
//     numbers and lengths (where not mixed, the very same piece), and no break at a song change (each crossfade mixed in time);
//   - fetches every mixed piece and the stored piece it replaces: served, cached for a year, exactly as many MP3 frames;
//     and checks the mixer's own files (its state, lock and run log) are not served;
//   - plays the mixed stream in VLC (a player with none of the station's code; its sound recorded to a file): every piece
//     fetched in order, no errors, no silent dropouts, the recording as long as the pieces it played;
//   - plays the station page with ?mix=1 in headless Edge: the mixed playlist and its mixed pieces, no dropouts, stalls or
//     waits, the speed never changed; the strip and the spectrum it draws from the stream's pieces (round 91): the sound
//     left of now, each song alone in its own colour, both colours at each change, the spectrum lit.
//   node app/tests/mixstream_live_test.mjs https://wordwave.co.za/radio [--minutes 15] [--no-vlc] [--no-page]
// Both players say "StationwagonTest" in their user agent, so they stay out of the station's listener figures.
import { spawn, execFileSync } from "node:child_process";
import { readFileSync, statSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = (process.argv.slice(2).find((a) => /^https?:\/\//.test(a)) || "").replace(/\/$/, "");
if (!base) { console.error("Usage: node app/tests/mixstream_live_test.mjs <base url> [--minutes 15] [--no-vlc] [--no-page]"); process.exit(1); }
const opt = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? Number(process.argv[i + 1]) : def; };
const MINUTES = opt("--minutes", 15), USE_VLC = !process.argv.includes("--no-vlc"), USE_PAGE = !process.argv.includes("--no-page");
const UA = "StationwagonTest";
let failed = 0, passed = 0;
const check = (label, ok, detail = "") => {
  ok ? passed++ : failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail !== "" ? `  (${detail})` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (a, p) => { const b = [...a].sort((x, y) => x - y); return b.length ? b[Math.min(b.length - 1, Math.floor(b.length * p))] : null; };
const dir = mkdtempSync(join(tmpdir(), "sw-mixlive-"));
const PLAIN = `${base}/api/stream.php?mix=0`, MIXED = `${base}/api/stream.php?mix=1`;
const abs = (uri) => new URL(uri, PLAIN).href;
const isMixed = (uri) => /\/storage\/mix\/[0-9a-f]{16}-\d+\.mp3$/.test(abs(uri));
const songOf = (uri) => (abs(uri).match(/\/seg\/[^/]+\/([0-9a-f]{40})\.mp3$/) || [])[1] || null;

/** A playlist's pieces: msn -> { uri, dur, disc } */
function parse(body) {
  let msn = Number((body.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1]);
  let disc = Number((body.match(/#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/) || [])[1] || 0), dur = null;
  const out = new Map();
  for (const line of body.split(/\r?\n/)) {
    if (line.startsWith("#EXTINF:")) dur = parseFloat(line.slice(8));
    else if (line === "#EXT-X-DISCONTINUITY") disc++;
    else if (line && !line.startsWith("#")) { out.set(msn, { uri: line, dur, disc }); msn++; dur = null; }
  }
  return isFinite(msn) ? out : null;
}

/** MPEG audio frames in a piece (an ID3 tag skipped; bytes that aren't a frame skipped one by one) */
function frames(buf) {
  const BR1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], BR2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  const SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
  let i = 0, n = 0, junk = 0;
  if (buf.length > 10 && buf.toString("latin1", 0, 3) === "ID3") i = 10 + ((buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9]);
  while (i + 4 <= buf.length) {
    const b1 = buf[i + 1], b2 = buf[i + 2], ver = (b1 >> 3) & 3, layer = (b1 >> 1) & 3, bri = b2 >> 4, sri = (b2 >> 2) & 3;
    if (buf[i] !== 0xff || (b1 & 0xe0) !== 0xe0 || ver === 1 || layer !== 1 || bri === 0 || bri === 15 || sri === 3) { i++; junk++; continue; }
    const len = Math.floor(((ver === 3 ? 144 : 72) * (ver === 3 ? BR1 : BR2)[bri] * 1000) / SR[ver][sri]) + ((b2 >> 1) & 1);
    if (i + len > buf.length) break;
    n++; i += len;
  }
  return { n, junk };
}

// ---- VLC: plays the mixed playlist, its sound to a WAV file and each piece it fetched to its log ----------------------
const RATE = 44100;
let vlc = null;
const wav = join(dir, "vlc.wav"), logf = join(dir, "vlc.log");
const vlcLog = () => { try { return readFileSync(logf, "utf8"); } catch { return ""; } };
function startVlc() {
  const exe = process.env.SW_VLC || "C:/Program Files/VideoLAN/VLC/vlc.exe";
  if (!existsSync(exe)) throw new Error(`VLC is not at ${exe} (set SW_VLC, or --no-vlc)`);
  vlc = spawn(exe, ["-I", "dummy", "--dummy-quiet", "--no-video", "--verbose=2", "--file-logging", `--logfile=${logf}`, `--http-user-agent=VLC ${UA}`,
    "--sout", `#transcode{acodec=s16l,channels=2,samplerate=${RATE}}:std{access=file,mux=wav,dst=${wav.replace(/\\/g, "/")}}`, MIXED], { stdio: "ignore" });
}
function stopVlc() { if (vlc) try { execFileSync("taskkill", ["/F", "/T", "/PID", String(vlc.pid)], { stdio: "ignore" }); } catch { /* gone */ } }
/** The recording as mono samples (the two channels' mean) */
function recording() {
  const buf = readFileSync(wav);
  let p = 12, data = -1;
  while (p + 8 <= buf.length) {
    const name = buf.toString("ascii", p, p + 4), len = buf.readUInt32LE(p + 4);
    if (name === "data") { data = p + 8; break; } // (its length may be unwritten: VLC was stopped, so to the end)
    p += 8 + len + (len & 1);
  }
  if (data < 0) return new Float32Array(0);
  const n = Math.floor((buf.length - data) / 4), x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = (buf.readInt16LE(data + 4 * i) + buf.readInt16LE(data + 4 * i + 2)) / 65536;
  return x;
}

// ---- Edge: the station page with ?mix=1 (as mixstream_browser_test.mjs) -----------------------------------------------
// In the page, every 250 ms: the moment just left of the strip's now, what the strip measured there (A, B, live, output)
// and how many spectrum bars are lit; and each timeline entry seen, with the colour the strip gives it (round 91).
const PAGE_LOG = `(() => {
  try { performance.setResourceTimingBufferSize(20000); } catch (_) {}
  const log = window.__waveLog = [], ents = window.__ents = {};
  setInterval(() => { try {
    const w = window.SwPlayer && SwPlayer.wave, b = w && w.base ? w.base() : null;
    if (b === null) return;
    const n = w.now(), m = w.measured(n - 0.35, n - 0.15), tl = SwPlayer.timeline();
    if (tl) for (const e of tl.entries) ents[e.n] = { n: e.n, type: e.type, start: e.start, end: e.end, slot: e.type === "live" ? 2 : w.slot(e.n), title: e.title, play: e.play, peaks: e.peaks || (ents[e.n] && ents[e.n].peaks) || null };
    log.push([Math.round((n - 0.25 + b) * 1000) / 1000, m ? m.map((x) => Math.round(x * 1000) / 1000) : null, SwPlayer.state().spectrum.lit]);
  } catch (_) {} }, 250);
})();`;
let edge = null, ws = null, id = 0, sid = null;
const pending = new Map();
const call = (method, params = {}, sessionId = undefined) => new Promise((ok) => { const i = ++id; pending.set(i, ok); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
const evaluate = async (expression) => {
  const r = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true }, sid);
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "page error");
  return r.result?.result?.value;
};
async function startPage() {
  const exe = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((b) => existsSync(b));
  const port = 9300 + Math.floor(Math.random() * 500);
  edge = spawn(exe, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "sw-mixlive-profile-"))}`, "--no-first-run",
    "--disable-sync", "--disable-extensions", "--autoplay-policy=no-user-gesture-required", "--disable-background-media-suspend", "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows", "about:blank"], { stdio: "ignore" });
  let v = null;
  for (let i = 0; i < 100 && !v; i++) { v = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json()).catch(() => null); if (!v) await sleep(200); }
  ws = new WebSocket(v.webSocketDebuggerUrl);
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } };
  const t = await call("Target.createTarget", { url: "about:blank", newWindow: true });
  sid = (await call("Target.attachToTarget", { targetId: t.result.targetId, flatten: true })).result.sessionId;
  await call("Page.enable", {}, sid); await call("Runtime.enable", {}, sid);
  await call("Network.setUserAgentOverride", { userAgent: `${(await call("Browser.getVersion")).result.userAgent} ${UA}` }, sid);
  await call("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_LOG }, sid);
  await call("Page.navigate", { url: `${base}/?mix=1` }, sid);
  for (let i = 0; i < 30; i++) { if ((await evaluate("typeof SwPlayer").catch(() => "")) === "object") break; await sleep(500); }
  await sleep(2000);
  await evaluate("SwPlayer.start()");
}
function stopPage() { try { ws && ws.send(JSON.stringify({ id: ++id, method: "Browser.close" })); } catch { /* gone */ } }

// ---- the run ----------------------------------------------------------------------------------------------------------
console.log(`The server-mixed stream on ${base}, listen-only, for ${MINUTES} minutes`);
const mixedSeen = new Map(), plainSeen = new Map(), times = [], plainTimes = [];
let polls = 0, notAnswered = 0, changed = 0, changedPlain = 0;
const keep = (seen, pl, onChange) => { for (const [m, p] of pl) { const was = seen.get(m); if (was && (was.uri !== p.uri || was.disc !== p.disc)) onChange(m, was, p); if (!was) seen.set(m, p); } };
const firstChanges = [];
try {
  if (USE_VLC) startVlc();
  if (USE_PAGE) await startPage();
  const until = Date.now() + MINUTES * 60 * 1000;
  let next = Date.now();
  while (Date.now() < until) {
    polls++;
    const get = async (url, list) => { const a = performance.now(); try { const r = await fetch(url, { headers: { "User-Agent": UA } }); const body = await r.text(); list.push(performance.now() - a); return r.status === 200 ? parse(body) : null; } catch { return null; } };
    const [pl, mx] = await Promise.all([get(PLAIN, plainTimes), get(MIXED, times)]);
    if (!mx || !mx.size) notAnswered++;
    else keep(mixedSeen, mx, (m, was, p) => { changed++; if (firstChanges.length < 3) firstChanges.push(`${m}: ${was.uri} #${was.disc} → ${p.uri} #${p.disc}`); });
    if (pl) keep(plainSeen, pl, () => changedPlain++);
    next += 2000;
    await sleep(Math.max(0, next - Date.now()));
  }
} catch (ex) {
  check("the run went to the end", false, ex.message);
}

console.log("The playlists");
check("the mixed playlist answered every time (every 2 s, as a player asks)", polls > 10 && notAnswered === 0, `${polls} asks, ${notAnswered} not answered`);
check("  quickly: 95th percentile under 1 s from here, the network included", pct(times, 0.95) < 1000,
  `median ${pct(times, 0.5)?.toFixed(0)} ms, 95th ${pct(times, 0.95)?.toFixed(0)} ms (the plain one: ${pct(plainTimes, 0.5)?.toFixed(0)} / ${pct(plainTimes, 0.95)?.toFixed(0)} ms)`);
check("every piece kept its address and discontinuity number in every later mixed playlist", changed === 0, `${changed} changed${firstChanges.length ? ": " + firstChanges.join("; ") : ""}`);
const both = [...mixedSeen.keys()].filter((m) => plainSeen.has(m)).sort((a, b) => a - b);
const wrong = both.filter((m) => { const a = mixedSeen.get(m), b = plainSeen.get(m); return Math.abs(a.dur - b.dur) > 0.001 || (!isMixed(a.uri) && abs(a.uri) !== abs(b.uri)); });
check("the mixed playlist has the plain one's pieces, numbers and lengths (where not mixed, the very same piece)", both.length >= Math.min(50, MINUTES * 8) && wrong.length === 0,
  `${both.length} pieces in both, ${wrong.length} differ${wrong.length ? ": " + wrong.slice(0, 3).map((m) => `${m} ${mixedSeen.get(m).uri} / ${plainSeen.get(m).uri}`).join("; ") : ""}`);
// the song changes (the stored song changes from one piece to the next), and whether the mixed stream breaks there
const changes = both.filter((m) => both.includes(m - 1) && songOf(plainSeen.get(m).uri) && songOf(plainSeen.get(m - 1).uri) && songOf(plainSeen.get(m).uri) !== songOf(plainSeen.get(m - 1).uri));
const breaks = changes.filter((m) => mixedSeen.get(m).disc !== mixedSeen.get(m - 1).disc);
const regions = new Set(both.filter((m) => isMixed(mixedSeen.get(m).uri)).map((m) => abs(mixedSeen.get(m).uri).match(/([0-9a-f]{16})-\d+\.mp3$/)[1]));
// (a short jingle's crossfades in and out can fall in one region: fewer regions than changes)
const covered = changes.filter((m) => isMixed(mixedSeen.get(m - 1).uri) || isMixed(mixedSeen.get(m).uri));
const uncovered = changes.filter((m) => !covered.includes(m)).map((m) => `${m} (${plainSeen.get(m - 1).uri.slice(-20)} → ${plainSeen.get(m).uri.slice(-20)})`);
check("every song change was mixed on the server in time (inside a mixed region, no break in the mixed stream there)",
  changes.length >= 2 && breaks.length === 0 && covered.length === changes.length,
  `${changes.length} song changes in ${regions.size} mixed regions, ${breaks.length} went out as stored pieces${uncovered.length ? `; not in a region: ${uncovered.join(", ")}` : ""}`);
const otherBreaks = both.filter((m) => both.includes(m - 1) && !changes.includes(m) && mixedSeen.get(m).disc !== mixedSeen.get(m - 1).disc);
check("  and no break anywhere else", otherBreaks.length === 0, otherBreaks.length ? otherBreaks.slice(0, 5).join(", ") : "none");

console.log("The mixed pieces");
const mixedMsns = both.filter((m) => isMixed(mixedSeen.get(m).uri));
let served = 0, cached = 0, same = 0;
const bad = [];
for (const m of mixedMsns) {
  const [a, b] = await Promise.all([mixedSeen.get(m).uri, plainSeen.get(m).uri].map(async (u) => {
    const r = await fetch(abs(u), { headers: { "User-Agent": UA } });
    return { status: r.status, type: r.headers.get("content-type") || "", cc: r.headers.get("cache-control") || "", buf: Buffer.from(await r.arrayBuffer()) };
  }));
  if (a.status === 200 && /audio\/mpeg/.test(a.type)) served++;
  if (/max-age=31536000/.test(a.cc) && /immutable/.test(a.cc)) cached++;
  const fa = frames(a.buf), fb = frames(b.buf);
  if (fa.n === fb.n && fa.n > 0 && fa.junk === 0) same++;
  else bad.push(`${m}: ${fa.n} frames (${fa.junk} odd bytes) against ${fb.n}`);
}
check("every mixed piece is served as MP3", mixedMsns.length > 0 && served === mixedMsns.length, `${served} of ${mixedMsns.length}`);
check("  cached for a year (immutable)", cached === mixedMsns.length, `${cached} of ${mixedMsns.length}`);
check("  with exactly the MP3 frames of the stored piece it replaces", same === mixedMsns.length, bad.length ? bad.slice(0, 3).join("; ") : `${same} of ${mixedMsns.length}`);
const privateFiles = await Promise.all(["stats.log", "render.lock", "state-1.json"].map(async (f) => [f, (await fetch(`${base}/storage/mix/${f}`, { headers: { "User-Agent": UA } })).status]));
check("the mixer's own files are not served (its run log, lock and state)", privateFiles.every(([, s]) => s === 403 || s === 404), privateFiles.map(([f, s]) => `${f} ${s}`).join(", "));

if (USE_VLC) {
  console.log("VLC");
  await sleep(1000);
  stopVlc();
  await sleep(1000);
  // whole lines only: stopping VLC can cut its last line in the middle of an address (2026-12-01)
  const full = vlcLog(), log = full.slice(0, full.lastIndexOf("\n") + 1), msnsOf = new Map();
  for (const m of log.matchAll(/Segment #(\d+) url=(\S+)/g)) (msnsOf.get(m[2]) || msnsOf.set(m[2], new Set()).get(m[2])).add(Number(m[1]));
  let last = -Infinity;
  const got = [...log.matchAll(/Retrieving (\S+)/g)].map((m) => m[1]).filter((u) => !/stream\.php/.test(u)).map((u) => {
    const n = [...(msnsOf.get(u) || [])].sort((a, b) => a - b).find((x) => x > last) ?? null;
    if (n !== null) last = n;
    return [n, u];
  });
  const ms = got.map(([m]) => m);
  check("VLC fetched every piece in order, none skipped or twice", ms.length >= 20 && ms.every((m, i) => m !== null && m === ms[0] + i),
    `${ms.length} pieces, ${ms[0]} to ${ms[ms.length - 1]}, ${got.filter(([, u]) => isMixed(u)).length} of them mixed`);
  // (the connection's own messages are not the stream's: behind Cloudflare the pieces come over HTTP/2 and TLS, where VLC
  // closes a request it no longer needs ("Cancellation") and the far end closes an idle connection, which VLC opens again;
  // a piece it then lacked would show above as skipped, and a gap below)
  const lines = log.split("\n").filter((l) => /^\S+ error: /.test(l)), net = lines.filter((l) => /^(http|gnutls|tls|https|access) error: /.test(l));
  const errs = lines.filter((l) => !net.includes(l));
  check("  and reported no errors of the stream (its decoder, demuxer or output)", errs.length === 0,
    (errs.length ? `${errs.length}: ${errs.slice(0, 3).join(" | ")}` : "none") + (net.length ? `; ${net.length} of the connection's own (requests closed, idle connections ended)` : ""));
  const x = recording(), secs = x.length / RATE;
  // no silent dropouts: a stretch of 0.2 s or more of (near) digital silence (songs are trimmed of their silence)
  let run = 0, gaps = [];
  for (let i = 0; i < x.length; i++) { if (Math.abs(x[i]) < 3 / 32768) run++; else { if (run >= 0.2 * RATE && i - run > RATE) gaps.push(`${((i - run) / RATE).toFixed(1)} s (${(run / RATE).toFixed(2)} s)`); run = 0; } }
  check("  what it decoded has no silent dropouts (0.2 s or more of nothing)", x.length > RATE * 60 && gaps.length === 0, `${secs.toFixed(0)} s recorded${gaps.length ? `; at ${gaps.slice(0, 4).join(", ")}` : ""}`);
  // the recording is as long as the pieces it played: what it fetched, less what it held ahead (up to a few pieces)
  const fetchedSecs = ms.filter((m) => m !== null).reduce((s, m) => s + (mixedSeen.get(m)?.dur || 0), 0);
  check("  and is as long as the pieces it fetched, less those it held ahead (nothing dropped or played twice)", secs <= fetchedSecs + 0.5 && fetchedSecs - secs < 30,
    `${secs.toFixed(1)} s recorded, ${fetchedSecs.toFixed(1)} s fetched`);
}

if (USE_PAGE && sid) {
  console.log("The station page with ?mix=1 (Edge)");
  try {
    const urls = await evaluate("performance.getEntriesByType('resource').map((r) => r.name)");
    check("it played the mixed playlist and its mixed pieces", urls.some((u) => /api\/stream\.php\?(.*&)?mix=1/.test(u)) && urls.filter((u) => /\/storage\/mix\//.test(u)).length >= 2,
      `${urls.filter((u) => /\/storage\/mix\//.test(u)).length} mixed pieces, ${urls.filter((u) => /\/seg\//.test(u)).length} stored`);
    const s = await evaluate("SwPlayer.state()"), d = s.diag || {};
    check("  no dropouts, stalls or waits", s.drops === 0 && d.stalls === 0 && d.waits === 0 && (d.dropLog || []).length === 0,
      `${s.drops} drops, ${d.stalls} stalls, ${d.waits} waits${(d.dropLog || []).length ? ": " + JSON.stringify(d.dropLog.slice(0, 3)) : ""}`);
    check("  and the stream never changed speed", !!s.stream && s.stream.rate === 1, s.stream ? String(s.stream.rate) : `no stream: ${JSON.stringify({ on: s.on, mode: s.mode, status: s.status, events: (s.events || []).slice(-6) })}`);
    // the strip and the spectrum, drawn from the stream's own pieces (round 91)
    const shown = await evaluate("(() => { const c = document.getElementById('lpWave'); return { hidden: c.hidden, w: c.clientWidth, h: c.clientHeight }; })()");
    const wl = (await evaluate("window.__waveLog")).slice(120); // after its first 30 s (joining, holding the delay)
    const ents = Object.values(await evaluate("window.__ents")).sort((a, b) => a.start - b.start);
    const w = s.wave || {};
    check("the strip is shown and drawn from the stream's pieces", !shown.hidden && shown.w > 100 && w.decoded > 10 && w.failed === 0, `${shown.w}×${shown.h}; ${JSON.stringify(w)}`);
    const held = wl.filter(([, m]) => m), sound = held.filter(([, m]) => m[3] > 0.001);
    check("  it has the sound left of now (a reading every 250 ms)", wl.length > MINUTES * 200 && held.length >= wl.length * 0.98 && sound.length >= wl.length * 0.9,
      `${held.length} of ${wl.length} readings, ${sound.length} with sound`);
    // a song heard alone (10 s after it began, up to 1 s before the next): its own colour
    let alone = 0, own = 0;
    for (const [h, m] of sound) {
      const e = ents.find((x) => x.type === "song" && x.start + 10 <= h && h <= x.end - 1);
      if (!e) continue;
      alone++;
      if (m[e.slot] >= 0.9 * (m[0] + m[1] + m[2])) own++;
    }
    check("  each song alone in its own colour", alone > MINUTES * 100 && own >= alone * 0.95, `${own} of ${alone} readings`);
    // each change: in its first 2 s both colours show (the one before giving way)
    const t0 = wl.length ? wl[0][0] : Infinity, t1 = wl.length ? wl[wl.length - 1][0] : -Infinity;
    const changes = ents.filter((e, i) => i > 0 && e.start > t0 + 2 && e.start < t1 - 3 && Math.abs(ents[i - 1].end - e.start) < 0.1).map((e) => [ents[ents.indexOf(e) - 1], e]);
    // ...where the song before still sounds there: the planner moves on where a song goes quiet for good (below the
    // station's silence level, −40 dB by default) and that quiet end plays on under the next, so there the next colour
    // alone is right (WordWave 2026-12-01: Grace Upon Grace into All I Need). Its own level from its peaks file.
    const tails = await evaluate(`(async () => {
      const top = async (url, from, to) => { try { const pk = SwOutWave.peaksFrom(await (await fetch(url)).arrayBuffer()); if (!pk) return null;
        let m = 0; for (let j = Math.max(0, Math.floor(from / pk.step)); j < Math.min(pk.lv.length, Math.ceil(to / pk.step)); j++) m = Math.max(m, pk.lv[j]); return m; } catch (_) { return null; } };
      const out = [];
      for (const a of ${JSON.stringify(changes.map(([a]) => ({ peaks: a.peaks, play: a.play })))}) out.push(a.peaks && a.play ? await top(a.peaks, a.play, a.play + 2) : null);
      return out;
    })()`);
    const dB = (x) => (x > 0 ? (20 * Math.log10(x)).toFixed(0) + " dB" : "silent");
    // in the first 2 s of b: the most both colours had at once (each as a share of the line), and the most b had
    const firstTwo = (b) => sound.filter(([h]) => h >= b.start && h <= b.start + 2);
    const ch = changes.map(([a, b], i) => ({ a, b, tail: tails[i],
      both: Math.max(0, ...firstTwo(b).map(([, m]) => Math.min(m[a.slot], m[b.slot]) / m[3])),
      next: Math.max(0, ...firstTwo(b).map(([, m]) => m[b.slot] / m[3])) }));
    for (const c of ch) {
      c.sounding = !(c.tail !== null && c.tail < 0.02); // −34 dB: clearly above the silence level
      c.ok = c.a.slot !== c.b.slot && (c.sounding ? c.both > 0.05 : c.next > 0.05);
    }
    const sounding = ch.filter((c) => c.sounding), quiet = ch.filter((c) => !c.sounding), missed = ch.filter((c) => !c.ok);
    const say = (c) => `${c.a.title} (${dB(c.tail)}, slot ${c.a.slot}) into ${c.b.title} (slot ${c.b.slot}): both at most ${c.both.toFixed(3)}, the next ${c.next.toFixed(3)}`;
    check("  at each change one colour gives way to the next (both seen in its first 2 s where the song before still sounds)",
      changes.length >= Math.min(3, MINUTES / 5) && sounding.length >= 1 && !missed.length,
      `${sounding.filter((c) => c.ok).length} of ${sounding.length} with the song before still sounding`
      + (quiet.length ? `; ${quiet.filter((c) => c.ok).length} of ${quiet.length} after a song that had gone quiet, the next colour shown (${quiet.map(say).join("; ")})` : "")
      + (missed.length ? `; missed: ${missed.map(say).join("; ")}` : ""));
    const lit = sound.filter(([, , n]) => n >= 1);
    check("the spectrum moves with the stream", lit.length >= sound.length * 0.95, `${lit.length} of ${sound.length} readings with bars lit`);
  } catch (ex) {
    check("the page answered", false, ex.message);
  }
  stopPage();
}
stopVlc();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
