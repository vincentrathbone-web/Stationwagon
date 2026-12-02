// Test of the server-mixed stream (2026-12-01; src/MixStream.php, cli/mix-node.mjs, api/stream.php?mix=1): a throwaway
// station with real music (songs, jingles and ads cut from the user's album and prepared like uploads: LAME 3.100,
// 224 kbps, bit reservoir on), half an hour run on a simulated clock through the mixed playlist (every 2 s), with the
// background mixer every minute, two Skips (one mixed in time by the playlist's kick, one while the mixer is held, so
// it goes out as stored pieces after a discontinuity, as the plain stream does), then the whole published stream put
// together from the playlists' addresses, decoded, and compared with the two-deck player's mix worked out here from
// the timeline (player.js's fades). Also measures what mixing costs: CPU and memory per region and per hour of stream,
// disk, and the mixed playlist's own time. After the run a live show (one recording cut into 6 pieces on whole frames,
// as the studio sends it): the song before it fades out under its first piece, mixed on the server (2026-12-02), joined
// with no break to the song and to the show's next piece, and its sound compared with the two-deck player's.
//   SW_PHP=<php> node app/tests/mixstream_test.mjs [--minutes 30] [--shape equal_power|linear|s_curve] [--keep]
// The music: SW_MUSIC (default the Alruin album on this PC). Needs Laragon's MySQL (as the PHP tests).
import { createRequire } from "node:module";
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { mp3File, decodeFrames } from "../cli/mix-core.mjs";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const assets = join(here, "..", "assets");
globalThis.window = globalThis;
require(join(assets, "fades.js"));
const SwFade = globalThis.SwFade;
const core = require(join(assets, "prep-core.js"));
const run = require(join(assets, "prep-run.js"));
const lame = await require(join(assets, "vendor", "lame-3.100.js"))();
const dec = await require(join(assets, "vendor", "ffmpeg-decode-7.1.js"))();

const arg = (name, def) => { const i = process.argv.indexOf("--" + name); return i > 0 ? process.argv[i + 1] : def; };
const PHP = process.env.SW_PHP || "C:/laragon/bin/php/php-8.3.36-Win32-vs16-x64/php.exe";
const MUSIC = process.env.SW_MUSIC || "D:/Music/Albert musiek/Alruin-20250110T143949Z-001/Alruin/Johannesburg Recordings";
const MINUTES = Number(arg("minutes", 30));
const SHAPE = arg("shape", "equal_power");
const S = 1152;

let failures = 0;
const check = (what, ok, detail = "") => { console.log((ok ? "  ok   " : "  FAIL ") + what + (detail !== "" ? "  (" + detail + ")" : "")); if (!ok) failures++; };
const dB = (x) => (x <= 0 ? -Infinity : 10 * Math.log10(x));
const sum = (a) => a.reduce((x, y) => x + y, 0);
const median = (a) => { const b = [...a].sort((x, y) => x - y); return b[b.length >> 1]; };
const work = join(tmpdir(), "sw-mixtest-" + process.pid);
mkdirSync(work, { recursive: true });
const helper = (cmd, input) => {
  const f = join(work, "in-" + cmd + ".json");
  writeFileSync(f, JSON.stringify(input));
  return JSON.parse(execFileSync(PHP, [join(here, "mix_helper.php"), cmd, JSON.stringify({ file: f })], { maxBuffer: 1 << 30, encoding: "utf8" }));
};

let station = null;
try {
  // ---- 1. Test music: excerpts of the album, prepared like uploads ----------------------------------
  console.log("Test music");
  const albumFiles = readdirSync(MUSIC).filter((f) => /^(0[3-9]|1[0-2]) .*\.mp3$/.test(f)).sort();
  check("the album is there", albumFiles.length >= 8, MUSIC);
  const clip = (file, from, secs, name) => {
    const d = run.decodeFile(dec, readFileSync(join(MUSIC, file)));
    const len = d.channels[0].length, n = Math.floor(secs * d.rate), fadeN = Math.floor(0.02 * d.rate);
    if (len < n + d.rate) throw new Error(`${file} is too short for a ${secs} s clip`);
    const a = Math.min(Math.floor(from * d.rate), len - n - d.rate); // inside the track, however short
    const ch = [0, 1].map((c) => d.channels[Math.min(c, d.channels.length - 1)].slice(a, a + n));
    for (const x of ch) for (let i = 0; i < fadeN; i++) { x[i] *= i / fadeN; x[n - 1 - i] *= i / fadeN; } // song prep's 20 ms fades
    const enc = core.encodeLame(lame, core.toInt16(ch, true), d.rate, 224, 2, null, true);
    const path = join(work, name + ".mp3");
    writeFileSync(path, Buffer.concat(enc.chunks.map((c) => Buffer.from(c))));
    return path;
  };
  const songs = [];
  albumFiles.slice(0, 8).forEach((f, i) => songs.push({ path: clip(f, 50 + i * 7, 42 + i * 2.3, "song" + i), title: "Song " + i, kind: "song" }));
  songs.push({ path: clip(albumFiles[0], 20, 4.2, "jingle0"), title: "Jingle short", kind: "jingle" });
  songs.push({ path: clip(albumFiles[1], 30, 8.7, "jingle1"), title: "Jingle long", kind: "jingle" });
  songs.push({ path: clip(albumFiles[2], 40, 15, "ad0"), title: "Ad one", kind: "ad" });
  // a live show after the run: one 37 s recording cut into 6 pieces of 230 frames (6.008 s, as the studio cuts them: a
  // piece goes once it holds 6 s), each piece the next bytes of the one before (its frames borrow across the cut)
  const liveRec = mp3File(readFileSync(clip(albumFiles[3], 10, 37.0, "live")));
  const liveFrames = liveRec.frames.filter((f) => !f.tag);
  const liveParts = [];
  for (let k = 0; k < 6; k++) {
    const fs = liveFrames.slice(k * 230, (k + 1) * 230), path = join(work, "live-" + k + ".mp3");
    writeFileSync(path, Buffer.concat(fs.map((f) => liveRec.bytes.subarray(f.off, f.off + f.len))));
    liveParts.push([path, (fs.length * S) / fs[0].rate]);
  }
  check("the live show's pieces borrow bytes across their cuts, as a studio's do", liveParts.slice(1).every(([p]) => mp3File(readFileSync(p)).frames[0].mdb > 0));
  songs.push({ path: clip(albumFiles[3], 25, 22.4, "ad1"), title: "Ad two", kind: "ad" });
  const sample = mp3File(readFileSync(songs[0].path)).frames;
  const borrowing = sample.filter((f) => f.mdb > 0).length / sample.length;
  check("the test songs borrow bytes from the frames before them, as real uploads do (the bit reservoir)", borrowing > 0.5, (100 * borrowing).toFixed(0) + " % of frames");

  // ---- 2. A throwaway station ------------------------------------------------------------------------
  console.log("A throwaway station");
  station = helper("setup", {
    songs,
    settings: { crossfade_seconds: 8, segment_seconds: 6, skip_fade_seconds: 4, fade_shape: SHAPE, cut_lead_seconds: 1,
      jingles_crossfade_seconds: 1.5, jingles_crossfade_after_seconds: 1.5, ads_crossfade_seconds: 1.5, ads_crossfade_after_seconds: 1.5, silence_db: 0 },
    jingles: { enabled: "1", every: "2" },
    ads: { enabled: "1", every: "3", per_break: "2", gap_minutes: "0", daily_target: 400 },
  });
  check("installed with " + songs.length + " clips", station.tracks.length === songs.length, station.root);

  // ---- 3. The simulated clock through the mixed playlist ---------------------------------------------
  console.log(`${MINUTES} minutes through the mixed playlist (a simulated clock, every 2 s)`);
  const t0 = Math.floor(Date.now() / 1000) + 0.25, t1 = t0 + MINUTES * 60;
  // half a minute after a background run (every minute from t0), so the first Skip's region is made by the playlist's kick
  // two Skips from about a third and three fifths of the way (the helper waits for a song with 20 s or more left, so
  // each Skip changes the plan); the mixer held for a minute from the second
  const ask1 = t0 + Math.floor(MINUTES * 0.33) * 60 + 30.5, ask2 = t0 + Math.floor(MINUTES * 0.6) * 60 + 30.5;
  const tSim = performance.now();
  // the first 90 s as after a quiet spell: no background runs (nobody listened), so the playlist mixes what it lists
  // itself; and the mixer held for a minute from the second Skip
  const quietUntil = t0 + 90;
  const sim = helper("simulate", { root: station.root, db: station.db, t0, t1, step: 2, fill_every: 60, skips: [ask1, ask2],
    hold_after: [[1, 61]], quiet_until: quietUntil, node: process.execPath,
    live: { parts: liveParts }, hang: true });
  console.log(`  (took ${((performance.now() - tSim) / 1000).toFixed(1)} s)`);
  const skip1 = sim.skips[0] ? sim.skips[0].at : Infinity, skip2 = sim.skips[1] ? sim.skips[1].at : Infinity; // when they happened
  check("the playlist answered every time once the first piece was 8 s old", sim.playlists.every((p) => p.status === 200 || p.t < t0 + 10), sim.playlists.filter((p) => p.status !== 200 && p.t >= t0 + 10).length + " not");
  check("both Skips cut a song with 20 s or more left", sim.skips.length === 2 && sim.skips.every((s) => (s.result || s).cut_at),
    sim.skips.map((s) => ((s.result || s).cut_at ? "at +" + Math.round(s.at - t0) + " s" : JSON.stringify(s.result || s).slice(0, 200))).join(", "));
  check("the mixer was started by the playlist after the first Skip (its kick)", sim.fills.some((f) => f.why === "kick" && f.t >= skip1 && f.t < skip1 + 4 && f.stats && f.stats.made > 0));
  const coldRuns = sim.fills.filter((f) => f.why === "playlist" && f.t < quietUntil && f.stats && f.stats.made > 0);
  check("after a quiet spell the playlist mixed the crossfades it was about to list itself", coldRuns.length > 0 && sim.fills.every((f) => f.t >= quietUntil || f.why === "playlist"),
    coldRuns.map((f) => `${f.stats.made} at +${(f.t - t0).toFixed(0)} s in ${f.stats.proc_ms} ms`).join(", ") || "none");

  // ---- 4. The playlists: every piece keeps its address and discontinuity number ----------------------
  console.log("The playlists");
  const segs = new Map(); // msn -> { uri, dsn, dur }
  let unstable = 0, badTarget = 0;
  for (const p of sim.playlists) {
    if (p.status !== 200) continue;
    const lines = p.body.trim().split("\n");
    const head = (k) => Number((lines.find((l) => l.startsWith(k)) || ":").split(":")[1]);
    const target = head("#EXT-X-TARGETDURATION:");
    let msn = head("#EXT-X-MEDIA-SEQUENCE:"), dsn = head("#EXT-X-DISCONTINUITY-SEQUENCE:"), dur = null;
    for (const l of lines) {
      if (l === "#EXT-X-DISCONTINUITY") dsn++;
      else if (l.startsWith("#EXTINF:")) { dur = parseFloat(l.slice(8)); if (Math.round(dur) > target) badTarget++; }
      else if (!l.startsWith("#")) {
        const old = segs.get(msn);
        if (old && (old.uri !== l || old.dsn !== dsn)) unstable++;
        if (!old) segs.set(msn, { uri: l, dsn, dur });
        msn++;
      }
    }
  }
  const msns = [...segs.keys()].sort((a, b) => a - b);
  check("every piece kept its address and discontinuity number in every later playlist", unstable === 0, unstable + " changed");
  check("no piece is missing between the first and the last", msns.length > 0 && msns.every((m, i) => i === 0 || m === msns[i - 1] + 1), msns.length + " pieces");
  check("no piece is longer than the target duration", badTarget === 0);
  // a song taken out of the library while still in the recent plan (no pieces any more): the next playlist is whole
  // (no PHP warnings in it, unbroken numbering) and agrees with the earlier ones
  {
    const rm = sim.removed_song;
    let bad = 0, count = 0, dsnEnd = -1;
    if (rm && rm.status === 200) {
      const lines = rm.body.trim().split("\n");
      const head = (k) => Number((lines.find((l) => l.startsWith(k)) || ":").split(":")[1]);
      let msn = head("#EXT-X-MEDIA-SEQUENCE:"), dsn = head("#EXT-X-DISCONTINUITY-SEQUENCE:");
      for (const l of lines) {
        if (l === "#EXT-X-DISCONTINUITY") dsn++;
        else if (!l.startsWith("#")) { const old = segs.get(msn); if (old && (old.uri !== l || old.dsn !== dsn)) bad++; count++; msn++; }
      }
      dsnEnd = dsn;
    }
    const maxDsn = Math.max(...[...segs.values()].map((s) => s.dsn));
    check("a song taken out of the library while still in the recent plan: the playlist carries on whole", !!rm && rm.status === 200 && rm.body.startsWith("#EXTM3U\n") && count > 0 && bad === 0 && dsnEnd >= maxDsn,
      rm ? `${rm.title}: ${count} pieces, ${bad} changed` : "no song to take out");
  }
  // a live show after the run: the song before it fades out under its first piece (mixed on the server); the rest is
  // carried as the studio's own pieces, as in the plain stream
  {
    const lv = sim.live || {};
    const parse = (body) => { // [{ msn, dsn, uri }]
      const lines = body.trim().split("\n"), head = (k) => Number((lines.find((l) => l.startsWith(k)) || ":").split(":")[1]);
      let msn = head("#EXT-X-MEDIA-SEQUENCE:"), dsn = head("#EXT-X-DISCONTINUITY-SEQUENCE:");
      const out = [];
      for (const l of lines) { if (l === "#EXT-X-DISCONTINUITY") dsn++; else if (l && !l.startsWith("#")) out.push({ msn: msn++, dsn, uri: l }); }
      return out;
    };
    const mixed = new Map(), plain = new Map();
    let notOk = 0, moved = 0;
    for (const p of lv.playlists || []) {
      if (p.mixed.status !== 200 || !p.mixed.body.startsWith("#EXTM3U\n")) { notOk++; continue; }
      for (const s of parse(p.mixed.body)) { const old = mixed.get(s.msn); if (old && (old.uri !== s.uri || old.dsn !== s.dsn)) moved++; if (!old) mixed.set(s.msn, s); }
      if (p.plain.status === 200) for (const s of parse(p.plain.body)) if (!plain.has(s.msn)) plain.set(s.msn, s);
    }
    const ms = [...mixed.keys()].sort((a, b) => a - b);
    const le = (lv.entries || []).find((e) => e.type === "live");
    const liveMs = le ? ms.filter((m) => m >= le.seq && m < le.seq + le.piece_count) : [];
    check("a live show after the run: it went live, took its 6 pieces and ended", !!(lv.went && lv.went.public_id) && lv.sent === 6 && !!lv.ended && !(lv.errors || []).length,
      lv.went ? `${lv.sent} pieces${(lv.errors || []).length ? ": " + lv.errors.join(", ") : ""}` : "never went live");
    check("  the mixed playlist answered every time, and kept every piece's address and number", (lv.playlists || []).length > 0 && notOk === 0 && moved === 0, `${notOk} not answered, ${moved} changed`);
    check("  it lists all 6 live pieces, one after the other", liveMs.length === 6 && liveMs.every((m, i) => i === 0 || m === liveMs[i - 1] + 1),
      liveMs.length + " live pieces" + (liveMs.length ? `, ${liveMs[0]} to ${liveMs[liveMs.length - 1]}` : ""));
    const isMix = (m) => /storage\/mix\//.test(mixed.get(m).uri), isLive = (m) => /storage\/live\//.test(mixed.get(m).uri);
    check("  its first piece is mixed on the server (the song fading out under the DJ), the other five are the studio's",
      liveMs.length === 6 && isMix(liveMs[0]) && liveMs.slice(1).every(isLive), liveMs.map((m) => mixed.get(m).uri.replace(/^.*\//, "")).join(" "));
    const strip = (u) => u.replace(/^(\.\.\/)+/, "");
    const differ = ms.filter((m) => plain.has(m) && !/storage\/mix\//.test(mixed.get(m).uri) && strip(mixed.get(m).uri) !== strip(plain.get(m).uri));
    const compared = ms.filter((m) => plain.has(m)).length;
    check("  every piece not mixed is the plain stream's piece at the same number (the live ones too)", differ.length === 0 && compared >= ms.length - 2,
      `${compared} compared, ${differ.length} differ${differ.length ? ": " + differ.slice(0, 2).map((m) => m + " " + mixed.get(m).uri + " / " + plain.get(m).uri).join("; ") : ""}`);
    const breakAt = (m) => mixed.has(m - 1) && mixed.get(m).dsn !== mixed.get(m - 1).dsn;
    const after = liveMs.length ? liveMs[liveMs.length - 1] + 1 : null;
    check("  no discontinuity from the song into the show or inside it (one stream), one out of it (the next song starts as it was stored)",
      liveMs.length > 0 && mixed.has(liveMs[0] - 1) && !breakAt(liveMs[0]) && after !== null && mixed.has(after) && breakAt(after) && liveMs.slice(1).every((m) => !breakAt(m)));
    // the sound: the song's last stored piece, the mixed piece and the show's next piece, decoded as one byte stream as a
    // player gets them, against the two-deck player's mix (the song's tail fading out as the show fades in)
    if (liveMs.length === 6 && isMix(liveMs[0]) && mixed.has(liveMs[0] - 1)) {
      const root = station.root;
      const fetchUri = (uri) => {
        const u = uri.replace(/^(\.\.\/)+/, "");
        const m = u.match(/seg\/(\d+)-(\d+)\/([A-Za-z0-9._-]+\.mp3)$/);
        if (m) return readFileSync(join(root, "storage", "media", m[3])).subarray(Number(m[1]), Number(m[1]) + Number(m[2]));
        return readFileSync(join(root, u));
      };
      const songPiece = fetchUri(mixed.get(liveMs[0] - 1).uri), mixPiece = fetchUri(mixed.get(liveMs[0]).uri), next = fetchUri(mixed.get(liveMs[1]).uri);
      const part0 = readFileSync(liveParts[0][0]), part1 = readFileSync(liveParts[1][0]);
      const mp = mp3File(mixPiece), p0 = mp3File(part0), M = p0.frames.length;
      check("  the mixed piece has exactly the frames of the studio's piece", mp.frames.length === M, `${mp.frames.length} of ${M}`);
      let own = 0;
      while (own < M && mp.frames[M - 1 - own] && Buffer.compare(mixPiece.subarray(mp.frames[M - 1 - own].off, mp.frames[M - 1 - own].off + mp.frames[M - 1 - own].len),
        part0.subarray(p0.frames[M - 1 - own].off, p0.frames[M - 1 - own].off + p0.frames[M - 1 - own].len)) === 0) own++;
      check("  once the fade is over its frames are the studio's own, so the join into the show's next piece is exactly the studio's", own >= 1, `the last ${own} frame(s)`);
      check("  the show's next piece is the studio's piece, byte for byte", Buffer.compare(next, part1) === 0);
      // decode: [song piece | mixed piece | next piece] as one stream; the reference from the whole song and the whole show
      const sp = mp3File(songPiece), joined = mp3File(Buffer.concat([songPiece, mixPiece, next]));
      const got = decodeFrames(run, dec, joined, 0, joined.frames.length);
      const sEntry = (lv.entries || []).filter((e) => e.type === "song" && e.seq + e.piece_count === le.seq).pop();
      const songFile = sEntry && mp3File(readFileSync(join(root, "storage", "media", sEntry.file)));
      const showRec = mp3File(Buffer.concat(liveParts.map(([p]) => readFileSync(p))));
      const show = decodeFrames(run, dec, showRec, 0, showRec.frames.length);
      if (songFile) {
        const rate = p0.frames[0].rate, songPcm = decodeFrames(run, dec, songFile, 0, songFile.frames.length);
        const u = mixed.get(liveMs[0] - 1).uri.match(/seg\/(\d+)-(\d+)\//); // the song's last stored piece: offset-length
        const songAt = songFile.index(Number(u[1]) + Number(u[2])) * S; // the song's tail from where that piece ends
        const fade = Math.min(Math.max(0.3, Math.min(sEntry.fade_out, (sEntry.full || sEntry.play) - sEntry.play + 0.001)), ((M - 3) * S) / rate), fadeN = fade * rate;
        const a = sp.frames.length * S; // where the show starts in the decoded stream
        const F = Math.ceil(fadeN / S) + 2;
        check("  mixed only until the fade is over and two frames more", own === M - F, `${M - own} mixed frames, ${F} wanted for a ${fade.toFixed(2)} s fade`);
        // the two-deck player's mix (the song's tail fading out as the show fades in), then the show alone, against the decode
        const b = a + M * S, W = Math.round(0.1 * rate), W5 = Math.round(0.005 * rate);
        const want = [new Float64Array(M * S + W), new Float64Array(M * S + W)];
        for (let j = 0; j < M * S + W; j++) {
          const x = j / fadeN, gin = x >= 1 ? 1 : SwFade.in(SHAPE, x), gout = x >= 1 ? 0 : SwFade.out(SHAPE, x);
          for (let c = 0; c < 2; c++) want[c][j] = gout * (songPcm[c][songAt + j] || 0) + gin * show[c][j];
        }
        const nsr = (from, to) => { let e = 0, r = 0; for (let j = from; j < to; j++) for (let c = 0; c < 2; c++) { r += want[c][j] ** 2; e += (got[c][a + j] - want[c][j]) ** 2; } return e / Math.max(r, 1e-12); };
        const db = (x) => (10 * Math.log10(x + 1e-12)).toFixed(1);
        const snr = -10 * Math.log10(nsr(0, M * S) + 1e-12);
        check("  the fade sounds as the two-deck player mixes it: the song's tail fading out as the show fades in", snr > 20, `signal to error ${snr.toFixed(1)} dB over the piece, the fade ${fade.toFixed(2)} s`);
        // the join into the next piece: that piece decodes as the show itself (its borrowed bytes carried), and no click:
        // the error in 5 ms steps from 50 ms before the join to 50 ms after it, as a share of the sound there, no higher
        // than the new encoding's own error inside the piece (from half a second in to 0.2 s before its end)
        const afterDb = -10 * Math.log10(nsr(M * S, M * S + W) + 1e-12);
        check("  the show's next piece decodes as the show itself (100 ms from the join)", afterDb > 40, `signal to error ${afterDb.toFixed(1)} dB`);
        const inside = [];
        for (let j = Math.round(0.5 * rate); j + W5 <= M * S - Math.round(0.2 * rate); j += W5) inside.push(nsr(j, j + W5));
        let worst = 0;
        for (let j = M * S - Math.round(0.05 * rate); j + W5 <= M * S + Math.round(0.05 * rate); j += W5) worst = Math.max(worst, nsr(j, j + W5));
        const lim = Math.max(...inside);
        check("  no click at the join (its error no higher than the mixed piece's own inside it)", inside.length > 0 && worst <= lim,
          `join worst ${db(worst)} dB, inside the piece worst ${db(lim)} dB, median ${db(median(inside))} dB`);
      } else check("  the song before the show is in the timeline", false);
    }
    const mixedAfter = ms.filter((m) => after !== null && m > after && /storage\/mix\//.test(mixed.get(m).uri)).length;
    check("  after the show the AutoDJ's crossfades are mixed again", mixedAfter > 0, mixedAfter + " mixed pieces after it");
  }
  // a mixer that hangs: the playlist that mixes for itself stops it after a few seconds and sends the stored pieces
  {
    const h = sim.hang || {};
    check("a mixer that hangs keeps a listener's playlist waiting about 7 s at most (up to 4 s for the mixer, then 3 s): inside a player's 10 s",
      !!h.region && h.status === 200 && h.ms < 8500 && h.ms > 3000, h.region ? `${(h.ms / 1000).toFixed(1)} s` : "no region to try");
    check("  and that crossfade goes out as its stored pieces, marked to try again later", !!h.region && !h.listed && h.decided === "f" && h.failed_mark === true,
      h.region ? `listed mixed: ${h.listed}, decided ${h.decided}, fail mark ${h.failed_mark}` : "");
  }
  const regionOf = (m) => { const x = segs.get(m).uri.match(/storage\/mix\/([0-9a-f]+)-(\d+)\.mp3$/); return x ? x[1] : null; };
  const regionPieces = new Map();
  for (const m of msns) { const id = regionOf(m); if (id) { if (!regionPieces.has(id)) regionPieces.set(id, []); regionPieces.get(id).push(m); } }
  const mixedCount = sum([...regionPieces.values()].map((x) => x.length));
  check("pieces where songs overlap are mixed on the server", regionPieces.size >= MINUTES, regionPieces.size + " regions, " + mixedCount + " of " + msns.length + " pieces");
  const discs = new Set(msns.filter((m, i) => i > 0 && segs.get(m).dsn !== segs.get(msns[i - 1]).dsn));

  // ---- 5. The stream as a player gets it -------------------------------------------------------------
  console.log("The stream put together, decoded and compared with the two-deck player's mix");
  const media = join(station.root, "storage", "media"), mixDir = join(station.root, "storage", "mix");
  const files = new Map();
  const song = (name) => { if (!files.has(name)) files.set(name, mp3File(readFileSync(join(media, name)))); return files.get(name); };
  const bytesOf = (uri) => {
    let m = uri.match(/seg\/(\d+)-(\d+)\/([A-Za-z0-9._-]+\.mp3)$/);
    if (m) return song(m[3]).bytes.subarray(Number(m[1]), Number(m[1]) + Number(m[2]));
    m = uri.match(/storage\/mix\/([0-9a-f]+-\d+\.mp3)$/);
    if (m) return readFileSync(join(mixDir, m[1]));
    throw new Error("unknown address " + uri);
  };
  // the timeline as it aired: each piece's entry, and where each entry's first frame is in the stream
  const list = sim.entries;
  const iOfN = new Map(list.map((e, i) => [e.n, i]));
  const framesOf = (e, from, to) => sum(sim.pieces[e.track_id].slice(from, to).map(([o, l]) => song(e.file).index(o + l) - song(e.file).index(o)));
  const msnInfo = new Map();
  for (const e of list) if (e.type === "song") sim.pieces[e.track_id].slice(0, e.piece_count).forEach(([off, len, sec], k) => msnInfo.set(e.seq + k, { e, k, sec, frames: framesOf(e, k, k + 1) }));
  const frameAt = new Map();
  let fr = 0, wrongFrames = 0;
  for (const m of msns) {
    frameAt.set(m, fr);
    if (mp3File(Buffer.from(bytesOf(segs.get(m).uri))).frames.length !== msnInfo.get(m).frames) wrongFrames++;
    fr += msnInfo.get(m).frames;
  }
  check("every mixed piece has exactly as many frames as the stored piece it replaces", wrongFrames === 0, wrongFrames + " differ");
  const firstFrame = new Map(); // entry n -> its first frame in the stream's numbering
  for (const m of msns) { const { e, k } = msnInfo.get(m); if (!firstFrame.has(e.n)) firstFrame.set(e.n, frameAt.get(m) - framesOf(e, 0, k)); }
  const contig = (i) => i > 0 && list[i - 1].type === "song" && list[i].type === "song" && Math.abs(list[i - 1].start + list[i - 1].play - list[i].start) <= 0.05;
  const fadeOf = (e) => Math.max(0.3, Math.min(e.fade_out, (e.full || e.play) - e.play + 0.001));
  const rate = song(list.find((e) => e.type === "song").file).frames[0].rate;
  // stored pieces where songs overlap: what the held Skip sent out (the song alone, a hard cut as the plain stream has)
  const fallback = new Set();
  for (const m of msns) {
    if (regionOf(m)) continue;
    const { e, k } = msnInfo.get(m), i = iOfN.get(e.n);
    const t = sum(sim.pieces[e.track_id].slice(0, k).map((p) => p[2]));
    if (contig(i) && t < fadeOf(list[i - 1]) - 0.002) fallback.add(m);
  }
  // a break: a stored piece where songs overlap, unless it is the next bytes of the stored piece before it (same song)
  const fbStarts = [...fallback].filter((m) => !(segs.has(m - 1) && !regionOf(m - 1) && msnInfo.get(m - 1).e.n === msnInfo.get(m).e.n));
  const pieceStart = (m) => { const { e, k } = msnInfo.get(m); return e.start + sum(sim.pieces[e.track_id].slice(0, k).map((p) => p[2])); };
  check("the Skip while the mixer was held went out as its stored pieces, and nothing else did", fallback.size > 0 && fbStarts.length >= 1 && [...fallback].every((m) => pieceStart(m) >= skip2 - 10),
    fallback.size + " stored piece(s) where songs overlap, from +" + Math.min(...[...fallback].map((m) => pieceStart(m) - t0)).toFixed(0) + " s (the held Skip at +" + (skip2 - t0).toFixed(0) + " s)");
  check("  each break into them has a discontinuity, and there are no others", fbStarts.every((m) => discs.has(m)) && [...discs].every((m) => fbStarts.includes(m)),
    "at " + [...discs].join(", ") + "; breaks at " + fbStarts.join(", "));
  // the songs decoded whole (the reference's sources)
  const pcmOf = new Map();
  const songPcm = (name) => { if (!pcmOf.has(name)) { const f = song(name); pcmOf.set(name, decodeFrames(run, dec, f, 0, f.frames.length)); } return pcmOf.get(name); };
  /** The two-deck player's mix (player.js ahead.gain), sample-exact, for stream samples [s0, s0 + n); a stored fallback piece has its song alone */
  function reference(s0, n) {
    const out = [new Float64Array(n), new Float64Array(n)];
    const own = new Int32Array(n).fill(-1); // in a fallback piece: the entry whose song alone is heard
    for (const m of fallback) {
      const a = frameAt.get(m) * S - s0, b = a + msnInfo.get(m).frames * S;
      for (let j = Math.max(0, a); j < Math.min(n, b); j++) own[j] = msnInfo.get(m).e.n;
    }
    list.forEach((e, i) => {
      if (e.type !== "song" || !firstFrame.has(e.n)) return;
      const pcm = songPcm(e.file), S0 = firstFrame.get(e.n) * S;
      const from = Math.max(0, S0 - s0), to = Math.min(n, S0 + pcm[0].length - s0);
      if (from >= to) return;
      const nx = list[i + 1];
      const next = nx && contig(i + 1) && firstFrame.has(nx.n) ? firstFrame.get(nx.n) * S : null;
      const inN = contig(i) ? fadeOf(list[i - 1]) * rate : 0, outN = fadeOf(e) * rate;
      const bodyEnd = S0 + framesOf(e, 0, e.piece_count) * S;
      for (let j = from; j < to; j++) {
        const s = s0 + j, pos = s - S0;
        if (own[j] >= 0) { if (own[j] === e.n) { out[0][j] += pcm[0][pos]; out[1][j] += pcm[1][pos]; } continue; }
        let g = 1;
        if (inN && pos < inN) g = SwFade.in(SHAPE, pos / inN);
        if (next !== null) { if (s >= next) { const x = (s - next) / outN; g *= x >= 1 ? 0 : SwFade.out(SHAPE, x); } }
        else if (s >= bodyEnd) g = 0;
        if (g) { out[0][j] += g * pcm[0][pos]; out[1][j] += g * pcm[1][pos]; }
      }
    });
    return out;
  }
  // the continuous runs (split where the playlist says discontinuity), each decoded as one byte stream
  const runs = [];
  for (const m of msns) { if (!runs.length || discs.has(m)) runs.push([]); runs[runs.length - 1].push(m); }
  const runOf = new Map();
  for (const r of runs) {
    const stream = mp3File(Buffer.concat(r.map((m) => bytesOf(segs.get(m).uri))));
    for (const m of r) runOf.set(m, { r, stream, base: frameAt.get(r[0]) });
  }
  /** Decode pieces ms (consecutive, one run) and their reference */
  function window(ms) {
    const { stream, base } = runOf.get(ms[0]);
    const f0 = frameAt.get(ms[0]) - base, f1 = frameAt.get(ms[ms.length - 1]) - base + msnInfo.get(ms[ms.length - 1]).frames;
    return { got: decodeFrames(run, dec, stream, f0, f1), ref: reference((base + f0) * S, (f1 - f0) * S), s0: (base + f0) * S, n: (f1 - f0) * S };
  }
  // (a) every mixed region with a piece either side: its sound, timing and joins
  const R = [];
  const kindOf = (x) => (x.ad ? "ad" : x.jingle ? "jingle" : x.cut ? "skipped song" : "song");
  for (const [id, pm] of regionPieces) {
    const before = pm[0] - 1, after = pm[pm.length - 1] + 1;
    if (!segs.has(before) || !segs.has(after) || runOf.get(before).r !== runOf.get(after).r) continue;
    const ms = [];
    for (let m = before; m <= after; m++) ms.push(m);
    const { got, ref, s0 } = window(ms);
    const a = frameAt.get(pm[0]) * S - s0, b = frameAt.get(after) * S - s0;
    let es = 0, ee = 0;
    for (let j = a; j < b; j++) for (let c = 0; c < 2; c++) { es += ref[c][j] ** 2; ee += (got[c][j] - ref[c][j]) ** 2; }
    let bestLag = 0, best = -Infinity;
    for (let lag = -64; lag <= 64; lag++) {
      let x = 0;
      for (let j = a + 2048; j < b - 2048; j += 3) x += got[0][j] * ref[0][j + lag];
      if (x > best) { best = x; bestLag = lag; }
    }
    const W5 = Math.round(rate * 0.005);
    const win = (from) => { let e = 0, r = 0; for (let j = from; j < from + W5; j++) for (let c = 0; c < 2; c++) { e += (got[c][j] - ref[c][j]) ** 2; r += ref[c][j] ** 2; } return [e, r]; };
    // a click: a burst of error within a frame of a join, against the error 2 to 8 frames into the region, each as a
    // share of the sound there (the new encoding's own noise rises and falls with the music)
    const joinDbAt = (at, dir) => {
      const base = [];
      for (let j = at + (dir > 0 ? 2 : -8) * S; j + W5 <= at + (dir > 0 ? 8 : -2) * S; j += W5) base.push(win(j));
      const floor = 0.01 * median(base.map((x) => x[1])) + 1e-12;
      const nsr = ([e, r]) => e / Math.max(r, floor);
      const usual = median(base.map(nsr));
      let worst = 0;
      for (let j = at - S; j + W5 <= at + S; j += W5) worst = Math.max(worst, nsr(win(j)));
      return dB(worst / Math.max(usual, 1e-20));
    };
    const jStart = joinDbAt(a, 1), jEnd = joinDbAt(b, -1);
    const worstAt = jStart >= jEnd ? "start" : "end";
    // the same measure at points inside the region, where nothing joins: how much the encoding's own noise varies
    const inside = [];
    for (let p = a + 10 * S; p <= b - 10 * S; p += 20 * S) inside.push(joinDbAt(p, 1));
    let bs = 0, be = 0;
    for (let j = b; j < b + 2 * S; j++) for (let c = 0; c < 2; c++) { bs += ref[c][j] ** 2; be += (got[c][j] - ref[c][j]) ** 2; }
    const kinds = new Set();
    for (const m of pm) { const { e } = msnInfo.get(m), i = iOfN.get(e.n); if (contig(i)) kinds.add(kindOf(list[i - 1]) + " → " + kindOf(e)); }
    R.push({ id, msn: pm[0], pieces: pm.length, snr: dB(es / Math.max(ee, 1e-20)), lag: bestLag, joinDb: Math.max(jStart, jEnd), joinStart: jStart, joinEnd: jEnd, worstAt, inside,
      afterSnr: dB(bs / Math.max(be, 1e-20)), kind: [...kinds].join(", "), levelDb: dB(es / (2 * (b - a))) });
  }
  check("every mixed region was measured (those with a piece either side in the published stream)", R.length >= regionPieces.size - 2 && R.length >= 5, R.length + " of " + regionPieces.size);
  const minSnr = Math.min(...R.map((r) => r.snr)), worstJoin = Math.max(...R.map((r) => r.joinDb)), minAfter = Math.min(...R.map((r) => r.afterSnr));
  check("every mixed region sits exactly in time (best match at a lag of 0 samples)", R.every((r) => r.lag === 0), [...new Set(R.map((r) => r.lag))].join(", "));
  check("the mixed sound matches the two-deck player's mix (signal to error 15 dB or more in every region)", minSnr >= 15, "lowest " + minSnr.toFixed(1) + " dB, median " + median(R.map((r) => r.snr)).toFixed(1) + " dB");
  // no clicks: the error within a frame of a join, against that 2 to 8 frames into the region, no worse than the same
  // measure anywhere inside the regions (where the encoding's own noise rises and falls with the music)
  const joinsAll = R.flatMap((r) => [r.joinStart, r.joinEnd]), insideAll = R.flatMap((r) => r.inside);
  const insideMax = Math.max(...insideAll);
  check("no clicks at the joins (the error at a join no higher, against the sound nearby, than anywhere inside the regions)",
    worstJoin <= Math.max(10, insideMax + 3) && median(joinsAll) <= median(insideAll) + 3,
    `joins: median ${median(joinsAll).toFixed(1)} dB, worst ${worstJoin.toFixed(1)} dB; inside: median ${median(insideAll).toFixed(1)} dB, worst ${insideMax.toFixed(1)} dB (${insideAll.length} points)`);
  check("the stored frames after a region decode cleanly (their borrowed bytes carried by the region's last frames)", minAfter >= 15, "lowest " + minAfter.toFixed(1) + " dB");
  const kinds = new Set(R.flatMap((r) => r.kind.split(", ")).filter(Boolean));
  check("regions of every kind: song → song, into and out of jingles and ads, out of a skipped song",
    kinds.has("song → song") && ["→ jingle", "→ ad"].every((x) => [...kinds].some((k) => k.endsWith(x)))
      && ["jingle →", "ad →", "skipped song"].every((x) => [...kinds].some((k) => k.startsWith(x))), [...kinds].join("; "));
  // (b) all of it in windows: stored pieces bit for bit away from the joins, and no gaps
  let pureChecked = 0, pureExact = 0, gaps = 0;
  const gapsAt = new Set();
  for (const r of runs) {
    for (let w = 0; w < r.length; w += 8) {
      const ms = r.slice(w, w + 8);
      const { got, ref, s0, n } = window(ms);
      const joins = []; // stream samples where the bytes change source
      ms.forEach((m, i) => {
        const prev = w + i > 0 ? r[w + i - 1] : null;
        if (prev === null || regionOf(prev) !== regionOf(m) || (!regionOf(m) && msnInfo.get(prev).e.n !== msnInfo.get(m).e.n)) joins.push(frameAt.get(m) * S);
      });
      for (const m of ms) {
        if (regionOf(m) || fallback.has(m)) continue;
        const a = frameAt.get(m) * S - s0, b = a + msnInfo.get(m).frames * S;
        let exact = true, counted = 0;
        for (let j = a; j < b; j++) {
          if (joins.some((x) => s0 + j - x >= 0 && s0 + j - x < 3 * S)) continue;
          counted++;
          if (Math.abs(got[0][j] - ref[0][j]) > 1e-6 || Math.abs(got[1][j] - ref[1][j]) > 1e-6) { exact = false; break; }
        }
        if (counted) { pureChecked++; if (exact) pureExact++; }
      }
      const win = Math.round(rate * 0.01);
      for (let j = 0; j + win <= n; j += win) {
        let e = 0, er = 0;
        for (let q = j; q < j + win; q++) { e += got[0][q] ** 2 + got[1][q] ** 2; er += ref[0][q] ** 2 + ref[1][q] ** 2; }
        if (e / (2 * win) < 1e-9 && er / (2 * win) > 1e-4) { gaps++; gapsAt.add(ms.find((m) => s0 + j < (frameAt.get(m) + msnInfo.get(m).frames) * S)); }
      }
    }
  }
  check("stored pieces decode bit for bit as the stored songs (away from the joins)", pureChecked >= MINUTES * 5 && pureExact === pureChecked, pureExact + " of " + pureChecked);
  check("no gaps in the sound (10 ms of silence where the mix has music)", gaps === 0, gaps + " found" + (gaps ? " in piece(s) " + [...gapsAt].join(", ") : ""));

  // ---- 6. What it costs ------------------------------------------------------------------------------
  console.log("What it costs");
  const regs = sim.fills.flatMap((f) => (f.stats && f.stats.regions) || []);
  const cpu = regs.map((r) => r.cpu_ms), wall = regs.map((r) => r.ms);
  const procCpu = sum(sim.fills.map((f) => (f.stats && f.stats.cpu_ms) || 0));
  const procMs = sum(sim.fills.map((f) => (f.stats && f.stats.ms) || 0));
  const procAll = sum(sim.fills.map((f) => (f.stats && f.stats.proc_ms) || 0));
  const nRuns = sim.fills.filter((f) => f.stats).length;
  const startMs = median(sim.fills.filter((f) => f.stats).map((f) => f.stats.proc_ms - f.stats.ms));
  const rss = Math.max(...sim.fills.map((f) => (f.stats && f.stats.rss_mb) || 0));
  const aheadMin = sim.ahead / 60;
  const hours = (MINUTES + aheadMin) / 60; // the mixer also made what was due up to AHEAD_SECONDS ahead
  const diskBytes = sum(readdirSync(mixDir).filter((f) => f.endsWith(".mp3")).map((f) => statSync(join(mixDir, f)).size));
  const plMs = sim.playlists.filter((p) => !p.mixed).map((p) => p.ms).sort((a, b) => a - b); // (those that mixed first: below)
  const plMixed = sim.playlists.filter((p) => p.mixed).map((p) => p.ms);
  console.log(`  a new station's first request plans its first songs: ${Math.round(sim.plan_ms)} ms (the plain stream's too; not in the playlist times below)`);
  const share = (procCpu + nRuns * startMs) / 1000 / (hours * 3600); // Node's start counted as CPU
  console.log(`  regions mixed: ${regs.length} in ${sim.fills.length} runs of the mixer (${sim.fills.filter((f) => f.why === "kick").length} started by the playlist's kick)`);
  console.log(`  per region: CPU median ${median(cpu)} ms, max ${Math.max(...cpu)} ms; time median ${median(wall)} ms, max ${Math.max(...wall)} ms; borrowed bytes carried in ${[...new Set(regs.map((r) => r.bridged))].sort().join(" or ")} frame(s)`);
  console.log(`  this run (clips of 4 to 58 s, so about 4 times the joins of real music, and two Skips that throw away what was mixed after them): ${(procCpu / 1000).toFixed(1)} s of CPU in ${nRuns} runs, ${(procAll / 1000).toFixed(1)} s with Node's start (median ${startMs} ms a run), for ${MINUTES} min of stream and ${aheadMin} min ahead: ${(100 * share).toFixed(2)} % of one core; memory at most ${rss} MB`);
  // a real hour of music: about 15 songs of 3 to 4 minutes, a jingle every 2 songs and a break of 2 ads every 3 songs make
  // some 30 joins; 40 here. A run mixes what is due in the next AHEAD_SECONDS once the soonest is LEAD_SECONDS away: with a
  // join every 90 s, 2 or 3 a run; 2 here. A run's first region carries Node's warming up, the others not; Node's start
  // is counted as CPU (more than it is).
  const REAL_JOINS = 40, REAL_RUNS = REAL_JOINS / 2;
  const withRuns = sim.fills.filter((f) => f.stats && f.stats.regions && f.stats.regions.length);
  const firstCpu = median(withRuns.map((f) => f.stats.regions[0].cpu_ms));
  const laterCpu = median(withRuns.flatMap((f) => f.stats.regions.slice(1).map((r) => r.cpu_ms))) ?? firstCpu;
  const realS = (REAL_RUNS * (startMs + firstCpu) + (REAL_JOINS - REAL_RUNS) * laterCpu) / 1000, realShare = realS / 3600;
  const worstS = (REAL_JOINS * (startMs + firstCpu)) / 1000;
  const perRegionBytes = diskBytes / Math.max(1, readdirSync(mixDir).filter((f) => /^[0-9a-f]{16}\.json$/.test(f)).length);
  console.log(`  a run's first region ${firstCpu} ms of CPU, the others ${laterCpu} ms (median); Node's start ${startMs} ms`);
  console.log(`  a real hour of music (about ${REAL_JOINS} joins in ${REAL_RUNS} runs): about ${realS.toFixed(0)} s of CPU an hour, ${(100 * realShare).toFixed(2)} % of one core (${(100 * worstS / 3600).toFixed(2)} % if every join had a run of its own); disk about ${((REAL_JOINS * perRegionBytes) / 1e6).toFixed(0)} MB an hour (kept 2 hours)`);
  console.log(`  disk in this run: ${(diskBytes / 1e6).toFixed(1)} MB of mixed pieces`);
  console.log(`  the mixed playlist in PHP: median ${median(plMs).toFixed(1)} ms, 95th percentile ${plMs[Math.floor(plMs.length * 0.95)].toFixed(1)} ms, max ${plMs[plMs.length - 1].toFixed(1)} ms (at ${sim.playlists.filter((p) => !p.mixed).sort((x, y) => y.ms - x.ms).slice(0, 3).map((p) => "+" + Math.round(p.t - t0) + " s " + Math.round(p.ms) + " ms").join(", ")}); ${plMixed.length} that mixed first (a cold start): at most ${Math.round(Math.max(0, ...plMixed))} ms`);
  console.log(`  the regions: SNR median ${median(R.map((r) => r.snr)).toFixed(1)} dB (lowest ${minSnr.toFixed(1)}), joins worst ${worstJoin.toFixed(1)} dB, after a region lowest ${minAfter.toFixed(1)} dB`);
  check("mixing a region takes well under a second of CPU (median)", median(cpu) < 1000, median(cpu) + " ms");
  check("the mixer uses under 1 % of one core for a real hour of music", realShare < 0.01, (100 * realShare).toFixed(2) + " %");
  check("  and under 5 % in this run, with its short clips and Skips", share < 0.05, (100 * share).toFixed(2) + " %");
  check("the mixed playlist answers in under 50 ms (95th percentile, PHP's own time)", plMs[Math.floor(plMs.length * 0.95)] < 50, plMs[Math.floor(plMs.length * 0.95)].toFixed(1) + " ms");
  // the clean-up (every minute from the background jobs): old mixed files and marks go, new ones and the state stay,
  // and the mixer's run log is cut to its newest half once it passes its limit
  const cl = helper("cleanup_scene", {});
  check("the clean-up removes mixed files and marks after 2 hours, keeps newer ones and the state",
    cl.gone === 4 && JSON.stringify(cl.kept) === JSON.stringify(["cccccccccccccccc-0.mp3", "cccccccccccccccc.json", "state-1.json", "stats.log"]), cl.gone + " removed; kept " + cl.kept.join(", "));
  check("  and cuts the mixer's run log to its newest half, whole lines, once it passes 1 MB",
    cl.log_before > cl.log_max && cl.log_after <= cl.log_max / 2 && cl.log_after > cl.log_max / 2 - 400 && cl.log_whole && cl.log_last === cl.n - 1,
    `${(cl.log_before / 1024).toFixed(0)} KB to ${(cl.log_after / 1024).toFixed(0)} KB, ${cl.log_lines} whole lines, the newest kept`);
  writeFileSync(join(work, "regions.json"), JSON.stringify({ regions: R, fills: sim.fills.map((f) => ({ t: +(f.t - t0).toFixed(1), why: f.why, ...(f.stats || {}), lines: f.lines })),
    entries: list.map((e) => ({ n: e.n, type: e.type, title: e.title, start: +(e.start - t0).toFixed(1), end: +(e.end - t0).toFixed(1), cut: !!e.cut, jingle: !!e.jingle, ad: !!e.ad })), skips: [skip1 - t0, skip2 - t0], regionPieces: [...regionPieces] }, null, 1));
  console.log("  details: " + join(work, "regions.json"));
} finally {
  if (station && !process.argv.includes("--keep")) {
    try { helper("cleanup", { root: station.root, db: station.db }); } catch (ex) { console.log("  (clean-up: " + ex.message + ")"); }
  } else if (station) console.log("  kept: " + station.root + " and database " + station.db);
}
console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
