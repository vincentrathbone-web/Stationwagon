// Test of the song prep maths in assets/prep-core.js: loudness against the EBU Tech 3341 test
// cases, silence trim, levelling and its caps, fades, and a real MP3 from lamejs that the PHP
// scanner reads back (length, bit rate, copied tags). Then mastering (assets/master-core.js)
// against the response Audition measured with the station's chain, and levelling switched off.
// Round 85: cli/prep-node.mjs (the server's prep) against prep-run.js as the worker runs it.
//   node app/tests/prep_test.mjs        (SW_PHP = path to php.exe if php isn't on PATH)
import { createRequire } from "node:module";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const core = createRequire(import.meta.url)("../assets/prep-core.js");
const php = process.env.SW_PHP || "php";
let failed = 0, passed = 0;
const check = (label, ok, detail = "") => {
  ok ? passed++ : failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail !== "" ? `  (${detail})` : ""}`);
};
const near = (a, b, tol) => a !== null && Math.abs(a - b) <= tol;

// Stereo (or mono) 1 kHz-ish sine pieces: [[dBFS or null for silence, seconds], ...]
function tone(parts, rate, { freq = 997, mono = false } = {}) {
  const n = parts.reduce((s, [, sec]) => s + Math.round(sec * rate), 0);
  const x = new Float32Array(n);
  let i = 0;
  for (const [db, sec] of parts) {
    const amp = db === null ? 0 : Math.pow(10, db / 20);
    for (let k = 0, m = Math.round(sec * rate); k < m; k++, i++) x[i] = amp * Math.sin(2 * Math.PI * freq * i / rate);
  }
  return mono ? [x] : [x, x.slice()];
}

console.log("Loudness (EBU Tech 3341)");
const [shelf, hp] = core.kFilters(48000);
const pub = [1.53512485958697, -2.69169618940638, 1.19839281085285, -1.69065929318241, 0.73248077421585, -1.99004745483398, 0.99007225036621];
const got = [...shelf.b, ...shelf.a, ...hp.a];
check("K-weighting at 48 kHz matches BS.1770's published filters", got.every((v, i) => Math.abs(v - pub[i]) < 1e-8));
check("case 1: -23 dBFS sine reads -23.0 LUFS", near(core.loudness(tone([[-23, 20]], 48000), 48000), -23, 0.1), core.loudness(tone([[-23, 20]], 48000), 48000)?.toFixed(2));
check("case 2: -33 dBFS sine reads -33.0 LUFS", near(core.loudness(tone([[-33, 20]], 48000), 48000), -33, 0.1));
const c3 = core.loudness(tone([[-36, 10], [-23, 60], [-36, 10]], 48000), 48000);
check("case 3: the relative gate ignores quiet parts", near(c3, -23, 0.1), c3?.toFixed(2));
const c4 = core.loudness(tone([[-72, 10], [-36, 10], [-23, 60], [-36, 10], [-72, 10]], 48000), 48000);
check("case 4: the absolute gate too", near(c4, -23, 0.1), c4?.toFixed(2));
check("the same at 44.1 kHz", near(core.loudness(tone([[-23, 20]], 44100), 44100), -23, 0.1));
check("mono counts as both speakers", near(core.loudness(tone([[-23, 20]], 44100, { mono: true }), 44100), -23, 0.1));
check("silence and very short clips have no loudness", core.loudness(tone([[null, 5]], 44100), 44100) === null && core.loudness(tone([[-20, 0.2]], 44100), 44100) === null);

console.log("Trim, level, fade");
const R = 44100;
const span = core.soundSpan(tone([[null, 1], [-20, 2], [null, 1]], R), R);
check("silence at both ends is found, 50 ms kept", span && near(span[0] / R, 0.95, 0.002) && near(span[1] / R, 3.05, 0.002), span && `${(span[0] / R).toFixed(3)}–${(span[1] / R).toFixed(3)} s`);
const L16 = { target: -16 }; // the levelling maths at -16 LUFS (the default target is -11 since round 86, checked below)
let r = core.prepare(tone([[null, 1.5], [-26, 8], [null, 2]], R), R, L16);
check("a quiet song comes up to -16 LUFS", near(r.info.lufs, -16, 0.05) && near(core.loudness(r.channels, R), -16, 0.15), JSON.stringify(r.info));
check("  with the silence trimmed", near(r.info.trimmed_start_s, 1.45, 0.01) && near(r.info.trimmed_end_s, 1.95, 0.01) && near(r.info.seconds, 8.1, 0.01));
check("  starting and ending at zero (no click)", r.channels[0][0] === 0 && r.channels[1][r.channels[1].length - 1] === 0);
r = core.prepare(tone([[-6, 8]], R), R, L16);
check("a loud song comes down to -16 LUFS", near(core.loudness(r.channels, R), -16, 0.15) && r.info.gain_db < -9 && !r.info.capped, JSON.stringify(r.info));
const spiky = tone([[-30, 8]], R);
spiky[0][R * 4] = 0.9; spiky[1][R * 4] = 0.9;
r = core.prepare(spiky, R, L16);
check("a loud click stops the gain at -1 dBFS peak", r.info.capped && near(r.info.peak_db, -1, 0.01) && r.info.lufs < -16, JSON.stringify(r.info));
r = core.prepare(tone([[-45, 8]], R), R);
check("a very quiet recording gets at most +12 dB", r.info.capped && near(r.info.gain_db, 12, 0.001), JSON.stringify(r.info));
check("a silent file is left alone", core.prepare(tone([[null, 5]], R), R).skip !== undefined);
r = core.prepare(tone([[-20, 4]], R, { mono: true }), R, L16);
check("mono comes out as stereo", r.channels.length === 2 && near(core.loudness(r.channels, R), -16, 0.15));
const tail = core.outro(tone([[-23, 10], [null, 5]], 48000), 48000);
check("the last minute is measured second by second, silence as -99", tail.length === 15 && tail.slice(0, 10).every((v) => near(v, -23, 0.2)) && tail.slice(10).every((v) => v === -99), JSON.stringify(tail));
check("  a long song gives 60 values", core.outro(tone([[-23, 70]], 44100), 44100).length === core.P.OUTRO_S);
r = core.prepare(tone([[-26, 8]], R), R, L16);
check("  and song prep keeps them, levelled like the song", r.info.outro.length === 8 && r.info.outro.every((v) => near(v, -16, 0.3)), JSON.stringify(r.info.outro));
// a song that stops dead (a download cut short, 2026-11-30): its last 0.3 s at -25 dB or louder fades out over 2 s
{
  const peakOf = (ch, a, b) => { let m = 0; for (const x of ch) for (let i = a; i < b; i++) m = Math.max(m, Math.abs(x[i])); return m > 0 ? 20 * Math.log10(m) : -Infinity; };
  r = core.prepare(tone([[-20, 12]], R), R, L16);
  const n = r.channels[0].length, g = r.info.gain_db;
  check("a song that stops dead fades out over its last 2 s", r.info.end_fade_s === 2 && peakOf(r.channels, n - R / 10, n) < -20 + g - 20 && near(peakOf(r.channels, n - 2.2 * R, n - 2.1 * R), -20 + g, 0.5), JSON.stringify(r.info));
  check("  and is still stored at the target: the loudness the fade takes is made up (2026-12-01)", near(core.loudness(r.channels, R), -16, 0.02) && near(r.info.lufs, -16, 0.01) && !r.info.capped
    && near(r.info.lufs_before + r.info.gain_db, r.info.lufs, 0.015) && r.info.lufs_before < -20, `${core.loudness(r.channels, R).toFixed(3)} LUFS: ${r.info.lufs_before} + ${r.info.gain_db} → ${r.info.lufs}`);
  r = core.prepare(tone([[-20, 12], [-30, 0.4]], R), R, L16);
  check("  one ending under -25 dB is left as it is", r.info.end_fade_s === 0, JSON.stringify(r.info));
  r = core.prepare(tone([[-20, 12], [-24, 0.4]], R), R, L16);
  check("  one ending at -24 dB counts as stopping dead", r.info.end_fade_s === 2, JSON.stringify(r.info));
  r = core.prepare(tone([[-20, 12], [null, 2]], R), R, L16);
  check("  a hard stop followed by silence still counts (the silence is trimmed first)", r.info.end_fade_s === 2, JSON.stringify(r.info));
  r = core.prepare(tone([[-20, 5]], R), R, L16);
  check("  a clip shorter than 8 s keeps its own end", r.info.end_fade_s === 0, JSON.stringify(r.info));
}

console.log("A song's peaks for the listeners' output strip (round 87)");
{
  const pk = core.peaks(tone([[-6, 1], [null, 0.5], [-20, 0.5]], 44100), 44100), dv = new DataView(pk.buffer);
  const n = dv.getUint32(8, true), codes = [...pk.subarray(16)];
  check("the station's format: SWPK, version 1, 10 ms columns, the count and the rate", String.fromCharCode(...pk.subarray(0, 4)) === "SWPK" && pk[4] === 1 && pk[5] === 10
    && n === 200 && pk.length === 216 && dv.getUint32(12, true) === 44100, `${n} columns, ${pk.length} bytes`);
  const dbOf = (c) => (c - 255) * 0.4;
  check("  each column's peak within 0.2 dB (a -6 dB tone, silence, a -20 dB tone)", codes.slice(1, 99).every((c) => near(dbOf(c), -6, 0.25)) && codes.slice(101, 149).every((c) => c === 0)
    && codes.slice(151, 199).every((c) => near(dbOf(c), -20, 0.25)), [codes[50], codes[120], codes[180]].map(dbOf).join(" / ") + " dB");
  // the player's side (outwave.js): reads them back, and mixes ahead from them
  const box = { window: {}, performance: { now: () => 0 } };
  vm.createContext(box);
  vm.runInContext(readFileSync(join(here, "../assets/outwave.js"), "utf8"), box);
  const W = box.window.SwOutWave, back = W.peaksFrom(pk.buffer);
  check("  the player reads them back: 10 ms columns, the same levels", !!back && back.step === 0.01 && back.lv.length === 200 && near(20 * Math.log10(back.lv[50]), -6, 0.25) && back.lv[120] === 0
    && W.peaksFrom(new Uint8Array(20).buffer) === null && W.peaksFrom(pk.slice(0, 100).buffer) === null);
  const one = { slot: 0, pk: back, start: 0, gain: () => 1 }, two = { slot: 1, pk: back, start: 0, gain: () => 1 }, half = { slot: 0, pk: back, start: 0, gain: () => 0.5 };
  const at = (plan, t, j) => plan.get(Math.round(t / 0.01), j);
  let plan = W.render([one], 0, 2, 4);
  check("  one song: its own colour and the output are its peaks", near(20 * Math.log10(at(plan, 0.5, 0)), -6, 0.25) && near(at(plan, 0.5, 3), at(plan, 0.5, 0), 1e-6) && !at(plan, 1.2, 3));
  plan = W.render([one, two], 0, 2, 4);
  check("  two at once (a crossfade): each exact in its colour, the output their power sum (+3 dB for two alike)", near(at(plan, 0.5, 1), at(plan, 0.5, 0), 1e-6)
    && near(20 * Math.log10(at(plan, 0.5, 3) / at(plan, 0.5, 0)), 3.01, 0.05), (20 * Math.log10(at(plan, 0.5, 3) / at(plan, 0.5, 0))).toFixed(2) + " dB");
  plan = W.render([half], 0, 2, 4);
  check("  through the fade's gain (half: 6 dB down)", near(20 * Math.log10(at(plan, 0.5, 0)), -12.02, 0.3));
}

console.log("Tags and MP3");
const enc = new TextEncoder();
const frame = (id, text) => { const t = enc.encode("\u0003" + text); const h = new Uint8Array(10 + t.length); h.set(enc.encode(id)); new DataView(h.buffer).setUint32(4, t.length); h.set(t, 10); return h; };
const body = [frame("TIT2", "Prep Test Hymn"), frame("TPE1", "Test Choir")];
const size = body.reduce((s, b) => s + b.length, 0);
const id3 = new Uint8Array(10 + size);
id3.set(enc.encode("ID3")); id3[3] = 4; id3[6] = (size >> 21) & 0x7f; id3[7] = (size >> 14) & 0x7f; id3[8] = (size >> 7) & 0x7f; id3[9] = size & 0x7f;
let o = 10; for (const b of body) { id3.set(b, o); o += b.length; }
const v1 = new Uint8Array(128); v1.set(enc.encode("TAGOld title"));
const original = new Uint8Array(id3.length + 500 + 128);
original.set(id3); original.set(v1, id3.length + 500);
const t = core.tags(original);
check("the ID3v2 tag at the start is found whole", t.head.length === id3.length && t.head.every((v, i) => v === id3[i]));
check("and the ID3v1 tag at the end", t.tail.length === 128 && t.tail[0] === 0x54);
check("a file without tags has none", core.tags(new Uint8Array(1000)).head.length === 0 && core.tags(new Uint8Array(1000)).tail.length === 0);

console.log("The song's normalization in its ID3 tag (round 41)");
// read an ID3v2 tag's frames back: [{ id, desc?, value? }]
const frames = (h) => {
  const ver = h[3], end = 10 + ((h[6] << 21) | (h[7] << 14) | (h[8] << 7) | h[9]), out = [];
  for (let i = 10; i + 10 <= end && h[i] !== 0;) {
    const n = ver === 4 ? (h[i + 4] << 21) | (h[i + 5] << 14) | (h[i + 6] << 7) | h[i + 7] : (h[i + 4] << 24) | (h[i + 5] << 16) | (h[i + 6] << 8) | h[i + 7];
    const id = String.fromCharCode(...h.subarray(i, i + 4)), b = h.subarray(i + 10, i + 10 + n);
    if (id === "TXXX") { const z = b.indexOf(0, 1); out.push({ id, desc: String.fromCharCode(...b.subarray(1, z)), value: String.fromCharCode(...b.subarray(z + 1)) }); } else out.push({ id });
    i += 10 + n;
  }
  return out;
};
const lvl = { lufs_before: -10.234, gain_db: -5.766, target: -16, levelled: true };
const ours = (f) => f.filter((x) => x.desc && x.desc.startsWith("STATIONWAGON_")).map((x) => x.desc + "=" + x.value).join(", ");
let tagged = core.levelTags(id3, lvl), fr = frames(tagged);
check("an ID3v2.4 tag keeps its frames and gets the three values", fr[0].id === "TIT2" && fr[1].id === "TPE1" && ours(fr) === "STATIONWAGON_SOURCE_LUFS=-10.23 LUFS, STATIONWAGON_LEVEL_GAIN=-5.77 dB, STATIONWAGON_LEVEL_TARGET=-16.0 LUFS", ours(fr));
const again = core.levelTags(tagged, { lufs_before: -9, gain_db: -5, target: -14, levelled: true });
check("  a second time replaces them, not adds", frames(again).length === 5 && ours(frames(again)).split(", ").length === 3 && ours(frames(again)).includes("LEVEL_TARGET=-14.0"), `${frames(again).length} frames`);
check("  not levelled: only its loudness", ours(frames(core.levelTags(id3, { ...lvl, levelled: false, gain_db: 0, target: null }))) === "STATIONWAGON_SOURCE_LUFS=-10.23 LUFS");
const v23 = id3.slice(); v23[3] = 3; // the same frames: their 4-byte sizes are plain in v2.3, and small enough to be equal
fr = frames(core.levelTags(v23, lvl));
check("an ID3v2.3 tag gets them too, with v2.3 frame sizes", core.levelTags(v23, lvl)[3] === 3 && fr[0].id === "TIT2" && ours(fr).split(", ").length === 3, ours(fr));
const none = core.levelTags(new Uint8Array(0), { ...lvl, gain_db: 1.5 });
check("a song without a tag gets a new ID3v2.4 one", none[3] === 4 && ours(frames(none)).includes("LEVEL_GAIN=+1.50 dB"), ours(frames(none)));
const v22 = id3.slice(); v22[3] = 2; const unsync = id3.slice(); unsync[5] = 0x80;
check("a v2.2 tag or one with unsynchronisation is left as it is", core.levelTags(v22, lvl) === v22 && core.levelTags(unsync, lvl) === unsync);
const ext = new Uint8Array(id3.length + 6); ext.set(id3.subarray(0, 10)); ext[5] = 0x40; ext.set([0, 0, 0, 6, 1, 0], 10); ext.set(id3.subarray(10), 16);
const es = 6 + id3.length - 10; ext[6] = (es >> 21) & 0x7f; ext[7] = (es >> 14) & 0x7f; ext[8] = (es >> 7) & 0x7f; ext[9] = es & 0x7f;
const extOut = core.levelTags(ext, lvl);
check("  an extended header is kept in front of the frames", extOut[5] === 0x40 && extOut.subarray(10, 16).every((v, i) => v === [0, 0, 0, 6, 1, 0][i]) && String.fromCharCode(...extOut.subarray(16, 20)) === "TIT2");

console.log("The loudness target (round 41)");
const quiet = tone([[null, 1], [-20, 12], [null, 1]], R, { freq: 440 });
const at = (target) => core.prepare(quiet.map((x) => x.slice()), R, { target });
check("a song is levelled to the station's target", near(at(-14).info.lufs, -14, 0.05) && at(-14).info.target === -14 && near(at(-20).info.lufs, -20, 0.05), `${at(-14).info.lufs} / ${at(-20).info.lufs} LUFS`);
check("  without one, to -11 LUFS (WordWave's, the default since round 86)", core.P.TARGET_LUFS === -11 && near(core.prepare(quiet.map((x) => x.slice()), R).info.lufs, -11, 0.05) && core.prepare(quiet.map((x) => x.slice()), R).info.target === -11);
// a song with a few loud hits (-20 dBFS with spikes near full scale): at -8 LUFS its peaks would clip
const hits = tone([[-20, 8]], R); for (const k of [2, 4, 6]) { hits[0][R * k] = 0.5; hits[1][R * k] = 0.5; }
const loud = core.prepare(hits, R, { target: -8 });
check("  a target too loud for the song stops at the peak ceiling (-1 dBFS) and says so", loud.info.capped && near(loud.info.peak_db, -1, 0.01) && loud.info.lufs < -8 && loud.info.target === -8, `${loud.info.lufs} LUFS, peak ${loud.info.peak_db} dB`);

const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(readFileSync(join(here, "../assets/vendor/lame.min.js"), "utf8") + "\nthis.lamejs = lamejs;", sandbox);
r = core.prepare(tone([[null, 1], [-20, 12], [null, 1]], R, { freq: 440 }), R);
let progress = 0;
const chunks = core.encode(sandbox.lamejs, r.channels, R, 192, (p) => { progress = p; });
const dir = mkdtempSync(join(tmpdir(), "sw-prep-"));
try {
  const file = join(dir, "prepared.mp3");
  writeFileSync(file, Buffer.concat([core.levelTags(t.head, r.info), ...chunks, t.tail].map((c) => Buffer.from(c))));
  const script = `require ${JSON.stringify(join(here, "../src/bootstrap.php"))}; $s = Stationwagon\\Mp3::scan($argv[1], 6.0); echo json_encode(['frames' => $s['frames'], 'duration' => $s['duration'], 'bitrate' => $s['bitrate'], 'rate' => $s['sample_rate'], 'tags' => Stationwagon\\Mp3::tags($argv[1])]);`;
  const scan = JSON.parse(execFileSync(php, ["-r", script, file], { encoding: "utf8" }));
  check("lamejs makes an MP3 the station can play", scan.frames > 0 && scan.bitrate === 192 && scan.rate === 44100, JSON.stringify({ ...scan, tags: undefined }));
  check("  as long as the trimmed song", near(scan.duration, r.info.seconds, 0.08), `${scan.duration} s vs ${r.info.seconds} s`);
  check("  with the original title and artist (and the normalization frames after them)", scan.tags.title === "Prep Test Hymn" && scan.tags.artist === "Test Choir", JSON.stringify(scan.tags));
  check("encoding reports progress up to 100 %", progress === 1);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// ---- Mastering (master-core.js) against what Audition did with the station's chain ----------
// Audition's own numbers, measured from its exports of the test signals (tools/mastering-signals.mjs):
// the gain (dB) the multiband step gave a steady tone at each level (dBFS RMS), and the gain of
// the whole chain on quiet tones. The stages are checked with Audition's settings (the built-in chain
// until round 86, kept here as test data); the built-in is WordWave's tuning since then (checked below).
console.log("Mastering, against Audition's measured response");
const master = createRequire(import.meta.url)("../assets/master-core.js");
const AUDITION = { cross: [137, 1147, 6910], threshold: [-20.2, -17.6, -24.8, -25], ratio: [3, 2, 2, 3], knee: 3, gain: [1, 0, 0, 3],
  attackMs: 0.5, releaseMs: 38, mbThresh: -5.5, mbMargin: -0.6, shelfDb: 1.6, exciteDb: -48, sideDb: 4.3, maxGain: 3.9, ceiling: -0.87,
  eqOn: true, compOn: true, finishOn: true };
const MR = 44100;
const rmsDb = (x, from, to) => { let s = 0; for (let i = from; i < to; i++) s += x[i] * x[i]; return 10 * Math.log10(s / (to - from)); };
function sine(hz, db, sec = 1.5, side = false) {
  const n = Math.round(sec * MR), l = new Float32Array(n), r = new Float32Array(n), a = Math.pow(10, db / 20) * Math.SQRT2;
  for (let i = 0; i < n; i++) { l[i] = a * Math.sin(2 * Math.PI * hz * i / MR); r[i] = side ? -l[i] : l[i]; }
  return [l, r];
}
const gainOf = (fn, x) => { const y = fn(x, MR); return rmsDb(y[0], MR / 2, x[0].length) - rmsDb(x[0], MR / 2, x[0].length); };
const audition = {
  60: [[-36, 5.9], [-21, 4.8], [-18, 3.0], [-15, 1.2], [-12, -0.6]],
  400: [[-36, 4.9], [-18, 3.7], [-15, 2.2], [-12, 0.8], [-9, -0.7]],
  3000: [[-36, 5.0], [-24, 3.3], [-21, 1.8], [-18, 0.4], [-15, -1.0], [-12, -2.3]],
  12000: [[-36, 7.8], [-24, 5.5], [-21, 3.6], [-18, 1.8], [-15, -0.1], [-12, -1.9]],
};
for (const [hz, points] of Object.entries(audition)) {
  const diffs = points.map(([db, want]) => gainOf((x, rate) => master.multiband(x, rate, null, AUDITION), sine(Number(hz), db)) - want);
  check(`multiband at ${hz} Hz: within 1 dB of Audition at every level`, diffs.every((d) => Math.abs(d) <= 1), diffs.map((d) => (d >= 0 ? "+" : "") + d.toFixed(2)).join(" "));
}
const whole = { 60: 9.8, 400: 8.8, 3000: 9.1, 12000: 13.0 };
const wd = Object.entries(whole).map(([hz, want]) => gainOf((x, rate) => master.master(x, rate, null, AUDITION), sine(Number(hz), -36)) - want);
check("the whole chain on quiet tones: within 0.3 dB of Audition", wd.every((d) => Math.abs(d) <= 0.3), wd.map((d) => (d >= 0 ? "+" : "") + d.toFixed(2)).join(" "));
// the widener brightens the sides only: Audition gave the sides +4.3 dB over the middle above 3 kHz, none below 1 kHz
const aMastering = (x, rate) => master.mastering(x, rate, AUDITION);
const sideLow = gainOf(aMastering, sine(200, -30, 1.5, true)) - gainOf(aMastering, sine(200, -30));
const sideHigh = gainOf(aMastering, sine(8000, -30, 1.5, true)) - gainOf(aMastering, sine(8000, -30));
check("the widener lifts the sides by about 4.3 dB in the highs and leaves the lows", near(sideHigh, 4.3, 0.3) && Math.abs(sideLow) < 0.3, `8 kHz ${sideHigh.toFixed(2)} dB, 200 Hz ${sideLow.toFixed(2)} dB`);
{
  // the band split adds back up exactly, with no delay or phase shift
  const n = MR * 3, l = new Float32Array(n), r = new Float32Array(n);
  let seed = 7; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;
  for (let i = 0; i < n; i++) { l[i] = rnd() * 0.3; r[i] = rnd() * 0.3; }
  const [L, R2] = master.split(l, r, MR);
  let err = 0;
  for (let i = 0; i < n; i++) err = Math.max(err, Math.abs(L[0][i] + L[1][i] + L[2][i] + L[3][i] - l[i]), Math.abs(R2[0][i] + R2[1][i] + R2[2][i] + R2[3][i] - r[i]));
  check("the four bands add back up to the input exactly (linear phase, as Audition)", err < 1e-5, err.toExponential(1));
  let lowOnly = 0; const lowTone = sine(60, -20, 3);
  const [LL] = master.split(lowTone[0], lowTone[1], MR);
  const share = 1 / (1 + Math.pow(60 / 137, 4)); // the crossover's slope: 96.4 % of a 60 Hz tone is in the low band
  for (let i = MR; i < 2 * MR; i++) lowOnly = Math.max(lowOnly, Math.abs(LL[0][i] - share * lowTone[0][i]));
  check("  a 60 Hz tone's low-band part is in phase with it, at the crossover's share", lowOnly < 1e-3, lowOnly.toExponential(1));
  // loud noise: no peak above the maximizer's ceiling (the built-in's −0.1 dBFS; Audition's −0.87)
  for (let i = 0; i < n; i++) { l[i] = rnd() * 0.9; r[i] = rnd() * 0.9; }
  let pk = 0, last = 0;
  const y = master.master([l, r], MR, (p) => { last = p; });
  for (const c of y) for (let i = 0; i < n; i++) pk = Math.max(pk, Math.abs(c[i]));
  let pa = 0;
  for (const c of master.master([l, r], MR, null, AUDITION)) for (let i = 0; i < n; i++) pa = Math.max(pa, Math.abs(c[i]));
  check("loud music never peaks above the ceiling: −0.1 dBFS built in, −0.87 with Audition's", 20 * Math.log10(pk) <= -0.099 && 20 * Math.log10(pa) <= -0.869,
    (20 * Math.log10(pk)).toFixed(3) + " / " + (20 * Math.log10(pa)).toFixed(3) + " dBFS");
  check("  and mastering reports progress up to 100 %", last === 1);
  const silent = master.master([new Float32Array(MR), new Float32Array(MR)], MR);
  check("silence stays silent", silent.every((c) => c.every((v) => Math.abs(v) < 1e-9)));
  const mono = master.master([sine(440, -20)[0]], MR);
  check("a mono song comes out as stereo with both sides the same", mono.length === 2 && mono[0].every((v, i) => v === mono[1][i]));
}
console.log("Presets (the Song prep screen)");
{
  const loud = sine(1000, -12, 2);
  const a = master.master(loud, MR), b = master.master(loud, MR, null, {});
  check("an empty preset is the built-in chain, sample for sample", a[0].every((v, i) => v === b[0][i]) && a[1].every((v, i) => v === b[1][i]));
  // round 86: the built-in is WordWave's "Audition2", as stored on the live stations (with their long decimals)
  const WORDWAVE = JSON.parse("{\"cross\":[137,1147,7941],\"threshold\":[-18,-15.4000000000000003552713678800500929355621337890625,-22.60000000000000142108547152020037174224853515625,-22.800000000000000710542735760100185871124267578125],\"ratio\":[2.439999999999999946709294817992486059665679931640625,1.7199999999999999733546474089962430298328399658203125,1.7199999999999999733546474089962430298328399658203125,2.439999999999999946709294817992486059665679931640625],\"knee\":2,\"gain\":[1.5,0,0,3],\"attackMs\":0.299999999999999988897769753748434595763683319091796875,\"releaseMs\":411,\"mbThresh\":-5.5,\"mbMargin\":-0.59999999999999997779553950749686919152736663818359375,\"shelfDb\":-1.6999999999999999555910790149937383830547332763671875,\"exciteDb\":-72,\"sideDb\":6.79999999999999982236431605997495353221893310546875,\"maxGain\":2.70000000000000017763568394002504646778106689453125,\"ceiling\":-0.1000000000000000055511151231257827021181583404541015625,\"eqOn\":false,\"compOn\":true,\"finishOn\":true,\"eq\":{\"hp\":{\"on\":false,\"hz\":30},\"low\":{\"hz\":100,\"db\":0},\"bells\":[{\"hz\":250,\"db\":0,\"q\":1},{\"hz\":1000,\"db\":0,\"q\":1},{\"hz\":4000,\"db\":0,\"q\":1}],\"high\":{\"hz\":10000,\"db\":0}},\"simple\":{\"amount\":0.35999999999999998667732370449812151491641998291015625,\"punch\":0.11000000000000000055511151231257827021181583404541015625,\"loudness\":2.70000000000000017763568394002504646778106689453125,\"ceiling\":-0.1000000000000000055511151231257827021181583404541015625}}");
  const ww = master.master(loud, MR, null, WORDWAVE);
  check("the built-in chain is WordWave's Audition2, sample for sample", a[0].every((v, i) => v === ww[0][i]) && a[1].every((v, i) => v === ww[1][i])
    && JSON.stringify(master.preset(WORDWAVE)) === JSON.stringify(master.P));
  const old = master.master(loud, MR, null, AUDITION);
  check("  and it sounds different from Audition's own settings", old[0].some((v, i) => Math.abs(v - a[0][i]) > 1e-3));
  const q = master.preset({ ratio: [99, 2, "x"], ceiling: 5, cross: [5000, 200, 900], eq: { bells: [{ hz: 1e6, db: -40, q: 0 }] }, compOn: "no", junk: 1 });
  check("a preset is kept in range: too big, wrong types and unknown keys", q.ratio[0] === 20 && q.ratio[2] === master.P.ratio[2] && q.ceiling === -0.1 && q.eq.bells[0].hz === 20000 && q.eq.bells[0].db === -15 && q.eq.bells[0].q === 0.2 && q.compOn === true && !("junk" in q),
    JSON.stringify({ ratio: q.ratio, ceiling: q.ceiling, bell: q.eq.bells[0], compOn: q.compOn }));
  check("  crossovers come out in order, apart and in range", q.cross.join() === "200,900,5000" && master.preset({ cross: [390, 395, 2000] }).cross.every((v, i, a) => !i || v >= a[i - 1] * 1.5), q.cross.join(" / ") + "; " + master.preset({ cross: [390, 395, 2000] }).cross.join(" / "));
  const off = { compOn: false, finishOn: false, eqOn: true }; // the built-in has the flat EQ off: on here to test it
  const thru = master.master(loud, MR, null, off);
  check("with everything off and a flat EQ the song comes through untouched", thru[0].every((v, i) => v === loud[0][i]));
  const gainAt = (hz, eq) => { const x = sine(hz, -20, 1); return rmsDb(master.master(x, MR, null, { ...off, eq })[0], MR / 2, MR) - rmsDb(x[0], MR / 2, MR); };
  const bell = { bells: [{ hz: 1000, db: 6, q: 1 }, { hz: 1000, db: 0, q: 1 }, { hz: 1000, db: 0, q: 1 }] };
  check("EQ: a +6 dB bell at 1 kHz lifts 1 kHz by 6 dB", Math.abs(gainAt(1000, bell) - 6) < 0.1, gainAt(1000, bell).toFixed(2) + " dB");
  check("  and leaves 100 Hz and 10 kHz nearly alone", Math.abs(gainAt(100, bell)) < 0.3 && Math.abs(gainAt(10000, bell)) < 0.3, `${gainAt(100, bell).toFixed(2)} / ${gainAt(10000, bell).toFixed(2)} dB`);
  check("  a −4 dB low shelf at 150 Hz cuts 40 Hz by 4 dB", Math.abs(gainAt(40, { low: { hz: 150, db: -4 } }) + 4) < 0.3, gainAt(40, { low: { hz: 150, db: -4 } }).toFixed(2) + " dB");
  check("  a +3 dB high shelf at 8 kHz lifts 16 kHz by 3 dB", Math.abs(gainAt(16000, { high: { hz: 8000, db: 3 } }) - 3) < 0.3, gainAt(16000, { high: { hz: 8000, db: 3 } }).toFixed(2) + " dB");
  check("  the high-pass at 60 Hz takes 20 Hz down by over 15 dB", gainAt(20, { hp: { on: true, hz: 60 } }) < -15, gainAt(20, { hp: { on: true, hz: 60 } }).toFixed(1) + " dB");
  const m = master.master(sine(60, -6, 2), MR, null, {}, 4410).meter;
  const most = (x) => Math.max(...x);
  check("meters: a loud 60 Hz tone shows reduction in the lowest band only", m && most(m.bands[0]) > 3 && most(m.bands[2]) < 0.5 && most(m.bands[3]) < 0.5, m && m.bands.map((x) => most(x).toFixed(1)).join(" / ") + " dB");
  const lim = master.master(sine(1000, -3, 2), MR, null, {}, 4410).meter.lim;
  check("  one value per step, and the final limiter's reduction too", m.bands[0].length === Math.ceil(2 * MR / 4410) && most(lim) > 1, `${m.bands[0].length} values, limiter ${most(lim).toFixed(1)} dB`);
  const s0 = master.simple({});
  check("the simple view in the middle is the built-in chain", s0.ratio.every((v, i) => v === master.P.ratio[i]) && s0.threshold.every((v, i) => v === master.P.threshold[i]) && s0.maxGain === master.P.maxGain);
  const soft = master.simple({ amount: 0 }), hard = master.simple({ amount: 1 }), slow = master.simple({ punch: 1 });
  check("  amount 0 lets the dynamics through (ratio 1), amount 1 squeezes harder", soft.ratio.every((v) => v === 1) && hard.ratio.every((v, i) => v > master.P.ratio[i]) && hard.threshold.every((v, i) => v < master.P.threshold[i]), `${soft.ratio} / ${hard.ratio}`);
  check("  more punch is a slower attack and release", slow.attackMs > 20 && slow.releaseMs > master.P.releaseMs, `${slow.attackMs} / ${slow.releaseMs} ms`);
  const music = sine(220, -10, 3);
  for (let i = 0; i < music[0].length; i++) { const e = (i % 22050) < 2205 ? 1 : 0.15; music[0][i] *= e; music[1][i] *= e; } // a hit every 0.5 s
  const spread = (y) => { const v = []; for (let i = 0; i + 2205 <= y[0].length; i += 2205) v.push(rmsDb(y[0], i, i + 2205)); v.sort((x, z) => x - z); return v[v.length - 1] - v[0]; };
  // a fast release (Audition's 38 ms) so each hit is measured on its own; the built-in's 411 ms holds across the gaps
  const fast = (amount) => ({ ...master.simple({ amount }), attackMs: 0.5, releaseMs: 38, finishOn: false });
  const lowAmt = spread(master.master(music, MR, null, fast(0.1))), highAmt = spread(master.master(music, MR, null, fast(0.9)));
  check("  a lower amount keeps more of the music's swing", lowAmt > highAmt + 3, `${lowAmt.toFixed(1)} dB against ${highAmt.toFixed(1)} dB`);
}

r = core.prepare(tone([[null, 1], [-20, 12], [null, 1]], R, { freq: 440 }), R, { level: false });
// (this one stops dead, so it gets the fade out: its loudness is said as it is stored, the fade's included)
check("loudness normalization off: the song keeps its level", r.info.gain_db === 0 && r.info.levelled === false && near(r.info.lufs, r.info.lufs_before, 0.001)
  && near(r.info.lufs, core.loudness(r.channels, R), 0.01), `${r.info.lufs} LUFS`);
check("  and is still trimmed", near(r.info.seconds, 12.1, 0.02), `${r.info.seconds} s`);

console.log("Sound quality (round 51): the rate, resampling, rounding, LAME 3.100");
const rates = [[44100, 0, 44100], [48000, 0, 48000], [32000, 0, 48000], [22050, 0, 44100], [88200, 0, 44100], [96000, 0, 48000], [8000, 0, 48000], [11025, 0, 44100],
  [44100, 48000, 48000], [48000, 44100, 44100], [96000, 44100, 44100]];
const wrongRate = rates.filter(([s, set, want]) => core.targetRate(s, set) !== want);
check("the rate: 44.1 and 48 kHz kept, the rest to their family, or the station's setting", !wrongRate.length, wrongRate.map(([s, set]) => `${s}/${set} -> ${core.targetRate(s, set)}`).join(", "));
check("  the uploader's note says what changes, and nothing when nothing does",
  core.rateNote(44100, 0) === "" && core.rateNote(48000, 48000) === "" && /32 kHz to 48 kHz/.test(core.rateNote(32000, 0)) && /44\.1 kHz to 48 kHz.*setting/.test(core.rateNote(44100, 48000)),
  `${core.rateNote(32000, 0)} | ${core.rateNote(44100, 48000)}`);
{
  const RS = 44100, x = tone([[-6, 2]], RS, { freq: 1000 });
  const y = core.resample(x.map((c) => c.slice()), RS, 48000);
  const n = y[0].length, mid = y[0].subarray(4800, n - 4800);
  // the 1 kHz tone must stay 1 kHz at the new rate: count zero crossings over the middle
  let zc = 0; for (let i = 1; i < mid.length; i++) if ((mid[i - 1] < 0) !== (mid[i] < 0)) zc++;
  const hz = zc / 2 / (mid.length / 48000);
  const lvl = 20 * Math.log10(Math.sqrt(mid.reduce((s, v) => s + v * v, 0) / mid.length) * Math.SQRT2);
  check("resampling 44.1 -> 48 kHz: as long, the tone stays at 1 kHz and -6 dBFS", n === Math.round(x[0].length * 48000 / RS) && near(hz, 1000, 1) && near(lvl, -6, 0.01), `${n} samples, ${hz.toFixed(1)} Hz, ${lvl.toFixed(3)} dBFS`);
  const hi = tone([[-6, 1]], 48000, { freq: 23000 });
  const down = core.resample(hi, 48000, 44100)[0].subarray(4410, 44100 - 4410);
  const left = 20 * Math.log10(Math.max(...down.map(Math.abs)) / 0.5);
  check("  48 -> 44.1 kHz: a 23 kHz tone (above the new Nyquist) is filtered out, not folded back", left < -120, `${left.toFixed(1)} dB`);
  const same = core.resample(x, RS, RS);
  check("  the same rate is left alone", same === x || same[0] === x[0]);
}
{
  const q = (bits, dither) => {
    const x = tone([[-20, 2]], 44100, { freq: 441.3 }), ref = x.map((c) => c.slice());
    core.quantize(x, bits, dither, core.rng(1));
    let e = 0; for (let i = 0; i < x[0].length; i++) e += (x[0][i] - ref[0][i]) ** 2;
    return 10 * Math.log10(e / x[0].length);
  };
  check("rounding to 16 bits with TPDF dither adds -96.3 dBFS of steady noise", near(q(16, true), -96.33, 0.3), q(16, true).toFixed(2) + " dBFS");
  check("  without dither -101.1 dBFS", near(q(16, false), -101.1, 0.5), q(16, false).toFixed(2) + " dBFS");
  check("  at 24 bits -144.5 dBFS; 32-bit float leaves the samples alone", near(q(24, true), -144.5, 0.5) && q(32, true) === -Infinity, q(24, true).toFixed(2) + " dBFS");
  const loud = [Float32Array.of(1.5, -1.5, 0.5, 1 / 32768)];
  const i16 = core.toInt16(loud, false)[0];
  check("the final 16 bits are clipped at full scale, not wrapped", i16[0] === 32767 && i16[1] === -32768 && i16[2] === 16384 && i16[3] === 1, [...i16].join(", "));
  const a = core.rng(5), b = core.rng(5);
  check("  the dither's random numbers repeat for the same seed", a() === b() && a() === b());
}
{
  const SwLame = createRequire(import.meta.url)("../assets/vendor/lame-3.100.js");
  const lame = await SwLame();
  check("LAME 3.100 (WebAssembly) loads in Node", lame.UTF8ToString(lame._sw_version()) === "3.100", lame.UTF8ToString(lame._sw_version()));
  for (const LR of [44100, 48000]) {
    const pcm = core.toInt16(tone([[-12, 5]], LR, { freq: 440 }), true);
    const enc = core.encodeLame(lame, pcm, LR, 160, 0);
    const bytes = Buffer.concat(enc.chunks.map((c) => Buffer.from(c)));
    const want = 160000 / 8 * 5;
    check(`  ${LR / 1000} kHz at 160 kbps CBR, -q 0: about 100 kB, its first frame says ${LR} Hz, lowpass 17.5 kHz, delay 576`,
      Math.abs(bytes.length / want - 1) < 0.03 && core.mp3Rate(bytes) === LR && enc.lowpass === 17500 && enc.delay === 576 && enc.quality === 0,
      `${bytes.length} bytes, ${core.mp3Rate(bytes)} Hz, lowpass ${enc.lowpass}, delay ${enc.delay}, q ${enc.quality}`);
  }
  const scales = [96, 128, 160, 192, 224, 256, 320].map((k) => { const h = lame._sw_open(44100, 2, k, 0, 1), s = lame._sw_get(h, 6); lame._sw_close(h); return [k, s]; });
  check("  LAME's own gain cut for low bit rates (0.95 at 160 kbps) is undone: unity at every bit rate the station offers", scales.every(([, s]) => s === 10000),
    scales.map(([k, s]) => `${k}: ${s / 10000}`).join(", "));
  const fast = core.encodeLame(lame, core.toInt16(tone([[-12, 2]], 44100), true), 44100, 128, 9, null, false);
  check("  -q 9 without the bit reservoir works too", fast.quality === 9 && fast.chunks.length > 0, `q ${fast.quality}`);
  let refused = null;
  try { core.encodeLame(lame, core.toInt16(tone([[-12, 1]], 44100), true), 44100, 7, 0); } catch (ex) { refused = ex.message; }
  check("  a bit rate LAME can't do is refused with a reason", refused !== null && /refused|kbps/.test(refused), refused || "no error");
  const head = core.levelTags(new Uint8Array(0), { lufs_before: -12, lufs: -16, gain_db: -4, peak_db: -1, target: -16, levelled: true, mastered: false,
    quality: { encoder: "LAME 3.100", q: 0, kbps: 160, rate: 48000, source_rate: 44100, precision: 32, dither: true } });
  const text = Buffer.from(head).toString("latin1");
  check("the MP3's tag says how it was made", text.includes("STATIONWAGON_PREP") && text.includes("LAME 3.100 q0, 160 kbps CBR, 48000 Hz from 44100 Hz, 32-bit float, TPDF dither"),
    (text.match(/LAME 3\.100[^\0]*/) || [""])[0]);
  check("mp3Rate skips an ID3v2 tag and gives null for what isn't MP3", core.mp3Rate(new Uint8Array([...head, 0xff, 0xfb, 0x94, 0x00, 0, 0, 0, 0])) === 48000 && core.mp3Rate(new Uint8Array(100)) === null);
}

{
  // Round 85 (v1.13): cli/prep-node.mjs, the server's song prep, runs assets/prep-run.js, the chain the browser's worker runs,
  // so the same upload comes out the same from both. Here the Node runner and prep-run.js called directly (as the worker does)
  // get the same WAV, and an upload that isn't audio is refused with prep.js's reason.
  console.log("Song prep on the server (round 85)");
  const node = process.execPath, runner = join(here, "..", "cli", "prep-node.mjs");
  const said = JSON.parse(execFileSync(node, [runner, "--check"], { encoding: "utf8" }));
  check("prep-node.mjs --check says it can run, with LAME 3.100 and the station's FFmpeg 7.1 decoder", said.ok === true && said.lame === "3.100" && /^7\.1/.test(said.decoder),
    JSON.stringify(said));
  const rate = 44100, secs = 4, n = rate * secs, pcm = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    const v = Math.round(32767 * (0.2 * Math.sin(2 * Math.PI * 440 * i / rate) + 0.03 * Math.sin(2 * Math.PI * 3000 * i / rate)));
    pcm.writeInt16LE(v, i * 4); pcm.writeInt16LE(v, i * 4 + 2);
  }
  const head = Buffer.alloc(44);
  head.write("RIFF", 0); head.writeUInt32LE(36 + pcm.length, 4); head.write("WAVEfmt ", 8); head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); head.writeUInt16LE(2, 22); head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 4, 28);
  head.writeUInt16LE(4, 32); head.writeUInt16LE(16, 34); head.write("data", 36); head.writeUInt32LE(pcm.length, 40);
  const wav = Buffer.concat([head, pcm]);
  const dir = mkdtempSync(join(tmpdir(), "sw-prep-node-"));
  try {
    const opts = { kbps: 160, master: {}, level: true, target: -16, quality: { rate: 44100, precision: 32, dither: false, q: 2 } };
    writeFileSync(join(dir, "tone.wav"), wav);
    writeFileSync(join(dir, "job.json"), JSON.stringify({ in: join(dir, "tone.wav"), name: "Tone.wav", out: dir, progress: join(dir, "p.json"), opts }));
    execFileSync(node, [runner, join(dir, "job.json")]);
    const r = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
    const song = readFileSync(join(dir, "song.out")), original = readFileSync(join(dir, "original.out"));
    check("a WAV is prepared: mastered, levelled to -16 LUFS, named .mp3, with a 320 kbps original kept", r.prepared === true && r.song && r.original
      && near(r.info.lufs, -16, 0.1) && r.info.mastered === true && r.name === "Tone.mp3" && r.info.converted.kind === "WAV"
      && core.mp3Rate(song) === 44100 && original.length > song.length, `${r.info.lufs} LUFS, ${song.length} / ${original.length} bytes, ${r.name}`);
    const prog = JSON.parse(readFileSync(join(dir, "p.json"), "utf8"));
    check("its progress file ends at Done", prog.stage === "Done" && prog.progress === 1, JSON.stringify(prog));

    // the same file through prep-run.js as the browser's worker calls it
    const SwPrepRun = createRequire(import.meta.url)("../assets/prep-run.js");
    const SwMaster = createRequire(import.meta.url)("../assets/master-core.js");
    const lameP = createRequire(import.meta.url)("../assets/vendor/lame-3.100.js")();
    const decP = createRequire(import.meta.url)("../assets/vendor/ffmpeg-decode-7.1.js")();
    const w = await SwPrepRun.run(Object.assign({}, opts, { file: new Uint8Array(wav), convert: true }),
      { core, master: SwMaster, lame: () => lameP, decoder: () => decP, post: () => {} });
    const wSong = Buffer.concat(w.chunks.map((c) => Buffer.from(c)));
    const nSong = song.subarray(song.length - wSong.length);
    check("the worker's chain gives the very same MP3 frames and loudness", wSong.equals(nSong) && w.info.lufs === r.info.lufs && w.info.gain_db === r.info.gain_db,
      `${w.info.lufs} / ${r.info.lufs} LUFS, ${wSong.length} bytes`);

    writeFileSync(join(dir, "notes.txt"), "not music at all\n".repeat(100));
    writeFileSync(join(dir, "job2.json"), JSON.stringify({ in: join(dir, "notes.txt"), name: "notes.txt", out: dir, opts }));
    execFileSync(node, [runner, join(dir, "job2.json")]);
    const r2 = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
    check("a file that isn't audio is refused with prep.js's reason", r2.prepared === false && r2.refused === true && /not an audio file/.test(r2.note), r2.note);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log(failed ? `\n${failed} of ${passed + failed} checks failed` : "\nAll checks passed");
process.exit(failed ? 1 : 0);
