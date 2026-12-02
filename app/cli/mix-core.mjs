// The server-mixed stream's MP3 frame tools (2026-12-01, a test; src/MixStream.php, cli/mix-node.mjs): reading frames
// the way Mp3::scan does, a frame's borrowed bytes (the bit reservoir), and the bridge that lets a stored song's frames
// carry on after frames the server made.
//
// The bridge: an MP3 frame may start its sound data up to 511 bytes back, inside the frames before it (the "bit
// reservoir"; real songs from LAME do this in nearly every frame). After the server's mixed frames those bytes aren't
// there, so the stored frame that follows would decode noise. The mixer encodes without the reservoir (each frame
// stands on its own), then re-packs its last few frames at 320 kbps (bigger frames, the same sound, the same 1152
// samples each) so their tail holds exactly the bytes the next stored frame borrows. Every player decodes that as one
// unbroken stream.

const BITRATES = {
  3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
BITRATES[0] = BITRATES[2];
const RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

/** The length of an ID3v2 tag at the start (Mp3::id3Size) */
export function id3Size(b) {
  if (b.length > 10 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) {
    return 10 + (((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f)) + (b[5] & 0x10 ? 10 : 0);
  }
  return 0;
}

/** A Layer III frame header at i, or null */
export function header(b, i) {
  if (i + 4 > b.length || b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) return null;
  const v = (b[i + 1] >> 3) & 3, layer = (b[i + 1] >> 1) & 3, bi = (b[i + 2] >> 4) & 15, ri = (b[i + 2] >> 2) & 3;
  if (v === 1 || layer !== 1 || bi === 0 || bi === 15 || ri === 3) return null;
  const kbps = BITRATES[v][bi], rate = RATES[v][ri], pad = (b[i + 2] >> 1) & 1, prot = !(b[i + 1] & 1);
  const mono = (b[i + 3] >> 6) === 3;
  const len = Math.floor(((v === 3 ? 144 : 72) * kbps * 1000) / rate) + pad;
  const side = v === 3 ? (mono ? 17 : 32) : mono ? 9 : 17;
  return { v, bi, ri, kbps, rate, pad, prot, mono, len, side, samples: v === 3 ? 1152 : 576 };
}

/** Every frame of a file, found as Mp3::scan finds them (so the pieces' byte offsets fall on these frames) */
export function parseFrames(b) {
  const out = [];
  let i = id3Size(b);
  while (i + 4 <= b.length) {
    const h = header(b, i);
    if (!h) { i++; continue; }
    const next = i + h.len;
    if (h.len < 24 || (next + 2 <= b.length && (b[next] !== 0xff || (b[next + 1] & 0xe0) !== 0xe0))) {
      if (next < b.length - 128) { i++; continue; } // a false sync word (the last frame may be followed by an ID3v1 tag)
    }
    const si = i + 4 + (h.prot ? 2 : 0);
    const mdb = h.v === 3 ? (b[si] << 1) | (b[si + 1] >> 7) : b[si];
    const at = si + h.side;
    const tag = at + 4 <= b.length && ((b[at] === 0x58 && b[at + 1] === 0x69 && b[at + 2] === 0x6e && b[at + 3] === 0x67) // "Xing"
      || (b[at] === 0x49 && b[at + 1] === 0x6e && b[at + 2] === 0x66 && b[at + 3] === 0x6f)); // "Info"
    out.push({ ...h, off: i, mdb, tag, area: at });
    i = Math.min(next, b.length);
  }
  return out;
}

/** A file read once: its bytes, frames and where each frame starts */
export function mp3File(bytes) {
  const frames = parseFrames(bytes);
  const at = new Map(frames.map((f, i) => [f.off, i]));
  if (frames.length) {
    const last = frames[frames.length - 1];
    at.set(last.off + last.len, frames.length); // the end of the last frame
  }
  return {
    bytes, frames,
    /** the index of the frame starting at this byte offset (or the end) */
    index(off) {
      const i = at.get(off);
      if (i === undefined) throw new Error("no frame starts at byte " + off);
      return i;
    },
  };
}

/** The bytes a frame borrows from the frames before it (its main_data_begin), in order */
export function borrowed(file, k) {
  const need = file.frames[k] ? file.frames[k].mdb : 0;
  if (!need) return Buffer.alloc(0);
  const parts = [];
  let got = 0;
  for (let j = k - 1; j >= 0 && got < need; j--) {
    const f = file.frames[j];
    const area = file.bytes.subarray(f.area, f.off + f.len);
    parts.unshift(area);
    got += area.length;
  }
  if (got < need) throw new Error("frame " + k + " borrows " + need + " bytes, more than the frames before it hold");
  const all = Buffer.concat(parts);
  return all.subarray(all.length - need);
}

/**
 * The most a frame at k could borrow (511 bytes, or all the frames before it hold): the end of the sound data before it.
 * A frame that borrows fewer reads the last of these, so a region ending with them suits whatever frame comes next
 * (a live show's next piece, not sent yet when the region is mixed).
 */
export function borrowedMost(file, k) {
  const parts = [];
  let got = 0;
  for (let j = k - 1; j >= 0 && got < 511; j--) {
    const f = file.frames[j];
    const area = file.bytes.subarray(f.area, f.off + f.len);
    parts.unshift(area);
    got += area.length;
  }
  const all = Buffer.concat(parts);
  return all.subarray(Math.max(0, all.length - 511));
}

/** The total of a Layer III frame's part2_3_length, in bytes: how much of its data area its own sound fills */
export function ownBytes(frame) {
  const h = header(frame, 0);
  const si = 4 + (h.prot ? 2 : 0);
  let bit = si * 8;
  const read = (n) => {
    let v = 0;
    for (let k = 0; k < n; k++, bit++) v = (v << 1) | ((frame[bit >> 3] >> (7 - (bit & 7))) & 1);
    return v;
  };
  if (h.v !== 3) throw new Error("only MPEG-1 frames can be bridged");
  const nch = h.mono ? 1 : 2;
  read(9); read(h.mono ? 5 : 3); read(4 * nch); // main_data_begin, private bits, scfsi
  let bits = 0;
  for (let gr = 0; gr < 2; gr++) for (let ch = 0; ch < nch; ch++) { bits += read(12); read(47); }
  return Math.ceil(bits / 8);
}

/**
 * Re-pack the last frames of a list (frames that each stand on their own: main_data_begin 0) at 320 kbps so their data
 * ends with `tail`, the bytes the next frame borrows. Returns the new list and how many frames were re-packed.
 */
export function bridge(frames, tail) {
  if (!tail.length) return { frames, bridged: 0 };
  if (tail.length > 511) throw new Error("a frame can't borrow " + tail.length + " bytes");
  for (let K = 1; K <= Math.min(12, frames.length); K++) {
    const part = frames.slice(frames.length - K);
    const hs = part.map((f) => header(f, 0));
    if (hs.some((h) => h.v !== 3 || h.prot)) throw new Error("only MPEG-1 frames without a CRC can be bridged");
    const rate = hs[0].rate, side = hs[0].side;
    const size = Math.floor((144 * 320 * 1000) / rate); // 320 kbps, no padding
    const C = size - 4 - side;
    const own = part.map((f, i) => {
      const si = 4, mdb = (f[si] << 1) | (f[si + 1] >> 7);
      if (mdb !== 0) throw new Error("the mixed frames must not use the bit reservoir");
      const u = ownBytes(f);
      return f.subarray(4 + hs[i].side, 4 + hs[i].side + u);
    });
    // place each frame's data from the back: as late as it may go, never more than 511 bytes before its own frame
    let limit = K * C - tail.length;
    const start = new Array(K);
    let ok = true;
    for (let i = K - 1; i >= 0; i--) {
      const end = Math.min(limit, (i + 1) * C);
      let s = end - own[i].length;
      if (s > i * C) s = i * C;
      if (s < i * C - 511 || (i === 0 && s < 0) || s + own[i].length > end) { ok = false; break; }
      start[i] = s;
      limit = s;
    }
    if (!ok) continue;
    const area = Buffer.alloc(K * C);
    own.forEach((d, i) => d.copy(area, start[i]));
    tail.copy(area, K * C - tail.length);
    const made = part.map((f, i) => {
      const out = Buffer.alloc(size);
      f.copy(out, 0, 0, 4 + side);
      out[2] = (14 << 4) | (out[2] & 0x0d); // bitrate 320 kbps, padding off, same rate and private bit
      const mdb = i * C - start[i];
      out[4] = mdb >> 1;
      out[5] = ((mdb & 1) << 7) | (out[5] & 0x7f);
      area.copy(out, 4 + side, i * C, (i + 1) * C);
      return out;
    });
    return { frames: frames.slice(0, frames.length - K).concat(made), bridged: K };
  }
  throw new Error("the borrowed bytes don't fit in the last frames");
}

/** Bytes as frames (Buffers) */
export function splitFrames(bytes) {
  return parseFrames(bytes).map((f) => bytes.subarray(f.off, f.off + f.len));
}

/**
 * Decode frames [i0, i1) of a file to stereo floats ((i1 - i0) × 1152 samples each), with up to 10 frames before them
 * decoded first so the decoder has the borrowed bytes and its own state (then the samples equal a whole-file decode).
 * Frames outside the file decode to silence. A Xing/Info frame decodes as the silent frame it is (not as a header).
 */
export function decodeFrames(run, dec, file, i0, i1) {
  const n = file.frames.length, S = 1152, out = [new Float32Array((i1 - i0) * S), new Float32Array((i1 - i0) * S)];
  const a = Math.max(0, Math.min(n, i0) - 10), b = Math.min(n, i1);
  if (b <= Math.max(0, i0)) return out;
  const first = file.frames[a], last = file.frames[b - 1];
  const bytes = Buffer.from(file.bytes.subarray(first.off, last.off + last.len));
  for (let k = a; k < b; k++) {
    const f = file.frames[k];
    if (f.tag) bytes.fill(0, f.area - first.off, f.area - first.off + 4);
  }
  const d = run.decodeFile(dec, bytes);
  if (d.channels[0].length !== (b - a) * S) throw new Error("the decoder gave " + d.channels[0].length + " samples for " + (b - a) + " frames");
  const right = d.channels[1] || d.channels[0];
  const from = Math.max(a, i0);
  out[0].set(d.channels[0].subarray((from - a) * S, (b - a) * S), (from - i0) * S);
  out[1].set(right.subarray((from - a) * S, (b - a) * S), (from - i0) * S);
  return out;
}
