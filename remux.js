// remux.js: turn joined MPEG-TS segments (H.264 video + AAC audio) into one normal MP4.
// No re-encoding: the code only moves the same audio and video data into MP4 boxes.
// tsToMp4() returns null when the stream uses codecs this code does not handle.
// It sets each entry of `parts` to null after reading it, to free memory.
'use strict';

const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
const CLOCK = 90000; // MPEG-TS timestamps tick at 90 kHz
const WRAP = 8589934592; // 2^33: MPEG-TS timestamps wrap at this value

function concatBytes(chunks, size) {
  const out = new Uint8Array(size);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

function readTs(b, o) {
  return (b[o] & 0x0e) * 536870912 + b[o + 1] * 4194304 + (b[o + 2] & 0xfe) * 16384 + b[o + 3] * 128 + (b[o + 4] >> 1);
}

// Split an H.264 Annex B byte stream into NAL units (without start codes).
function splitNals(b) {
  const nals = [];
  let start = -1;
  let i = 0;
  while (i + 2 < b.length) {
    if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1) {
      if (start >= 0) {
        let end = i;
        while (end > start && b[end - 1] === 0) end--;
        if (end > start) nals.push(b.subarray(start, end));
      }
      i += 3;
      start = i;
    } else {
      i++;
    }
  }
  if (start >= 0 && start < b.length) nals.push(b.subarray(start));
  return nals;
}

// Read width and height from an H.264 SPS.
function parseSps(nal) {
  const rbsp = [];
  for (let i = 1; i < nal.length; i++) {
    if (i >= 3 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue; // emulation prevention
    rbsp.push(nal[i]);
  }
  let pos = 0;
  const bit = () => (rbsp[pos >> 3] >> (7 - (pos++ & 7))) & 1;
  const bits = (n) => { let v = 0; while (n--) v = v * 2 + bit(); return v; };
  const ue = () => { let z = 0; while (!bit() && z < 32) z++; return bits(z) + (2 ** z - 1); };
  const se = () => { const v = ue(); return v & 1 ? (v + 1) / 2 : -v / 2; };
  const profile = bits(8);
  bits(16);
  ue();
  let chroma = 1;
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
    chroma = ue();
    if (chroma === 3) bit();
    ue(); ue(); bit();
    if (bit()) {
      for (let i = 0; i < (chroma !== 3 ? 8 : 12); i++) {
        if (!bit()) continue;
        let last = 8, next = 8;
        for (let j = 0; j < (i < 6 ? 16 : 64); j++) {
          if (next !== 0) next = (last + se() + 256) % 256;
          last = next === 0 ? last : next;
        }
      }
    }
  }
  ue();
  const pocType = ue();
  if (pocType === 0) ue();
  else if (pocType === 1) { bit(); se(); se(); const n = ue(); for (let i = 0; i < n; i++) se(); }
  ue(); bit();
  const wMbs = ue() + 1;
  const hMap = ue() + 1;
  const frameMbsOnly = bit();
  if (!frameMbsOnly) bit();
  bit();
  let cl = 0, cr = 0, ct = 0, cb = 0;
  if (bit()) { cl = ue(); cr = ue(); ct = ue(); cb = ue(); }
  const cropX = chroma === 0 || chroma === 3 ? 1 : 2;
  const cropY = (chroma === 1 ? 2 : 1) * (2 - frameMbsOnly);
  return {
    width: wMbs * 16 - (cl + cr) * cropX,
    height: (2 - frameMbsOnly) * hMap * 16 - (ct + cb) * cropY,
  };
}

// ---- MP4 box writing ----

const str = (s) => [...s].map((c) => c.charCodeAt(0));
const u16 = (v) => [(v >> 8) & 255, v & 255];
const u32 = (v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const u64 = (v) => [...u32(Math.floor(v / 4294967296)), ...u32(v >>> 0)];
const MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000].flatMap(u32);

function box(type, ...parts) {
  const arrs = parts.map((p) => (p instanceof Uint8Array ? p : Uint8Array.from(p)));
  const size = 8 + arrs.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(size);
  out.set(u32(size), 0);
  out.set(str(type), 4);
  let o = 8;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}

const fullBox = (type, version, flags, ...parts) => box(type, [version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255], ...parts);

function u32Table(values) {
  const out = new Uint8Array(values.length * 4);
  const dv = new DataView(out.buffer);
  values.forEach((v, i) => dv.setUint32(i * 4, v));
  return out;
}

// Run-length table of [count, value] pairs.
function runs(values) {
  const out = [];
  for (const v of values) {
    const last = out[out.length - 1];
    if (last && last[1] === v) last[0]++;
    else out.push([1, v]);
  }
  return out;
}

function trak(t) {
  const isVideo = t.kind === 'video';
  const tkhd = fullBox('tkhd', 0, 3, u32(0), u32(0), u32(t.id), u32(0), u32(t.movieDur), u32(0), u32(0),
    u16(0), u16(0), u16(isVideo ? 0 : 0x0100), u16(0), MATRIX, u32(isVideo ? t.width * 65536 : 0), u32(isVideo ? t.height * 65536 : 0));
  const elst = fullBox('elst', 0, 0, u32(t.edits.length),
    ...t.edits.map((e) => [...u32(e.dur), ...u32(e.mediaTime < 0 ? 0xffffffff : e.mediaTime), ...u32(0x00010000)]));
  // Version 1 (64-bit times) only when needed, e.g. a 10 MHz timescale on a long video.
  const mdhd = t.mediaDur > 0xffffffff
    ? fullBox('mdhd', 1, 0, u64(0), u64(0), u32(t.timescale), u64(t.mediaDur), u16(0x55c4), u16(0))
    : fullBox('mdhd', 0, 0, u32(0), u32(0), u32(t.timescale), u32(t.mediaDur), u16(0x55c4), u16(0));
  const hdlr = fullBox('hdlr', 0, 0, u32(0), str(isVideo ? 'vide' : 'soun'), new Uint8Array(12), str(isVideo ? 'VideoHandler' : 'SoundHandler'), [0]);
  const header = isVideo ? fullBox('vmhd', 0, 1, new Uint8Array(8)) : fullBox('smhd', 0, 0, new Uint8Array(4));
  const dinf = box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));
  const sttsRuns = runs(t.durations);
  const entries = t.entries || [t.sampleEntry];
  // chunks: [{ count, entry (1-based), offset }]. Default: all samples in one chunk at `offset`.
  const chunks = t.chunks || [{ count: t.sizes.length, entry: 1, offset: t.offset }];
  const tables = [
    // entries: several sample entries (codec setups), used by `chunks`. Else one: sampleEntry.
    fullBox('stsd', 0, 0, u32(entries.length), ...entries),
    fullBox('stts', 0, 0, u32(sttsRuns.length), u32Table(sttsRuns.flat())),
  ];
  if (t.ctts && t.ctts.some((c) => c !== 0)) {
    const cttsRuns = runs(t.ctts);
    tables.push(fullBox('ctts', 0, 0, u32(cttsRuns.length), u32Table(cttsRuns.flat())));
  }
  if (t.keys) tables.push(fullBox('stss', 0, 0, u32(t.keys.length), u32Table(t.keys)));
  tables.push(
    fullBox('stsc', 0, 0, u32(chunks.length), u32Table(chunks.flatMap((c, i) => [i + 1, c.count, c.entry]))),
    fullBox('stsz', 0, 0, u32(0), u32(t.sizes.length), u32Table(t.sizes)),
    fullBox('co64', 0, 0, u32(chunks.length), ...chunks.map((c) => u64(c.offset))),
  );
  return box('trak', tkhd, box('edts', elst),
    box('mdia', mdhd, hdlr, box('minf', header, dinf, box('stbl', ...tables))));
}

function avc1(sps, pps, width, height) {
  const avcC = box('avcC', [1, sps[1], sps[2], sps[3], 0xff, 0xe1], u16(sps.length), sps, [1], u16(pps.length), pps);
  return box('avc1', new Uint8Array(6), u16(1), u16(0), u16(0), new Uint8Array(12), u16(width), u16(height),
    u32(0x00480000), u32(0x00480000), u32(0), u16(1), new Uint8Array(32), u16(0x0018), u16(0xffff), avcC);
}

function mp4a(aac) {
  const asc = u16((aac.obj << 11) | (aac.sfi << 7) | (aac.ch << 3));
  const dsi = [5, 2, ...asc];
  const dcd = [4, 13 + dsi.length, 0x40, 0x15, 0, 0, 0, ...u32(0), ...u32(0), ...dsi];
  const sl = [6, 1, 2];
  const es = [3, 3 + dcd.length + sl.length, 0, 0, 0, ...dcd, ...sl];
  return box('mp4a', new Uint8Array(6), u16(1), new Uint8Array(8), u16(aac.ch || 2), u16(16), u16(0), u16(0),
    u32(AAC_RATES[aac.sfi] * 65536), fullBox('esds', 0, 0, es));
}

// ---- main ----

// Packed audio segments start with an ID3 tag. Its PRIV frame
// "com.apple.streaming.transportStreamTimestamp" holds the 33-bit start time (90 kHz).
// Returns that time (or undefined) and where the ADTS data starts.
const TS_OWNER = 'com.apple.streaming.transportStreamTimestamp';
function readId3(b) {
  let start = 0, pts;
  while (start + 10 <= b.length && b[start] === 0x49 && b[start + 1] === 0x44 && b[start + 2] === 0x33) {
    const size = (b[start + 6] << 21) | (b[start + 7] << 14) | (b[start + 8] << 7) | b[start + 9];
    const end = Math.min(b.length, start + 10 + size + (b[start + 5] & 0x10 ? 10 : 0));
    for (let p = start + 10; p + 10 <= end;) {
      const id = String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
      const len = (b[p + 4] << 24) | (b[p + 5] << 16) | (b[p + 6] << 8) | b[p + 7];
      if (!/^[A-Z0-9]{4}$/.test(id) || len <= 0) break;
      const body = b.subarray(p + 10, Math.min(end, p + 10 + len));
      if (id === 'PRIV' && body.length >= TS_OWNER.length + 9 &&
          String.fromCharCode(...body.subarray(0, TS_OWNER.length)) === TS_OWNER) {
        const o = TS_OWNER.length + 1; // owner + NUL, then 8 bytes big-endian
        pts = (body[o + 3] & 1) * 2 ** 32 + ((body[o + 4] << 24) >>> 0) + (body[o + 5] << 16) + (body[o + 6] << 8) + body[o + 7];
      }
      p += 10 + len;
    }
    start = end;
  }
  return { pts, start };
}

// Streaming remuxer. Feed TS segments in order with push(). Each push returns the
// video and audio bytes it produced, so the caller can write them to disk and drop them.
// Only small per-frame facts (size, time, keyframe) stay in memory.
// finish() returns the last bytes and `head`: ftyp + moov + mdat header.
// The final file is: head, then all video bytes, then all audio bytes.
// With { separateAudio: true } the audio comes from its own playlist through pushAudio(),
// and any audio inside the video segments is ignored.
// With { audioOnly: true } the video is skipped: the file gets the sound track only (.m4a).
function createTsRemuxer({ separateAudio = false, audioOnly = false } = {}) {
  // TS demux state. `main` reads the video segments, `side` reads separate audio segments.
  const newDemux = () => ({ pmtPid: -1, videoPid: -1, audioPid: -1, videoType: 0, audioType: 0, pmtDone: false, pes: {} });
  const main = newDemux(), side = newDemux();
  const vSizes = [], vPts = [], vDts = [], vKeys = [];
  const aSizes = [];
  let vBytes = 0, aBytes = 0;
  let outVideo = [], outAudio = [];
  let sps = null, pps = null, aac = null, aacLeft = null, firstAudioPts = null;

  let ref = null;
  const unwrap = (t) => {
    if (ref === null) { ref = t; return t; }
    while (t - ref > WRAP / 2) t -= WRAP;
    while (ref - t > WRAP / 2) t += WRAP;
    ref = t;
    return t;
  };

  let lastDts = null, lastDelta = 3000;
  function emitVideo(s) {
    if (s.pts === undefined) { // frame started inside a PES that had no timestamp left for it
      s.dts = lastDts === null ? 0 : lastDts + lastDelta;
      s.pts = s.dts;
    }
    if (lastDts !== null && s.dts > lastDts && s.dts - lastDts < 5 * CLOCK) lastDelta = s.dts - lastDts;
    lastDts = s.dts;
    outVideo.push(s.data);
    vSizes.push(s.data.length);
    vPts.push(s.pts);
    vDts.push(s.dts);
    if (s.key) vKeys.push(vSizes.length); // 1-based sample number
    vBytes += s.data.length;
  }

  // An access unit (one frame) can cross PES boundaries, so frames are cut by the
  // H.264 stream itself: an AUD, SEI/SPS/PPS after a slice, or a slice with first_mb_in_slice = 0.
  let au = null; // { nals, size, key, hasSlice, pts, dts }
  function emitAu() {
    const data = new Uint8Array(au.size);
    const dv = new DataView(data.buffer);
    let o = 0;
    for (const nal of au.nals) { dv.setUint32(o, nal.length); data.set(nal, o + 4); o += 4 + nal.length; }
    emitVideo({ data, pts: au.pts, dts: au.dts, key: au.key });
  }

  // A PES can also end in the middle of a NAL unit. Keep the last NAL (from its start code)
  // and join it with the next PES, so the video is read as one continuous byte stream.
  let vCarry = null;
  function onVideo(payload, pts, dts, final) {
    let b = payload;
    if (vCarry) { b = concatBytes([vCarry, payload], vCarry.length + payload.length); vCarry = null; }
    const nals = splitNals(b);
    if (!final && nals.length) {
      const last = nals.pop();
      vCarry = b.slice(last.byteOffset - b.byteOffset - 3); // include the 00 00 01 start code
    }
    let tsFree = pts !== undefined; // the PES timestamp belongs to the first frame that starts in it
    for (const nal of nals) {
      const type = nal[0] & 0x1f;
      const isSlice = type === 1 || type === 5;
      const starts = type === 9 || ((type === 6 || type === 7 || type === 8) && au?.hasSlice) ||
        (isSlice && au?.hasSlice && (nal[1] & 0x80)); // first_mb_in_slice == 0 is a single 1 bit
      if (!au || starts) {
        if (au?.hasSlice) { emitAu(); au = null; }
        au ||= { nals: [], size: 0, key: false, hasSlice: false, pts: undefined, dts: undefined };
        if (tsFree && au.pts === undefined) { au.pts = pts; au.dts = dts ?? pts; tsFree = false; }
      }
      if (type === 7) { if (!sps) sps = nal.slice(); continue; }
      if (type === 8) { if (!pps) pps = nal.slice(); continue; }
      if (type === 9) continue; // access unit delimiter
      if (type === 5) au.key = true;
      if (isSlice) au.hasSlice = true;
      au.nals.push(nal);
      au.size += 4 + nal.length;
    }
  }

  function onAudio(payload, pts) {
    let b = payload;
    if (aacLeft) { b = concatBytes([aacLeft, payload], aacLeft.length + payload.length); aacLeft = null; }
    if (firstAudioPts === null && pts !== undefined) firstAudioPts = pts;
    let i = 0;
    while (i + 7 <= b.length) {
      if (b[i] !== 0xff || (b[i + 1] & 0xf6) !== 0xf0) { i++; continue; }
      const hdr = b[i + 1] & 1 ? 7 : 9;
      const len = ((b[i + 3] & 3) << 11) | (b[i + 4] << 3) | (b[i + 5] >> 5);
      if (len <= hdr) { i++; continue; }
      if (i + len > b.length) break;
      if (!aac) aac = { obj: (b[i + 2] >> 6) + 1, sfi: (b[i + 2] >> 2) & 0xf, ch: ((b[i + 2] & 1) << 2) | (b[i + 3] >> 6) };
      const frame = b.slice(i + hdr, i + len);
      outAudio.push(frame);
      aSizes.push(frame.length);
      aBytes += frame.length;
      i += len;
    }
    if (i < b.length) aacLeft = b.slice(i);
  }

  function flush(d, pid) {
    const q = d.pes[pid];
    if (!q || !q.size) return;
    const buf = concatBytes(q.chunks, q.size);
    q.chunks = [];
    q.size = 0;
    if (buf.length < 9 || buf[0] !== 0 || buf[1] !== 0 || buf[2] !== 1) return;
    const flags = buf[7];
    const pts = flags & 0x80 ? unwrap(readTs(buf, 9)) : undefined;
    const dts = flags & 0x40 ? unwrap(readTs(buf, 14)) : undefined;
    const payload = buf.subarray(9 + buf[8]);
    if (d === side) { if (pid === d.audioPid) onAudio(payload, pts); }
    else if (pid === d.videoPid) { if (!audioOnly) onVideo(payload, pts, dts); }
    else if (!separateAudio) onAudio(payload, pts);
  }

  function packet(d, b, off) {
    const pusi = b[off + 1] & 0x40;
    const pid = ((b[off + 1] & 0x1f) << 8) | b[off + 2];
    const afc = (b[off + 3] >> 4) & 3;
    const end = off + 188;
    let p = off + 4;
    if (afc & 2) p += b[p] + 1;
    if (!(afc & 1) || p >= end) return;

    if (pid === 0) {
      if (pusi) p += b[p] + 1;
      const secLen = ((b[p + 1] & 0x0f) << 8) | b[p + 2];
      for (let i = p + 8; i + 4 <= Math.min(p + 3 + secLen - 4, end); i += 4) {
        if (((b[i] << 8) | b[i + 1]) !== 0) { d.pmtPid = ((b[i + 2] & 0x1f) << 8) | b[i + 3]; break; }
      }
      return;
    }
    if (pid === d.pmtPid) {
      if (d.pmtDone) return;
      if (pusi) p += b[p] + 1;
      const secLen = ((b[p + 1] & 0x0f) << 8) | b[p + 2];
      const infoLen = ((b[p + 10] & 0x0f) << 8) | b[p + 11];
      const stop = Math.min(p + 3 + secLen - 4, end);
      for (let i = p + 12 + infoLen; i + 5 <= stop;) {
        const st = b[i];
        const esPid = ((b[i + 1] & 0x1f) << 8) | b[i + 2];
        const esInfo = ((b[i + 3] & 0x0f) << 8) | b[i + 4];
        if ([0x1b, 0x24, 0x02, 0x10].includes(st) && d.videoPid < 0) { d.videoPid = esPid; d.videoType = st; }
        if ([0x0f, 0x03, 0x04, 0x81, 0x87, 0x11].includes(st) && d.audioPid < 0) { d.audioPid = esPid; d.audioType = st; }
        i += 5 + esInfo;
      }
      d.pmtDone = true;
      return;
    }
    if (pid === d.videoPid || pid === d.audioPid) {
      if (pusi) flush(d, pid);
      const q = (d.pes[pid] ||= { chunks: [], size: 0 });
      // Copy: the segment buffer must not stay alive just for this piece.
      const c = b.slice(p, end);
      q.chunks.push(c);
      q.size += c.length;
    }
  }

  function drain() {
    const out = { video: outVideo, audio: outAudio };
    outVideo = [];
    outAudio = [];
    return out;
  }

  // Sound only: one AAC track, from its first frame.
  function buildAudioHead() {
    if (!aSizes.length || !aac || !AAC_RATES[aac.sfi]) throw new Error('i18n:errNoAudio');
    const rate = AAC_RATES[aac.sfi];
    const mediaDur = aSizes.length * 1024;
    const movieDur = Math.round((mediaDur * CLOCK) / rate);
    const ftyp = box('ftyp', str('M4A '), u32(0), str('M4A '), str('isom'), str('mp42'));
    const build = (aOff) => box('moov',
      fullBox('mvhd', 0, 0, u32(0), u32(0), u32(CLOCK), u32(movieDur), u32(0x00010000), u16(0x0100),
        new Uint8Array(10), MATRIX, new Uint8Array(24), u32(2)),
      trak({
        id: 1, kind: 'audio', movieDur, timescale: rate, mediaDur, edits: [{ dur: movieDur, mediaTime: 0 }],
        sampleEntry: mp4a(aac), durations: new Array(aSizes.length).fill(1024), sizes: aSizes, offset: aOff,
      }));
    const headSize = ftyp.length + build(0).length + 16;
    const moov = build(headSize);
    const mdatHeader = Uint8Array.from([...u32(1), ...str('mdat'), ...u64(16 + aBytes)]);
    return { head: concatBytes([ftyp, moov, mdatHeader], headSize), hasAudio: true, seconds: movieDur / CLOCK };
  }

  function buildHead() {
    if (audioOnly) return buildAudioHead();
    if (!vSizes.length || !sps || !pps) throw new Error('i18n:errNoH264');

    // Video timing. Bad gaps (stream breaks, ad joins) get the normal frame length.
    const n = vSizes.length;
    const durations = new Array(n);
    let typical = 3000;
    for (let i = 0; i < n - 1; i++) {
      let d = vDts[i + 1] - vDts[i];
      if (d > 0 && d < 5 * CLOCK) typical = d;
      else d = typical;
      durations[i] = d;
    }
    durations[n - 1] = typical;
    // Composition offsets (pts - dts). Some streams have pts < dts on B-frames.
    // MP4 offsets must not be negative, so shift all of them up; the edit list takes the shift back.
    const rawCts = vPts.map((p, i) => p - vDts[i]);
    const minCts = rawCts.reduce((m, c) => Math.min(m, c), 0);
    const ctts = rawCts.map((c) => c - minCts);
    const videoDur = durations.reduce((a, b) => a + b, 0);
    const firstPts = Math.min(...vPts.slice(0, 16));
    const startCts = Math.max(0, firstPts - vDts[0] - minCts);
    const keys = vKeys.length ? vKeys : [1];
    const { width, height } = parseSps(sps);

    // Audio timing: AAC frames are 1024 samples each.
    const hasAudio = Boolean(aSizes.length && aac && AAC_RATES[aac.sfi]);
    const audioEdits = [];
    if (hasAudio) {
      const rate = AAC_RATES[aac.sfi];
      const audioDur = Math.round((aSizes.length * 1024 * CLOCK) / rate);
      let delay = firstAudioPts === null ? 0 : firstAudioPts - firstPts;
      if (Math.abs(delay) > 10 * CLOCK) delay = 0;
      if (delay >= 0) {
        if (delay > 0) audioEdits.push({ dur: delay, mediaTime: -1 });
        audioEdits.push({ dur: audioDur, mediaTime: 0 });
      } else {
        audioEdits.push({ dur: audioDur + delay, mediaTime: Math.round((-delay * rate) / CLOCK) });
      }
    }
    const audioTotal = audioEdits.reduce((a, e) => a + e.dur, 0);
    const movieDur = Math.max(videoDur, audioTotal);

    const ftyp = box('ftyp', str('isom'), u32(0x200), str('isom'), str('iso2'), str('avc1'), str('mp41'));
    const build = (vOff, aOff) => {
      const mvhd = fullBox('mvhd', 0, 0, u32(0), u32(0), u32(CLOCK), u32(movieDur), u32(0x00010000), u16(0x0100),
        new Uint8Array(10), MATRIX, new Uint8Array(24), u32(hasAudio ? 3 : 2));
      const traks = [trak({
        id: 1, kind: 'video', movieDur: videoDur, timescale: CLOCK, mediaDur: videoDur, width, height,
        edits: [{ dur: videoDur, mediaTime: startCts }], sampleEntry: avc1(sps, pps, width, height),
        durations, ctts, keys, sizes: vSizes, offset: vOff,
      })];
      if (hasAudio) {
        traks.push(trak({
          id: 2, kind: 'audio', movieDur: audioTotal, timescale: AAC_RATES[aac.sfi], mediaDur: aSizes.length * 1024,
          edits: audioEdits, sampleEntry: mp4a(aac), durations: new Array(aSizes.length).fill(1024),
          sizes: aSizes, offset: aOff,
        }));
      }
      return box('moov', mvhd, ...traks);
    };
    // Build once to learn the moov size, then again with the real data offsets.
    const headSize = ftyp.length + build(0, 0).length + 16;
    const moov = build(headSize, headSize + vBytes);
    const mdatHeader = Uint8Array.from([...u32(1), ...str('mdat'), ...u64(16 + vBytes + aBytes)]);
    return { head: concatBytes([ftyp, moov, mdatHeader], headSize), width, height, hasAudio, seconds: movieDur / CLOCK };
  }

  return {
    // Returns null when the codecs are not H.264 + AAC. Codecs are known after the first segment.
    push(arrayBuffer) {
      const b = new Uint8Array(arrayBuffer);
      let off = 0;
      while (off + 188 <= b.length) {
        if (b[off] !== 0x47) { off++; continue; }
        packet(main, b, off);
        off += 188;
      }
      if (!audioOnly && main.videoType && main.videoType !== 0x1b) return null; // only H.264 video
      if (!separateAudio && main.audioType && main.audioType !== 0x0f) return null; // only AAC audio
      return drain();
    },
    // One segment of the separate audio playlist: TS, or packed audio (ADTS AAC after an ID3 tag).
    // Returns null when the audio is not AAC.
    pushAudio(arrayBuffer) {
      const b = new Uint8Array(arrayBuffer);
      if (b[0] === 0x47) {
        let off = 0;
        while (off + 188 <= b.length) {
          if (b[off] !== 0x47) { off++; continue; }
          packet(side, b, off);
          off += 188;
        }
        if (side.audioType && side.audioType !== 0x0f) return null;
      } else {
        const { pts, start } = readId3(b);
        if (b[start] !== 0xff || (b[start + 1] & 0xf6) !== 0xf0) return null; // not ADTS AAC
        onAudio(b.subarray(start), pts === undefined ? undefined : unwrap(pts));
      }
      return drain();
    },
    finish() {
      flush(main, main.videoPid);
      flush(main, main.audioPid);
      flush(side, side.audioPid);
      onVideo(new Uint8Array(0), undefined, undefined, true); // the kept last NAL
      if (au?.hasSlice) { emitAu(); au = null; }
      return { ...drain(), ...buildHead() };
    },
  };
}

// In-memory helper for short clips (thumbnails, tests). Returns null for other codecs.
function tsToMp4(parts) {
  const r = createTsRemuxer();
  const video = [], audio = [];
  for (const p of parts) {
    const out = r.push(p);
    if (!out) return null;
    video.push(...out.video);
    audio.push(...out.audio);
  }
  const end = r.finish();
  video.push(...end.video);
  audio.push(...end.audio);
  const blob = new Blob([end.head, ...video, ...audio], { type: 'video/mp4' });
  return { blob, width: end.width, height: end.height, hasAudio: end.hasAudio };
}

if (typeof module !== 'undefined') module.exports = { tsToMp4, createTsRemuxer };
