// The server-mixed stream (2026-12-01, a test; src/MixStream.php): mixes the regions of the stream where songs overlap,
// with the fades the two-deck player uses, into MP3 pieces that replace the stored pieces there.
//   node mix-node.mjs <job.json>
// job.json: { dir, media, until (ms), regions: [{ id, v, shape, q, pieces: [{ n, file, offset, length }],
//             sources: [{ n, file, first, body_end, fade_in, fade_out }], next: { file, offset } | null }] }
//   pieces   the stored pieces the region replaces, in order (n: their entry)
//   sources  the songs heard in it, in timeline order, each straight after the one before: first is the byte offset of
//            its first piece, body_end where its last piece ends (its tail plays on under the next one), fade_in the
//            fade from the one before (null: none), fade_out its fade under the next one
//   next     the stored piece that follows (its first frame borrows bytes from the region's last frames), or null; with
//            any: true it is a live show's next piece (2026-12-02), maybe not sent yet: see below
//   live     (only with a live show) { <file>: [<show>/<piece>.mp3, ...] }: the show's pieces read one after another
//            as one file, from <live>/ (job.live, the station's storage/live)
// A region at the start of a live show (a song fading out under it) is mixed only as far as the fade goes (and two
// frames more): its frames after that are the studio's own, bridged into as into a stored song, so the join into the
// show's next piece is exactly the studio's. Only a fade that reaches the region's very end has its last frames carry
// the most a frame can borrow (511 bytes, read from the show's own frames before that point).
// For each region, soonest first, until the time is up, it writes <dir>/<id>-<k>.mp3 (one per piece, each exactly as
// many frames as the piece it replaces), then <dir>/<id>.json: { ok: true, frames, kbps, bridged, bytes, ms, cpu_ms }
// or { ok: false, why } when the region can't be mixed (its songs at different sample rates or channel counts).
// Says on stdout { made, unmixable, failed: [{ id, error }], left, ms, cpu_ms, rss_mb, regions: [{ id, frames, ms, cpu_ms }] }.
import { createRequire } from "node:module";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { join, dirname, basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mp3File, borrowed, borrowedMost, bridge, splitFrames, decodeFrames } from "./mix-core.mjs";

const require = createRequire(import.meta.url);
const assets = join(dirname(fileURLToPath(import.meta.url)), "..", "assets");
globalThis.window = globalThis; // fades.js sets window.SwFade: the player's own fade shapes
require(join(assets, "fades.js"));
const SwFade = globalThis.SwFade;
const core = require(join(assets, "prep-core.js"));
const SwPrepRun = require(join(assets, "prep-run.js"));
const SwLame = require(join(assets, "vendor", "lame-3.100.js"));
const SwDecode = require(join(assets, "vendor", "ffmpeg-decode-7.1.js"));

export const VERSION = 1;          // MixStream::VERSION
const S = 1152;                    // samples in an MPEG-1 Layer III frame
const DELAY = 1105;                // LAME's encoder delay (576) and the decoder's (529): decode(encode(x))[k] = x[k - 1105]
const PRE = 4, POST = 4;           // frames encoded before and after the region and dropped (the encoder settles, the end is whole)

let lameReady = null, decReady = null;
const lame = () => (lameReady = lameReady || SwLame());
const decoder = () => (decReady = decReady || SwDecode());

/** Mix and encode one region; returns its result for <id>.json and the pieces' bytes */
export async function render(spec, media, liveDir = null) {
  if (spec.v !== VERSION) throw new Error("this mixer is version " + VERSION + ", the region " + spec.v);
  const files = new Map();
  const file = (name) => {
    if (!files.has(name)) {
      const parts = spec.live && Object.prototype.hasOwnProperty.call(spec.live, name) ? spec.live[name] : null;
      if (parts) {
        // a live show: its pieces one after another (one MP3 stream from the studio, cut on whole frames)
        if (!liveDir) throw new Error("no live folder for " + name);
        for (const p of parts) if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\.mp3$/.test(p)) throw new Error("not a live piece: " + p);
        files.set(name, mp3File(Buffer.concat(parts.map((p) => readFileSync(join(liveDir, p))))));
      } else {
        if (!/^[A-Za-z0-9._-]+\.mp3$/.test(name)) throw new Error("not a song file: " + name);
        files.set(name, mp3File(readFileSync(join(media, name))));
      }
    }
    return files.get(name);
  };
  // every file must have the same rate and channels as the region's first piece (else a discontinuity is needed)
  const ref = file(spec.pieces[0].file).frames[0];
  if (!ref || ref.mono) return { result: { ok: false, why: "mono songs (the mixer makes stereo)" } };
  for (const name of [...spec.pieces.map((p) => p.file), ...spec.sources.map((s) => s.file), ...(spec.next ? [spec.next.file] : [])]) {
    const f = file(name).frames[0];
    if (!f || f.v !== 3 || f.rate !== ref.rate || f.mono !== ref.mono) return { result: { ok: false, why: "songs at different sample rates or channel counts" } };
  }
  const rate = ref.rate;
  // the region's frames, piece by piece
  const counts = spec.pieces.map((p) => { const f = file(p.file); return f.index(p.offset + p.length) - f.index(p.offset); });
  const M = counts.reduce((a, b) => a + b, 0);
  // where each source starts, in frames from the region's first frame (its first piece's owner fixes it, the chain the rest)
  const src = spec.sources.map((s) => ({ ...s, f: file(s.file) }));
  // (the last song's body_end is null when it ends after the region: not needed, so a later Skip leaves the region's id)
  for (const s of src) { s.i0 = s.f.index(s.first); s.body = s.body_end == null ? null : s.f.index(s.body_end) - s.i0; }
  for (let k = 0; k < src.length - 1; k++) if (src[k].body === null) throw new Error("a song before the last has no end");
  const o = src.findIndex((s) => s.n === spec.pieces[0].n);
  if (o < 0) throw new Error("the region's first piece has no source");
  src[o].S = -(src[o].f.index(spec.pieces[0].offset) - src[o].i0);
  for (let k = o - 1; k >= 0; k--) src[k].S = src[k + 1].S - src[k].body;
  for (let k = o + 1; k < src.length; k++) src[k].S = src[k - 1].S + src[k - 1].body;
  let at = 0;
  spec.pieces.forEach((p, k) => {
    const s = src.find((x) => x.n === p.n);
    if (!s || s.S + (s.f.index(p.offset) - s.i0) !== at) throw new Error("the region's pieces don't line up with its songs");
    at += counts[k];
  });
  // into a live show: its fade must end three frames before the region does, so the studio's own frames take over inside
  // it (a 6 s piece and the default 6 s fade end together: the fade is then a few hundredths of a second shorter)
  if (spec.next && spec.next.any && src.length > 1) {
    const live = src[src.length - 1], song = src[src.length - 2];
    const cap = ((M - 3 - live.S) * S) / rate;
    if (live.fade_in && cap > 0.25 && live.fade_in > cap) { live.fade_in = cap; if (song.fade_out) song.fade_out = cap; }
  }
  // the wanted sound, frame -PRE to M + POST (+1 for the codec delay), sample q = r + PRE*S for region sample r
  const L = (PRE + M + POST) * S, total = (PRE + M + POST + 1) * S;
  const mix = [new Float32Array(total), new Float32Array(total)];
  const dec = await decoder();
  const shape = spec.shape || "equal_power";
  src.forEach((s, k) => {
    const from = s.i0 - PRE - s.S; // its file frame at region frame -PRE
    const [l, r] = decodeFrames(SwPrepRun, dec, s.f, from, from + PRE + M + POST + 1);
    const nextS = k + 1 < src.length && s.fade_out ? src[k + 1].S * S : null;
    const endS = nextS === null && s.body !== null ? (s.S + s.body) * S : null; // nothing after it: silent from its end (as the player)
    const inN = s.fade_in ? s.fade_in * rate : 0, outN = s.fade_out ? s.fade_out * rate : 0;
    for (let q = 0; q < total; q++) {
      const reg = q - PRE * S, pos = reg - s.S * S; // region sample, and samples since this song's first frame
      if (pos < 0) continue;
      let g = 1;
      if (inN && pos < inN) g = SwFade.in(shape, pos / inN);
      if (nextS !== null && reg >= nextS) { const x = (reg - nextS) / outN; g *= x >= 1 ? 0 : SwFade.out(shape, x); }
      else if (endS !== null && reg >= endS) g = 0;
      if (g === 0) continue;
      mix[0][q] += g * l[q];
      mix[1][q] += g * r[q];
    }
  });
  // encode it shifted by the codec's delay, each frame on its own (no bit reservoir), then keep the region's frames
  const input = [mix[0].subarray(DELAY, DELAY + L), mix[1].subarray(DELAY, DELAY + L)];
  const seed = parseInt(spec.id.slice(0, 8), 16) || 1;
  const pcm = core.toInt16(input, true, core.rng(seed));
  const nextFile = spec.next ? file(spec.next.file) : null;
  const nextFrame = nextFile ? nextFile.frames[nextFile.index(spec.next.offset)] : null; // (a live show's next piece may not be here yet)
  const kbps = Math.min(256, (nextFrame || file(spec.pieces[spec.pieces.length - 1].file).frames[0]).kbps);
  const enc = core.encodeLame(await lame(), pcm, rate, kbps, spec.q ?? 2, null, false);
  const all = splitFrames(Buffer.concat(enc.chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))));
  if (all.length < PRE + M) throw new Error("the encoder gave " + all.length + " frames, " + (PRE + M) + " wanted");
  let kept = all.slice(PRE, PRE + M);
  // the stored piece after it borrows bytes from the frames before it: the last frames carry them
  let bridged = 0, own = 0;
  const last = src[src.length - 1];
  if (spec.next && spec.next.any) {
    // the start of a live show: mixed only until the fade is over (two frames more for the codec's overlap), then the
    // studio's own frames, bridged into exactly; past the region's end that is the studio's stream as it was sent
    const F = Math.ceil((last.S * S + (last.fade_in || 0) * rate) / S) + 2;
    if (F < M) {
      const at = (r) => last.i0 + (r - last.S); // region frame r in the show's file
      if (at(F) < 0 || at(M) > last.f.frames.length) throw new Error("the live show's frames don't cover the region");
      ({ frames: kept, bridged } = bridge(kept.slice(0, F), borrowed(last.f, at(F))));
      for (let r = F; r < M; r++) { const f = last.f.frames[at(r)]; kept.push(last.f.bytes.subarray(f.off, f.off + f.len)); }
      own = M - F;
    } else {
      ({ frames: kept, bridged } = bridge(kept, borrowedMost(nextFile, nextFile.index(spec.next.offset))));
    }
  } else if (nextFile) {
    const tail = borrowed(nextFile, nextFile.index(spec.next.offset));
    ({ frames: kept, bridged } = bridge(kept, tail));
  }
  const out = [];
  let k = 0;
  for (const n of counts) { out.push(Buffer.concat(kept.slice(k, k + n))); k += n; }
  return { result: { ok: true, frames: M, kbps, bridged, own, bytes: out.reduce((a, b) => a + b.length, 0) }, pieces: out };
}

function writeAtomic(path, data) {
  writeFileSync(path + ".tmp", data);
  renameSync(path + ".tmp", path);
}

async function main(jobPath) {
  const job = JSON.parse(readFileSync(jobPath, "utf8"));
  const t0 = performance.now(), c0 = process.cpuUsage();
  const r = { made: 0, unmixable: 0, failed: [], left: 0, regions: [] };
  for (const spec of job.regions || []) {
    if (job.until && Date.now() > job.until) { r.left++; continue; }
    const id = basename(String(spec.id));
    const t = performance.now(), c = process.cpuUsage();
    try {
      const { result, pieces } = await render(spec, job.media, job.live || null);
      (pieces || []).forEach((bytes, k) => writeAtomic(join(job.dir, `${id}-${k}.mp3`), bytes));
      const cpu = process.cpuUsage(c);
      result.ms = Math.round(performance.now() - t);
      result.cpu_ms = Math.round((cpu.user + cpu.system) / 1000);
      writeAtomic(join(job.dir, `${id}.json`), JSON.stringify(result));
      if (result.ok) r.made++; else r.unmixable++;
      r.regions.push({ id, frames: result.frames || 0, ms: result.ms, cpu_ms: result.cpu_ms, bridged: result.bridged || 0 });
    } catch (ex) {
      r.failed.push({ id, error: String((ex && ex.message) || ex) });
    }
  }
  const cpu = process.cpuUsage(c0);
  r.ms = Math.round(performance.now() - t0);
  r.cpu_ms = Math.round((cpu.user + cpu.system) / 1000);
  r.rss_mb = Math.round(process.resourceUsage().maxRSS / 1024);
  process.stdout.write(JSON.stringify(r));
}

const same = (a, b) => (process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));
if (process.argv[1] && same(fileURLToPath(import.meta.url), process.argv[1])) {
  main(process.argv[2]).catch((ex) => { process.stderr.write(String((ex && ex.stack) || ex)); process.exit(1); });
}
