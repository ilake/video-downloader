// fmp4.js: turn fragmented MP4 streams (DASH, CMAF) into one normal MP4. No re-encoding.
// Each track has an init segment (moov) and media segments (moof + mdat).
// pushSegment() returns the raw sample bytes, so the caller writes them to disk.
// Only per-sample facts (size, duration, offset, keyframe) stay in memory.
// finish() returns `head`: ftyp + moov + mdat header. The final file is: head, video bytes, audio bytes.
// Uses the box helpers in remux.js.
'use strict';

// Child boxes of b[start..end): [{ type, start, end, body }] where body is the first byte after the header.
function boxesIn(b, start = 0, end = b.length) {
  const out = [];
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p);
    const type = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
    let body = p + 8;
    if (size === 1) { size = dv.getUint32(p + 8) * 4294967296 + dv.getUint32(p + 12); body = p + 16; }
    else if (size === 0) size = end - p;
    if (size < 8 || p + size > end) break;
    out.push({ type, start: p, end: p + size, body });
    p += size;
  }
  return out;
}
const child = (b, parent, type) => boxesIn(b, parent.body, parent.end).find((x) => x.type === type);
const path = (b, parent, ...types) => types.reduce((p, t) => p && child(b, p, t), parent);

// Read a 64-bit or 32-bit unsigned number.
const read64 = (dv, o) => dv.getUint32(o) * 4294967296 + dv.getUint32(o + 4);

// Facts from an init segment, one entry per track: timescale, sample entry, size, default sample values.
function readInit(buf) {
  const b = new Uint8Array(buf);
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) throw new Error('i18n:errFormat'); // WebM
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const moov = boxesIn(b).find((x) => x.type === 'moov');
  const traks = moov ? boxesIn(b, moov.body, moov.end).filter((x) => x.type === 'trak') : [];
  if (!traks.length) throw new Error('i18n:errFormat');
  const mvex = child(b, moov, 'mvex');
  const trexes = mvex ? boxesIn(b, mvex.body, mvex.end).filter((x) => x.type === 'trex') : [];
  const out = [];
  for (const trak of traks) {
    const hdlr = path(b, trak, 'mdia', 'hdlr');
    const handler = String.fromCharCode(...b.subarray(hdlr.body + 8, hdlr.body + 12));
    if (handler !== 'vide' && handler !== 'soun') continue; // subtitles, timed metadata
    const tkhd = child(b, trak, 'tkhd');
    const v = b[tkhd.body];
    const trackId = dv.getUint32(tkhd.body + (v === 1 ? 20 : 12));
    const sizeAt = tkhd.body + (v === 1 ? 88 : 76); // width, height: 16.16 fixed point
    const width = dv.getUint32(sizeAt) >>> 16, height = dv.getUint32(sizeAt + 4) >>> 16;
    const mdhd = path(b, trak, 'mdia', 'mdhd');
    const timescale = dv.getUint32(mdhd.body + (b[mdhd.body] === 1 ? 20 : 12));
    const stsd = path(b, trak, 'mdia', 'minf', 'stbl', 'stsd');
    const entry = boxesIn(b, stsd.body + 8, stsd.end)[0];
    if (!entry) throw new Error('i18n:errFormat');
    if (entry.type === 'encv' || entry.type === 'enca') throw new Error('i18n:errEncrypted');
    // Defaults for samples, from mvex/trex.
    const defaults = { duration: 0, size: 0, flags: 0 };
    for (const trex of trexes) {
      if (dv.getUint32(trex.body + 4) !== trackId) continue;
      defaults.duration = dv.getUint32(trex.body + 12);
      defaults.size = dv.getUint32(trex.body + 16);
      defaults.flags = dv.getUint32(trex.body + 20);
    }
    // Edit list: players shift the track back by its first media time (often the B-frame delay).
    let shift = 0;
    const elst = path(b, trak, 'edts', 'elst');
    if (elst) {
      const ver = b[elst.body];
      const count = dv.getUint32(elst.body + 4);
      const size = ver === 1 ? 20 : 12;
      for (let i = 0, o = elst.body + 8; i < count; i++, o += size) {
        const mediaTime = ver === 1 ? Number(dv.getBigInt64(o + 8)) : dv.getInt32(o + 4);
        if (mediaTime >= 0) { shift = mediaTime; break; } // skip empty edits
      }
    }
    out.push({
      kind: handler === 'vide' ? 'video' : 'audio',
      trackId, timescale, width, height, defaults, shift,
      sampleEntry: b.slice(entry.start, entry.end),
    });
  }
  if (!out.length) throw new Error('i18n:errFormat');
  return out;
}

const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// One chunk per run of samples with the same sample entry: { count, entry (1-based), offset }.
// The samples of a track are stored one after another from `offset` on.
function chunksOf(t, offset) {
  const out = [];
  let at = offset;
  t.runs.forEach((r, i) => {
    const end = i + 1 < t.runs.length ? t.runs[i + 1].start : t.sizes.length;
    if (end === r.start) return;
    out.push({ count: end - r.start, entry: r.entry + 1, offset: at });
    for (let k = r.start; k < end; k++) at += t.sizes[k];
  });
  return out;
}

// { audioOnly: true }: video tracks are skipped, the file gets the sound track only (.m4a).
function createFmp4Remuxer({ audioOnly = false } = {}) {
  const tracks = {}; // kind -> track: at most one video and one audio track in the output
  const routes = {}; // source -> { trackId -> { track, scale, defaults } }

  // Add the init segment of one source (a stream or file). It may hold a video track, an audio track, or both.
  // A kind that is already taken by another source is ignored: the first source wins.
  // Calling it again for the same source starts its next part (a DASH period): the samples that follow
  // are added to the same track, with times converted to that track's timescale.
  // A part whose codec setup (sample entry) differs gets its own entry in the track (stsd), so that
  // players read its samples with the right setup. Dimensions and timescale stay those of the first init.
  // pto: presentation time offset of the source, in seconds (DASH).
  function addInit(source, initBuf, pto = 0) {
    const route = (routes[source] = {});
    for (const info of readInit(initBuf)) {
      if (audioOnly && info.kind === 'video') continue;
      const t = tracks[info.kind];
      if (t && t.source !== source) continue;
      if (t) {
        // shift: this part's edit list delay (B-frames). The track's own edit list covers only the first part,
        // so later parts take it off their composition offsets.
        route[info.trackId] = { track: t, scale: t.timescale / info.timescale, defaults: info.defaults, shift: info.shift };
        let entry = t.entries.findIndex((e) => sameBytes(e, info.sampleEntry));
        if (entry < 0) entry = t.entries.push(info.sampleEntry) - 1;
        const last = t.runs[t.runs.length - 1];
        if (last.start === t.sizes.length) last.entry = entry; // no samples yet with the previous entry
        else if (last.entry !== entry) t.runs.push({ start: t.sizes.length, entry });
        continue;
      }
      tracks[info.kind] = {
        ...info, source, pto, sizes: [], durations: [], ctts: [], keys: [], firstDts: null, bytes: 0,
        entries: [info.sampleEntry], // sample entries (stsd)
        runs: [{ start: 0, entry: 0 }], // from sample `start` on, samples use entries[entry]
      };
      route[info.trackId] = { track: tracks[info.kind], scale: 1, defaults: info.defaults, shift: 0 };
    }
  }

  // One media segment of a source. `rangeStart`: where the segment starts in its file (for absolute data offsets).
  // Returns the sample bytes per kind: { video, audio }.
  function pushSegment(source, buf, rangeStart = 0) {
    const route = routes[source] || {};
    const b = new Uint8Array(buf);
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const out = { video: [], audio: [] };
    for (const moof of boxesIn(b).filter((x) => x.type === 'moof')) {
      let prevEnd = moof.start;
      for (const traf of boxesIn(b, moof.body, moof.end).filter((x) => x.type === 'traf')) {
        const tfhd = child(b, traf, 'tfhd');
        const hf = dv.getUint32(tfhd.body) & 0xffffff;
        const r = route[dv.getUint32(tfhd.body + 4)];
        const t = r && r.track;
        let o = tfhd.body + 8; // after version/flags and track_ID
        // Data offsets count from: base-data-offset, else the moof (always so with default-base-is-moof),
        // else the end of the previous track's data in this moof.
        let base = hf & 0x20000 ? moof.start : prevEnd;
        if (hf & 0x1) { base = read64(dv, o) - rangeStart; o += 8; }
        if (hf & 0x2) o += 4; // sample description index
        const defaults = r ? r.defaults : { duration: 0, size: 0, flags: 0 };
        const defDur = hf & 0x8 ? dv.getUint32((o += 4) - 4) : defaults.duration;
        const defSize = hf & 0x10 ? dv.getUint32((o += 4) - 4) : defaults.size;
        const defFlags = hf & 0x20 ? dv.getUint32((o += 4) - 4) : defaults.flags;
        const tfdt = child(b, traf, 'tfdt');
        // Start time of the track: from the first segment only. A first segment without tfdt starts at 0.
        if (t && t.firstDts === null) t.firstDts = !tfdt ? 0 : b[tfdt.body] === 1 ? read64(dv, tfdt.body + 4) : dv.getUint32(tfdt.body + 4);
        let dataEnd = base;
        for (const trun of boxesIn(b, traf.body, traf.end).filter((x) => x.type === 'trun')) {
          const version = b[trun.body];
          const f = dv.getUint32(trun.body) & 0xffffff;
          const count = dv.getUint32(trun.body + 4);
          let p = trun.body + 8;
          let data = dataEnd;
          if (f & 0x1) { data = base + dv.getInt32(p); p += 4; }
          let firstFlags = null;
          if (f & 0x4) { firstFlags = dv.getUint32(p); p += 4; }
          for (let i = 0; i < count; i++) {
            const dur = f & 0x100 ? dv.getUint32((p += 4) - 4) : defDur;
            const size = f & 0x200 ? dv.getUint32((p += 4) - 4) : defSize;
            let flags = f & 0x400 ? dv.getUint32((p += 4) - 4) : defFlags;
            if (i === 0 && firstFlags !== null) flags = firstFlags;
            const cto = f & 0x800 ? (version === 0 ? dv.getUint32((p += 4) - 4) : dv.getInt32((p += 4) - 4)) : 0;
            if (data + size > b.length) throw new Error('i18n:errFormat');
            const bytes = b.subarray(data, data + size);
            data += size;
            if (!t) continue; // a track we do not keep
            out[t.kind].push(bytes);
            t.sizes.push(size);
            t.durations.push(r.scale === 1 ? dur : Math.round(dur * r.scale));
            t.ctts.push(Math.round((cto - r.shift) * r.scale));
            if (!((flags >> 16) & 1)) t.keys.push(t.sizes.length); // not "non-sync": a keyframe
            t.bytes += size;
          }
          dataEnd = data;
        }
        prevEnd = dataEnd;
      }
    }
    const join = (list) => concatBytes(list, list.reduce((n, c) => n + c.length, 0));
    return { video: join(out.video), audio: join(out.audio) };
  }

  const MOVIE_SCALE = 1000;

  function buildHead() {
    const v = tracks.video, a = tracks.audio;
    if (audioOnly && !(a && a.sizes.length)) throw new Error('i18n:errNoAudio');
    if (!(v && v.sizes.length) && !(a && a.sizes.length)) throw new Error('i18n:errNoSegments');
    // Each track's start in seconds: first shown sample, minus the stream's offset.
    const info = {};
    for (const t of [v, a]) {
      if (!t || !t.sizes.length) continue;
      const minCts = t.ctts.reduce((m, c) => Math.min(m, c), 0);
      const ctts = t.ctts.map((c) => c - minCts); // MP4 offsets must not be negative
      let dts = 0, firstPts = Infinity;
      for (let i = 0; i < Math.min(16, t.sizes.length); i++) { firstPts = Math.min(firstPts, dts + t.ctts[i]); dts += t.durations[i]; }
      const mediaDur = t.durations.reduce((x, y) => x + y, 0);
      // End of the last shown sample, in media time with the shifted offsets. With B-frames it is later than mediaDur.
      let endPts = 0;
      for (let i = t.sizes.length - 1, d = mediaDur; i >= Math.max(0, t.sizes.length - 16); i--) {
        d -= t.durations[i];
        endPts = Math.max(endPts, d + ctts[i] + t.durations[i]);
      }
      info[t.kind] = {
        ctts, mediaDur, endPts,
        mediaStart: Math.max(0, firstPts - minCts), // edit list skips to the first shown sample
        start: ((t.firstDts || 0) + firstPts - t.shift) / t.timescale - t.pto,
      };
    }
    // Line the tracks up on one timeline. A track that starts before 0 (AAC priming in the edit list)
    // is trimmed. A track that starts later gets an empty edit (silence or a still frame).
    const t0 = Math.max(0, Math.min(...Object.values(info).map((x) => x.start)));
    const traks = [];
    let movieDur = 0;
    const order = [v, a].filter((t) => t && t.sizes.length);
    const build = (offsets) => {
      traks.length = 0;
      movieDur = 0;
      order.forEach((t, i) => {
        const x = info[t.kind];
        let delay = x.start - t0;
        if (delay > 10) delay = 0; // broken timestamps: do not insert a long gap
        const mediaStart = x.mediaStart + (delay < 0 ? Math.round(-delay * t.timescale) : 0);
        const showDur = x.endPts - mediaStart;
        const edits = [];
        if (delay > 0.001) edits.push({ dur: Math.round(delay * MOVIE_SCALE), mediaTime: -1 });
        edits.push({ dur: Math.round((showDur / t.timescale) * MOVIE_SCALE), mediaTime: mediaStart });
        const trackDur = edits.reduce((n, e) => n + e.dur, 0);
        movieDur = Math.max(movieDur, trackDur);
        traks.push(trak({
          id: i + 1, kind: t.kind, movieDur: trackDur, timescale: t.timescale, mediaDur: x.mediaDur,
          width: t.width, height: t.height, edits, entries: t.entries,
          durations: t.durations, ctts: x.ctts, keys: t.kind === 'video' ? t.keys : null,
          sizes: t.sizes, offset: offsets[t.kind], chunks: chunksOf(t, offsets[t.kind]),
        }));
      });
      const mvhd = fullBox('mvhd', 0, 0, u32(0), u32(0), u32(MOVIE_SCALE), u32(movieDur), u32(0x00010000), u16(0x0100),
        new Uint8Array(10), MATRIX, new Uint8Array(24), u32(order.length + 1));
      return box('moov', mvhd, ...traks);
    };
    const ftyp = audioOnly
      ? box('ftyp', str('M4A '), u32(0), str('M4A '), str('isom'), str('iso2'), str('mp41'))
      : box('ftyp', str('isom'), u32(0x200), str('isom'), str('iso2'), str('mp41'));
    const vBytes = v ? v.bytes : 0, aBytes = a ? a.bytes : 0;
    const headSize = ftyp.length + build({ video: 0, audio: 0 }).length + 16;
    const moov = build({ video: headSize, audio: headSize + vBytes });
    const mdatHeader = Uint8Array.from([...u32(1), ...str('mdat'), ...u64(16 + vBytes + aBytes)]);
    return {
      head: concatBytes([ftyp, moov, mdatHeader], headSize),
      seconds: movieDur / MOVIE_SCALE,
      hasVideo: Boolean(v && v.sizes.length),
      hasAudio: Boolean(a && a.sizes.length),
    };
  }

  return { addInit, pushSegment, finish: buildHead };
}

// Top-level boxes of a file on disk, read header by header: [{ type, start, end }].
async function fileBoxes(file) {
  const out = [];
  let p = 0;
  while (p + 8 <= file.size) {
    const b = new Uint8Array(await file.slice(p, p + 16).arrayBuffer());
    const dv = new DataView(b.buffer);
    let size = dv.getUint32(0);
    const type = String.fromCharCode(b[4], b[5], b[6], b[7]);
    if (size === 1) size = read64(dv, 8);
    else if (size === 0) size = file.size - p;
    if (size < 8 || p + size > file.size) break;
    out.push({ type, start: p, end: p + size });
    p += size;
  }
  return out;
}

// The sound track of an MP4 file (Blob, File) as an .m4a: returns the Blob parts.
// The sample bytes are slices of `file`, so they are not copied into memory.
async function mp4SoundOnly(file) {
  const top = await fileBoxes(file);
  const moovBox = top.find((x) => x.type === 'moov');
  if (!moovBox) throw new Error('i18n:errFormat');
  const b = new Uint8Array(await file.slice(moovBox.start, moovBox.end).arrayBuffer());
  const dv = new DataView(b.buffer);
  const moov = boxesIn(b)[0];

  // Fragmented MP4 (moof + mdat pairs): the fMP4 remuxer reads them.
  if (child(b, moov, 'mvex')) {
    const remuxer = createFmp4Remuxer({ audioOnly: true });
    remuxer.addInit('main', b);
    const parts = [];
    for (let i = 0; i < top.length; i++) {
      if (top[i].type !== 'moof') continue;
      const end = top[i + 1] && top[i + 1].type === 'mdat' ? top[i + 1].end : top[i].end;
      const out = remuxer.pushSegment('main', await file.slice(top[i].start, end).arrayBuffer(), top[i].start);
      if (out.audio.length) parts.push(out.audio);
    }
    return [remuxer.finish().head, ...parts];
  }

  // Normal MP4: read the sample tables of the sound track.
  const track = boxesIn(b, moov.body, moov.end).filter((x) => x.type === 'trak').find((t) => {
    const hdlr = path(b, t, 'mdia', 'hdlr');
    return hdlr && String.fromCharCode(...b.subarray(hdlr.body + 8, hdlr.body + 12)) === 'soun';
  });
  if (!track) throw new Error('i18n:errNoAudio');
  const mdhd = path(b, track, 'mdia', 'mdhd');
  const v1 = b[mdhd.body] === 1;
  const timescale = dv.getUint32(mdhd.body + (v1 ? 20 : 12));
  const stbl = path(b, track, 'mdia', 'minf', 'stbl');
  const box_ = (type) => child(b, stbl, type);
  const stsd = box_('stsd');
  const entry = boxesIn(b, stsd.body + 8, stsd.end)[0];
  if (!entry) throw new Error('i18n:errFormat');
  if (entry.type === 'enca') throw new Error('i18n:errEncrypted');
  // Sample sizes.
  const stsz = box_('stsz') || box_('stz2');
  if (!stsz || stsz.type !== 'stsz') throw new Error('i18n:errFormat');
  const fixed = dv.getUint32(stsz.body + 4), count = dv.getUint32(stsz.body + 8);
  const sizes = Array.from({ length: count }, (_, i) => fixed || dv.getUint32(stsz.body + 12 + 4 * i));
  // Sample durations.
  const durations = [];
  const stts = box_('stts');
  for (let i = 0, n = dv.getUint32(stts.body + 4); i < n; i++) {
    const c = dv.getUint32(stts.body + 8 + 8 * i), d = dv.getUint32(stts.body + 12 + 8 * i);
    for (let k = 0; k < c; k++) durations.push(d);
  }
  // Chunk offsets, and samples per chunk: where each run of samples is in the file.
  const co = box_('stco') || box_('co64');
  const big = co.type === 'co64';
  const chunkOffsets = Array.from({ length: dv.getUint32(co.body + 4) }, (_, i) => (big ? read64(dv, co.body + 8 + 8 * i) : dv.getUint32(co.body + 8 + 4 * i)));
  const stsc = box_('stsc');
  const runs = Array.from({ length: dv.getUint32(stsc.body + 4) }, (_, i) => ({ first: dv.getUint32(stsc.body + 8 + 12 * i), per: dv.getUint32(stsc.body + 12 + 12 * i) }));
  const slices = [];
  let sample = 0, bytes = 0;
  chunkOffsets.forEach((off, c) => {
    let r = runs.length - 1;
    while (r > 0 && runs[r].first > c + 1) r--;
    let size = 0;
    for (let k = 0; k < runs[r].per && sample < count; k++) size += sizes[sample++];
    if (size) { slices.push(file.slice(off, off + size)); bytes += size; }
  });
  if (sample !== count) throw new Error('i18n:errFormat');
  while (durations.length < count) durations.push(durations[durations.length - 1] || 1024);
  durations.length = count;
  const mediaDur = durations.reduce((x, y) => x + y, 0);
  // Edit list: keep its start (AAC priming), so the sound starts where the player started it.
  let mediaTime = 0;
  const elst = path(b, track, 'edts', 'elst');
  if (elst) {
    const ver = b[elst.body], n = dv.getUint32(elst.body + 4), size = ver === 1 ? 20 : 12;
    for (let i = 0, o = elst.body + 8; i < n; i++, o += size) {
      const t = ver === 1 ? Number(dv.getBigInt64(o + 8)) : dv.getInt32(o + 4);
      if (t >= 0) { mediaTime = t; break; }
    }
  }
  const SCALE = 1000;
  const movieDur = Math.round(((mediaDur - mediaTime) / timescale) * SCALE);
  const ftyp = box('ftyp', str('M4A '), u32(0), str('M4A '), str('isom'), str('mp42'));
  const build = (offset) => box('moov',
    fullBox('mvhd', 0, 0, u32(0), u32(0), u32(SCALE), u32(movieDur), u32(0x00010000), u16(0x0100),
      new Uint8Array(10), MATRIX, new Uint8Array(24), u32(2)),
    trak({
      id: 1, kind: 'audio', movieDur, timescale, mediaDur, edits: [{ dur: movieDur, mediaTime }],
      sampleEntry: b.slice(entry.start, entry.end), durations, sizes, offset,
    }));
  const headSize = ftyp.length + build(0).length + 16;
  const head = concatBytes([ftyp, build(headSize), Uint8Array.from([...u32(1), ...str('mdat'), ...u64(16 + bytes)])], headSize);
  return [head, ...slices];
}

if (typeof module !== 'undefined') module.exports = { createFmp4Remuxer, boxesIn, readInit, mp4SoundOnly };
