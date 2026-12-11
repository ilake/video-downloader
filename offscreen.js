// offscreen.js: runs in a hidden offscreen document, so no tab opens.
// Downloads HLS segments in order and turns them into MP4 data as they arrive (remux.js).
// The data goes straight to files in the origin private file system (OPFS) on disk,
// so memory holds only a few segments at a time. At the end the service worker saves
// one disk-backed Blob: MP4 header + video file + audio file.
// Progress goes to the service worker, which stores it for the popup.

const CONCURRENCY = 6;
const RETRIES = 3;
const IDLE_MS = 20000; // a request that gets no bytes for this long is stopped and tried again

function attrs(s) {
  const out = {};
  for (const m of s.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) out[m[1]] = m[2].replace(/^"|"$/g, '');
  return out;
}

function parse(text, base) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines[0] !== '#EXTM3U') throw new Error('i18n:errNotM3u8');
  const variants = [];
  const segments = [];
  let pendingVariant = null;
  let init = null; // the EXT-X-MAP in force
  const inits = []; // every EXT-X-MAP, in order
  const segInit = []; // index in inits of each segment's init, or -1 (TS)
  let encrypted = false; // DRM (SAMPLE-AES, or a key system): cannot be saved
  let key = null; // the AES-128 key in force: { uri, iv } (iv: 16 bytes, or null to use the sequence number)
  const keys = []; // key of each segment: { uri, iv }, or null
  let seq = 0; // media sequence number of the next segment: the IV when the key gives none
  const ranges = []; // byte range of each segment, or null for the whole file
  let pendingRange = null;
  const rangeEnd = {}; // url -> end of its last range: a range without "@offset" continues from there
  const audioGroups = {}; // GROUP-ID -> { uris: renditions with their own playlist (default first), muxed: renditions inside the video }
  const durs = []; // seconds of each segment
  let ended = false;
  let vod = false;
  let segDur = 0;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pendingVariant = attrs(line.slice(18));
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = attrs(line.slice(13));
      if (a.TYPE === 'AUDIO') {
        const g = (audioGroups[a['GROUP-ID']] ||= { uris: [], muxed: 0 });
        if (!a.URI) g.muxed++;
        else if (a.DEFAULT === 'YES') g.uris.unshift(new URL(a.URI, base).href);
        else g.uris.push(new URL(a.URI, base).href);
      }
    } else if (line.startsWith('#EXT-X-ENDLIST')) {
      ended = true;
    } else if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      vod = line.slice(21) === 'VOD';
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      seq = Number(line.slice(22)) || 0;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      // AES-128 with a plain key file ("identity") is decrypted here. Anything else is DRM.
      const a = attrs(line.slice(11));
      if (!a.METHOD || a.METHOD === 'NONE') key = null;
      else if (a.METHOD === 'AES-128' && a.URI && (!a.KEYFORMAT || a.KEYFORMAT === 'identity')) key = { uri: new URL(a.URI, base).href, iv: ivBytes(a.IV) };
      else encrypted = true;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const a = attrs(line.slice(11));
      init = { url: new URL(a.URI, base).href, range: null };
      if (key) { if (!key.iv) encrypted = true; else init.key = key; } // an encrypted map needs its own IV
      const m = /^(\d+)(?:@(\d+))?$/.exec(a.BYTERANGE || '');
      if (m) { const start = Number(m[2] || 0); init.range = { start, end: start + Number(m[1]) - 1 }; } // no "@offset": from byte 0
      // The same map again (often after an ad break) reuses the earlier entry.
      const same = inits.findIndex((x) => x.url === init.url && JSON.stringify(x.range) === JSON.stringify(init.range));
      if (same < 0) inits.push(init); else init = inits[same];
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const m = /^(\d+)(?:@(\d+))?$/.exec(line.slice(17).trim());
      if (m) pendingRange = { length: Number(m[1]), offset: m[2] === undefined ? null : Number(m[2]) };
    } else if (line.startsWith('#EXTINF:')) {
      segDur = parseFloat(line.slice(8)) || 0;
    } else if (!line.startsWith('#')) {
      const url = new URL(line, base).href;
      if (pendingVariant) {
        variants.push({ url, bw: Number(pendingVariant.BANDWIDTH) || 0, res: pendingVariant.RESOLUTION || '', audio: pendingVariant.AUDIO, codecs: pendingVariant.CODECS || '' });
        pendingVariant = null;
      } else {
        segments.push(url);
        keys.push(key && { uri: key.uri, iv: key.iv || seqIv(seq) });
        seq++;
        segInit.push(init ? inits.indexOf(init) : -1);
        durs.push(segDur);
        segDur = 0;
        let range = null;
        if (pendingRange) {
          const start = pendingRange.offset ?? rangeEnd[url] ?? 0;
          range = { start, end: start + pendingRange.length - 1 };
          rangeEnd[url] = range.end + 1;
          pendingRange = null;
        }
        ranges.push(range);
      }
    }
  }
  // Audio in its own playlist only, none inside the video: download it too and merge it in.
  for (const v of variants) {
    const g = audioGroups[v.audio];
    v.audioUrl = g && g.uris.length && !g.muxed ? g.uris[0] : null;
  }
  // No end tag: a live stream. The playlist lists only the last few segments.
  const live = !ended && !vod;
  // fMP4 when the segments have a map. A playlist that mixes TS and fMP4 segments is not supported.
  if (segInit.some((x) => x < 0) && segInit.some((x) => x >= 0)) throw new Error('i18n:errFormat');
  return { variants, segments, ranges, keys, durs, init: segInit[0] >= 0 ? inits[segInit[0]] : null, inits, segInit, encrypted, live };
}

// "0x00112233..." (EXT-X-KEY IV) to 16 bytes, or null.
function ivBytes(hex) {
  const h = (hex || '').replace(/^0x/i, '');
  if (!/^[0-9a-f]{1,32}$/i.test(h)) return null;
  return Uint8Array.from(h.padStart(32, '0').match(/../g), (x) => parseInt(x, 16));
}
// No IV in the key: the segment's media sequence number, as a 16-byte big-endian number.
function seqIv(n) {
  const iv = new Uint8Array(16);
  new DataView(iv.buffer).setUint32(12, n >>> 0);
  new DataView(iv.buffer).setUint32(8, Math.floor(n / 4294967296));
  return iv;
}

// AES-128 keys, by URI. A key file is 16 bytes. A failed read is removed, so a retry reads it again.
const cryptoKeys = new Map();
function cryptoKey(uri, signal) {
  if (!cryptoKeys.has(uri)) {
    const p = get(uri, 'buffer', signal).then((buf) => {
      if (buf.byteLength !== 16) throw new Error('i18n:errKey');
      return crypto.subtle.importKey('raw', buf, 'AES-CBC', false, ['decrypt']);
    });
    p.catch(() => cryptoKeys.delete(uri));
    cryptoKeys.set(uri, p);
  }
  return cryptoKeys.get(uri);
}
// Decrypt one segment (AES-128 CBC, PKCS#7 padding). A wrong key fails here.
async function decrypt(buf, key, signal) {
  const k = await cryptoKey(key.uri, signal);
  try {
    return await crypto.subtle.decrypt({ name: 'AES-CBC', iv: key.iv }, k, buf);
  } catch {
    throw new Error('i18n:errKey');
  }
}

// One request. Stops with "timeout" when no bytes arrive for IDLE_MS: a hung connection
// would otherwise keep the job at "downloading" forever.
async function fetchOnce(url, as, signal, range) {
  const ctl = new AbortController();
  const stop = () => ctl.abort(signal.reason);
  signal?.addEventListener('abort', stop);
  let timer;
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => ctl.abort(new Error('timeout')), IDLE_MS); };
  try {
    arm();
    const headers = range ? { Range: `bytes=${range.start}-${range.end}` } : {};
    const r = await fetch(url, { credentials: 'include', signal: ctl.signal, headers });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    // The server sent the whole file: reading it for every segment would be far too much. A retry does not help.
    if (range && r.status !== 206) throw new Error('i18n:errNoRange');
    const chunks = [];
    let size = 0;
    const reader = r.body.getReader();
    for (;;) {
      arm();
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
    const bytes = concatBytes(chunks, size);
    return as === 'text' ? new TextDecoder().decode(bytes) : bytes.buffer;
  } catch (e) {
    throw ctl.signal.aborted && !signal?.aborted ? ctl.signal.reason : e;
  } finally {
    clearTimeout(timer);
    ctl.abort(); // closes a response body that was not read (error responses)
    signal?.removeEventListener('abort', stop);
  }
}

// range: { start, end } for a part of the file (DASH SegmentBase and SegmentList).
async function get(url, as, signal, range) {
  let lastErr;
  for (let i = 0; i < RETRIES; i++) {
    signal?.throwIfAborted();
    try {
      return await fetchOnce(url, as, signal, range);
    } catch (e) {
      if (signal?.aborted) throw signal.reason;
      if (e.message.startsWith('i18n:')) throw e; // a retry gives the same result
      lastErr = e;
      await new Promise((res) => setTimeout(res, 500 * (i + 1)));
    }
  }
  throw new Error(`${lastErr.message}: ${url}`);
}

const send = (msg) => chrome.runtime.sendMessage(msg).catch(() => {});

// Progress for the popup. Segment updates are throttled; state changes are not.
const lastReport = {};
function progress(job, data) {
  const now = Date.now();
  if (data.state === 'downloading' && data.done < data.total && now - (lastReport[job] || 0) < 400) return;
  lastReport[job] = now;
  send({ type: 'progress', job, data });
}

// Seconds as h:mm:ss or m:ss, for warning texts.
function clock(sec) {
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

// Blob type of a sound-only file. With "audio/mp4" Chrome renames the file to .mp4; this type keeps .m4a.
const M4A_TYPE = 'audio/x-m4a';

const hostsOf = (urls) => [...new Set(urls.map((u) => new URL(u).hostname))];

const AHEAD = 12; // max segments held in memory, waiting for their turn

// Fetch segments in parallel but hand them to `handle` strictly in order.
// Each item is a URL, or { url, range, key } for a part of a file or an AES-128 segment.
async function fetchInOrder(urls, handle, signal) {
  const ready = new Map();
  let next = 0, cursor = 0, failed = null;
  let waiters = [];
  const wake = () => { const w = waiters; waiters = []; w.forEach((f) => f()); };
  const wait = () => new Promise((r) => waiters.push(r));
  async function worker() {
    while (!failed && next < urls.length) {
      if (next - cursor >= AHEAD) { await wait(); continue; }
      const i = next++;
      const it = urls[i];
      try {
        const buf = await (typeof it === 'string' ? get(it, 'buffer', signal) : get(it.url, 'buffer', signal, it.range || undefined));
        ready.set(i, it.key ? await decrypt(buf, it.key, signal) : buf);
      } catch (e) { failed ||= e; }
      wake();
    }
  }
  async function consumer() {
    try {
      while (cursor < urls.length) {
        signal?.throwIfAborted();
        if (failed) throw failed;
        if (!ready.has(cursor)) { await wait(); continue; }
        const buf = ready.get(cursor);
        ready.delete(cursor);
        await handle(buf, cursor);
        cursor++;
        wake();
      }
    } catch (e) {
      failed ||= e;
      wake();
      throw e;
    }
  }
  const workers = Array.from({ length: Math.min(CONCURRENCY, urls.length) }, worker);
  await consumer();
  await Promise.all(workers);
}

// Remove files left by a crash. This document starts with no jobs.
const opfsReady = (async () => {
  const root = await navigator.storage.getDirectory();
  for await (const name of root.keys()) await root.removeEntry(name).catch(() => {});
  return root;
})();

const jobFiles = new Map(); // blob url -> OPFS file names, removed after the save

async function openFile(root, name) {
  const handle = await root.getFileHandle(name, { create: true });
  return { name, handle, writer: await handle.createWritable() };
}

async function removeFiles(names) {
  const root = await opfsReady;
  for (const n of names) await root.removeEntry(n).catch(() => {});
}

// A plain media file found by sites.js: picture and sound are already in one file.
// Read in parts, several at a time, so that a slow server or a broken connection costs one part only.
// A server without range support sends the whole file in one response.
const PART = 4 * 1024 * 1024;
// audio: keep the sound track only (.m4a), read from the file on disk at the end.
async function runFile({ job, src, referer, title, audio }, signal) {
  await send({ type: 'referer', job, referer, hosts: hostsOf([src]) });
  const head = await fetch(src, { credentials: 'include', headers: { Range: 'bytes=0-0' }, signal });
  head.body?.cancel().catch(() => {});
  if (!head.ok) throw new Error(`HTTP ${head.status}`);
  const total = head.status === 206 ? Number((head.headers.get('content-range') || '').split('/')[1]) || 0 : 0;
  const parts = total
    ? Array.from({ length: Math.ceil(total / PART) }, (_, i) => ({ url: src, range: { start: i * PART, end: Math.min(total, (i + 1) * PART) - 1 } }))
    : [src];
  const root = await opfsReady;
  const file = await openFile(root, crypto.randomUUID() + '.file');
  try {
    let done = 0;
    await fetchInOrder(parts, async (buf) => {
      await file.writer.write(new Uint8Array(buf));
      progress(job, { state: 'downloading', done: ++done, total: parts.length });
    }, signal);
    signal.throwIfAborted();
    await file.writer.close();
    const whole = await file.handle.getFile();
    if (audio) progress(job, { state: 'merging' });
    const blob = audio ? new Blob(await mp4SoundOnly(whole), { type: M4A_TYPE }) : new Blob([whole], { type: 'video/mp4' });
    const url = URL.createObjectURL(blob);
    jobFiles.set(url, [file.name]);
    await send({ type: 'save', job, url, filename: `${title}.${audio ? 'm4a' : 'mp4'}`, note: [] });
  } catch (e) {
    await file.writer.close().catch(() => {});
    await removeFiles([file.name]);
    throw e;
  }
}

// text: the manifest itself, when it has no file of its own (Bilibili).
// mode 'file': a plain media file (runFile).
// audio: save the sound track only, as .m4a.
async function runJob({ job, src, referer, title, text: given, mode, audio = false }, signal) {
  progress(job, { state: 'downloading', done: 0, total: 0 });
  if (mode === 'file') return runFile({ job, src, referer, title, audio }, signal);
  // Many CDNs refuse requests without the page's Referer. The service worker sets it.
  await send({ type: 'referer', job, referer, hosts: hostsOf([src]) });
  let mediaUrl = src;
  let audioUrl = null;
  // src may end in "#vdl-var=<url>": the HLS variant chosen in the popup. src itself is the master playlist.
  const wantedVariant = decodeURIComponent(src.split('#vdl-var=')[1] || '');
  const text = given || await get(src, 'text', signal);
  if (/<MPD[\s>]/.test(text.slice(0, 4096))) return runDash({ job, src, referer, title, text, audio }, signal);
  let pl = parse(text, src);
  if (pl.variants.length) {
    // Chosen in the popup, else the best H.264 quality (plays everywhere), else the best quality.
    const best = pl.variants.find((v) => wantedVariant && v.url === wantedVariant) ||
      pl.variants.sort(variantOrder)[0];
    mediaUrl = best.url;
    audioUrl = best.audioUrl;
    await send({ type: 'referer', job, referer, hosts: hostsOf([src, mediaUrl, ...(audioUrl ? [audioUrl] : [])]) });
    pl = parse(await get(mediaUrl, 'text', signal), mediaUrl);
  }
  const check = (p) => {
    if (p.encrypted) throw new Error('i18n:errEncrypted');
    if (!p.segments.length) throw new Error('i18n:errNoSegments');
    if (p.live) throw new Error('i18n:errLive');
  };
  check(pl);
  // Separate audio playlist: its segments go through the same remuxer, into the audio track.
  let apl = null;
  if (audioUrl) {
    apl = parse(await get(audioUrl, 'text', signal), audioUrl);
    check(apl);
    if (!audio && Boolean(pl.init) !== Boolean(apl.init)) throw new Error('i18n:errSeparateAudio'); // one TS, one fMP4
  }
  // Sound only, from its own playlist: the video segments are not needed at all.
  const soundList = Boolean(audio && apl);
  if (soundList) { pl = apl; apl = null; }
  // What fetchInOrder downloads: a URL, or { url, range, key } for part of a file (EXT-X-BYTERANGE)
  // or an AES-128 segment.
  const items = (p) => p.segments.map((url, i) => (p.ranges[i] || p.keys[i] ? { url, range: p.ranges[i], key: p.keys[i] } : url));
  const keyUrls = (p) => (p ? p.keys.filter(Boolean).map((k) => k.uri) : []);
  const ext = audio ? 'm4a' : 'mp4';
  const mime = audio ? M4A_TYPE : 'video/mp4';
  const expected = pl.durs.reduce((x, y) => x + y, 0); // length the saved file must have
  // Warnings for a file that saved but may be wrong. The popup shows them in amber.
  const notes = [];
  await send({ type: 'referer', job, referer, hosts: hostsOf([src, mediaUrl, ...pl.segments, ...pl.inits.map((x) => x.url), ...keyUrls(pl),
    ...(apl ? [audioUrl, ...apl.segments, ...apl.inits.map((x) => x.url), ...keyUrls(apl)] : [])]) });

  const root = await opfsReady;
  const id = crypto.randomUUID();
  const files = {
    video: await openFile(root, id + '.video'),
    audio: await openFile(root, id + '.audio'),
    raw: await openFile(root, id + '.raw'), // TS when the codecs cannot go to MP4
  };
  const names = Object.values(files).map((f) => f.name);
  const closeAll = () => Promise.all(Object.values(files).map((f) => f.writer.close().catch(() => {})));
  const writeAll = async (file, chunks) => {
    if (!chunks.length) return;
    const size = chunks.reduce((n, c) => n + c.length, 0);
    await file.writer.write(concatBytes(chunks, size)); // one write per segment
  };

  try {
    const total = pl.segments.length + (apl ? apl.segments.length : 0);
    if (pl.init) {
      // fMP4 segments (EXT-X-MAP): sample data goes to the video and audio files, fmp4.js builds the MP4 header.
      const remuxer = createFmp4Remuxer({ audioOnly: audio });
      let done = 0;
      for (const [source, p] of [['main', pl], ['audio', apl]]) {
        if (!p) continue;
        // Each segment is read with its own map (EXT-X-MAP can change, for example around an ad break).
        const initBufs = [];
        for (const x of p.inits) {
          const buf = await get(x.url, 'buffer', signal, x.range || undefined);
          initBufs.push(x.key ? await decrypt(buf, x.key, signal) : buf);
        }
        let current = -1;
        await fetchInOrder(items(p), async (buf, i) => {
          if (p.segInit[i] !== current) {
            current = p.segInit[i];
            remuxer.addInit(source, initBufs[current]);
          }
          const out = remuxer.pushSegment(source, buf, p.ranges[i] ? p.ranges[i].start : 0);
          if (out.video.length) await files.video.writer.write(out.video);
          if (out.audio.length) await files.audio.writer.write(out.audio);
          progress(job, { state: 'downloading', done: ++done, total });
        }, signal);
        signal.throwIfAborted();
      }
      progress(job, { state: 'merging' });
      const end = remuxer.finish();
      if (expected && Math.abs(end.seconds - expected) > Math.max(3, 0.02 * expected)) {
        notes.push(`i18n:warnLength|${clock(end.seconds)}|${clock(expected)}`);
      }
      await closeAll();
      const url = URL.createObjectURL(new Blob([end.head, await files.video.handle.getFile(), await files.audio.handle.getFile()], { type: mime }));
      jobFiles.set(url, names);
      await send({ type: 'save', job, url, filename: `${title}.${ext}`, note: notes });
      return;
    }

    // TS segments: mode 'mp4' (remuxed into the video + audio files) or 'raw' (bytes copied as they are)
    let mode = null;
    const remuxer = createTsRemuxer({ separateAudio: Boolean(apl) || soundList, audioOnly: audio });
    await fetchInOrder(items(pl), async (buf, i) => {
      if (mode !== 'raw') {
        // A sound playlist: TS, or packed audio (ADTS after an ID3 tag).
        const out = soundList ? remuxer.pushAudio(buf) : remuxer.push(buf);
        if (out) {
          mode = 'mp4';
          if (!audio) await writeAll(files.video, out.video);
          await writeAll(files.audio, out.audio);
        } else {
          if (audio) throw new Error('i18n:errNoAudio'); // the sound is not AAC
          if (apl) throw new Error('i18n:errSeparateAudio'); // cannot keep two TS streams as one file
          mode = 'raw'; // not H.264 + AAC: keep the TS stream as it is
          await files.raw.writer.write(buf);
        }
      } else {
        await files.raw.writer.write(buf);
      }
      progress(job, { state: 'downloading', done: i + 1, total });
    }, signal);
    signal.throwIfAborted();
    if (apl) {
      const before = pl.segments.length;
      await fetchInOrder(items(apl), async (buf, i) => {
        const out = remuxer.pushAudio(buf);
        if (!out) throw new Error('i18n:errSeparateAudio'); // audio is not AAC
        await writeAll(files.audio, out.audio);
        progress(job, { state: 'downloading', done: before + i + 1, total });
      }, signal);
      signal.throwIfAborted();
    }

    let parts, outExt = ext, type = mime;
    if (mode === 'mp4') {
      progress(job, { state: 'merging' });
      const end = remuxer.finish();
      // Missing segments or a broken merge make the file shorter or longer than the playlist says.
      if (expected && Math.abs(end.seconds - expected) > Math.max(3, 0.02 * expected)) {
        notes.push(`i18n:warnLength|${clock(end.seconds)}|${clock(expected)}`);
      }
      if (!audio) await writeAll(files.video, end.video);
      await writeAll(files.audio, end.audio);
      await closeAll();
      parts = [end.head, await files.video.handle.getFile(), await files.audio.handle.getFile()];
    } else {
      await closeAll();
      parts = [await files.raw.handle.getFile()];
      outExt = 'ts';
      type = 'video/mp2t';
      notes.push('i18n:noteTs');
    }
    // Files from OPFS are read from disk when Chrome saves the Blob.
    const url = URL.createObjectURL(new Blob(parts, { type }));
    jobFiles.set(url, names);
    await send({ type: 'save', job, url, filename: `${title}.${outExt}`, note: notes });
  } catch (e) {
    await closeAll();
    await removeFiles(names);
    throw e;
  }
}

// DASH: pick one video and one audio stream, download both, merge their fMP4 data into one MP4.
// A manifest with several periods (a show split by ad breaks) is saved whole: the periods are joined in order.
// src may end in "#vdl-rep=<id>": the video quality chosen in the popup.
async function runDash({ job, src, referer, title, text, audio = false }, signal) {
  const mpd = parseMpd(text, src);
  if (mpd.live) throw new Error('i18n:errLive');
  if (mpd.encrypted) throw new Error('i18n:errEncrypted');
  const wanted = decodeURIComponent((src.split('#vdl-rep=')[1] || ''));
  const chosen = mpd.video.find((r) => wanted && r.id === wanted) || mpd.video[0];
  // Video in each period: the same stream id, else the nearest height.
  const pickVideo = (list) => list.find((r) => chosen && r.id === chosen.id) ||
    list.reduce((a, r) => (!a || Math.abs(r.height - chosen.height) < Math.abs(a.height - chosen.height) ? r : a), null);
  // Audio: one set only (one language). The set marked "main", else the browser's language, else the first set.
  // Best bit rate in it.
  const ui = navigator.language.split('-')[0].toLowerCase();
  const pickAudio = (list) => {
    const set = (list.find((r) => r.main) ||
      list.find((r) => r.lang.split('-')[0].toLowerCase() === ui) ||
      list.reduce((a, r) => (!a || r.set < a.set ? r : a), null))?.set;
    return list.find((r) => r.set === set) || null;
  };
  // Kinds the file gets: those of the longest period. A period without one of them is left out,
  // so that the picture and the sound stay in step.
  // Sound only: the audio streams alone.
  const kinds = audio ? ['audio'] : [...(chosen ? ['video'] : []), ...(mpd.audio.length ? ['audio'] : [])];
  if (audio && !mpd.audio.length) throw new Error('i18n:errNoAudio');
  if (!kinds.length) throw new Error('i18n:errNoSegments');
  const parts = mpd.periods
    .map((p) => ({ video: chosen && p.video.length ? pickVideo(p.video) : null, audio: p.audio.length ? pickAudio(p.audio) : null }))
    .filter((part) => kinds.every((k) => part[k]));
  const streams = parts.flatMap((part) => kinds.map((k) => [k, part[k]]));
  if (streams.some(([, s]) => !s.init)) throw new Error('i18n:errFormat');

  const allUrls = () => streams.flatMap(([, s]) => [s.init.url, s.index?.url, ...(s.segments || []).map((x) => x.url)]).filter(Boolean);
  await send({ type: 'referer', job, referer, hosts: hostsOf([src, ...allUrls()]) });
  // SegmentBase: read the index (sidx) to learn the segment byte ranges.
  for (const [, s] of streams) {
    if (!s.segments) s.segments = sidxSegments(await get(s.index.url, 'buffer', signal, s.index.range), s.index.url, s.index.range);
    if (!s.segments.length) throw new Error('i18n:errNoSegments');
  }
  await send({ type: 'referer', job, referer, hosts: hostsOf([src, ...allUrls()]) });
  const expected = streams.filter(([k]) => k === kinds[0]).reduce((n, [, s]) => n + s.segments.reduce((m, x) => m + x.seconds, 0), 0);

  const root = await opfsReady;
  const id = crypto.randomUUID();
  const files = { video: await openFile(root, id + '.video'), audio: await openFile(root, id + '.audio') };
  const names = Object.values(files).map((f) => f.name);
  const closeAll = () => Promise.all(Object.values(files).map((f) => f.writer.close().catch(() => {})));
  try {
    const remuxer = createFmp4Remuxer({ audioOnly: audio });
    const total = streams.reduce((n, [, s]) => n + s.segments.length, 0);
    let done = 0;
    // All video periods first, then all audio periods: each kind goes to its own file in order.
    for (const kind of kinds) {
      for (const [k, s] of streams) {
        if (k !== kind) continue;
        remuxer.addInit(kind, await get(s.init.url, 'buffer', signal, s.init.range || undefined), s.pto / s.timescale);
        await fetchInOrder(s.segments, async (buf, i) => {
          const out = remuxer.pushSegment(kind, buf, s.segments[i].range ? s.segments[i].range.start : 0);
          if (out.video.length) await files.video.writer.write(out.video);
          if (out.audio.length) await files.audio.writer.write(out.audio);
          progress(job, { state: 'downloading', done: ++done, total });
        }, signal);
        signal.throwIfAborted();
      }
    }
    progress(job, { state: 'merging' });
    const end = remuxer.finish();
    const notes = [];
    if (expected && Math.abs(end.seconds - expected) > Math.max(3, 0.02 * expected)) {
      notes.push(`i18n:warnLength|${clock(end.seconds)}|${clock(expected)}`);
    }
    await closeAll();
    const url = URL.createObjectURL(new Blob([end.head, await files.video.handle.getFile(), await files.audio.handle.getFile()], { type: audio ? M4A_TYPE : 'video/mp4' }));
    jobFiles.set(url, names);
    await send({ type: 'save', job, url, filename: `${title}.${audio ? 'm4a' : 'mp4'}`, note: notes });
  } catch (e) {
    await closeAll();
    await removeFiles(names);
    throw e;
  }
}

const running = new Map(); // job -> AbortController

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.target !== 'offscreen') return;
  if (msg.type === 'start') {
    const controller = new AbortController();
    running.set(msg.job, controller);
    runJob(msg, controller.signal)
      .catch((e) => { if (!controller.signal.aborted) progress(msg.job, { state: 'error', error: e.message }); })
      .finally(() => { if (running.get(msg.job) === controller) running.delete(msg.job); });
    reply(true); // tells the service worker the job started
  } else if (msg.type === 'cancel') {
    // Stop downloads; runJob's cleanup deletes the temp files.
    running.get(msg.job)?.abort(new Error('cancelled'));
  } else if (msg.type === 'revoke') {
    // Reply after the temp files are gone, so the worker can close this document safely.
    URL.revokeObjectURL(msg.url);
    removeFiles(jobFiles.get(msg.url) || []).finally(() => reply(true));
    jobFiles.delete(msg.url);
    return true;
  }
});
