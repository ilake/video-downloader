// offscreen.js: runs in a hidden offscreen document, so no tab opens.
// Downloads HLS segments in order and turns them into MP4 data as they arrive (remux.js).
// The data goes straight to files in the origin private file system (OPFS) on disk,
// so memory holds only a few segments at a time. At the end the service worker saves
// one disk-backed Blob: MP4 header + video file + audio file.
// Progress goes to the service worker, which stores it for the popup.

const CONCURRENCY = 6;
const RETRIES = 3;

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
  let init = null;
  let encrypted = false;
  let byteRange = false;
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
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const a = attrs(line.slice(11));
      if (a.METHOD && a.METHOD !== 'NONE') encrypted = true;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      init = new URL(attrs(line.slice(11)).URI, base).href;
    } else if (line.startsWith('#EXT-X-BYTERANGE')) {
      byteRange = true;
    } else if (line.startsWith('#EXTINF:')) {
      segDur = parseFloat(line.slice(8)) || 0;
    } else if (!line.startsWith('#')) {
      const url = new URL(line, base).href;
      if (pendingVariant) {
        variants.push({ url, bw: Number(pendingVariant.BANDWIDTH) || 0, res: pendingVariant.RESOLUTION || '', audio: pendingVariant.AUDIO });
        pendingVariant = null;
      } else {
        segments.push(url);
        durs.push(segDur);
        segDur = 0;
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
  return { variants, segments, durs, init, encrypted, byteRange, live };
}

// range: { start, end } for a part of the file (DASH SegmentBase and SegmentList).
async function get(url, as, signal, range) {
  let lastErr;
  for (let i = 0; i < RETRIES; i++) {
    signal?.throwIfAborted();
    try {
      const headers = range ? { Range: `bytes=${range.start}-${range.end}` } : {};
      const r = await fetch(url, { credentials: 'include', signal, headers });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      if (range && r.status !== 206) throw new Error(`HTTP ${r.status} (no range support)`);
      return as === 'text' ? await r.text() : await r.arrayBuffer();
    } catch (e) {
      if (signal?.aborted) throw signal.reason;
      lastErr = e;
      await new Promise((res) => setTimeout(res, 500 * (i + 1)));
    }
  }
  throw new Error(`${lastErr.message}: ${url}`);
}

// Some sites inject ads into the playlist, between #EXT-X-DISCONTINUITY tags.
// Ad segments come from another folder than the show. Keep only the main folder.
function dropAds(segments) {
  const dir = (u) => u.slice(0, u.lastIndexOf('/'));
  const counts = {};
  for (const u of segments) counts[dir(u)] = (counts[dir(u)] || 0) + 1;
  const [main, n] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  if (n === segments.length || n / segments.length < 0.8) return { keep: segments.map(() => true), dropped: 0 };
  const keep = segments.map((u) => dir(u) === main);
  return { keep, dropped: segments.length - keep.filter(Boolean).length };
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

const hostsOf = (urls) => [...new Set(urls.map((u) => new URL(u).hostname))];

const AHEAD = 12; // max segments held in memory, waiting for their turn

// Fetch segments in parallel but hand them to `handle` strictly in order.
// Each item is a URL, or { url, range } for a part of a file.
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
      try { ready.set(i, await (typeof it === 'string' ? get(it, 'buffer', signal) : get(it.url, 'buffer', signal, it.range))); } catch (e) { failed ||= e; }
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

async function runJob({ job, src, referer, title }, signal) {
  progress(job, { state: 'downloading', done: 0, total: 0 });
  // Many CDNs refuse requests without the page's Referer. The service worker sets it.
  await send({ type: 'referer', job, referer, hosts: hostsOf([src]) });
  let mediaUrl = src;
  let audioUrl = null;
  const text = await get(src, 'text', signal);
  if (/<MPD[\s>]/.test(text.slice(0, 4096))) return runDash({ job, src, referer, title, text }, signal);
  let pl = parse(text, src);
  if (pl.variants.length) {
    const best = pl.variants.sort((a, b) => b.bw - a.bw)[0]; // best quality
    mediaUrl = best.url;
    audioUrl = best.audioUrl;
    await send({ type: 'referer', job, referer, hosts: hostsOf([src, mediaUrl, ...(audioUrl ? [audioUrl] : [])]) });
    pl = parse(await get(mediaUrl, 'text', signal), mediaUrl);
  }
  const check = (p) => {
    if (p.encrypted) throw new Error('i18n:errEncrypted');
    if (p.byteRange) throw new Error('i18n:errByteRange');
    if (!p.segments.length) throw new Error('i18n:errNoSegments');
    if (p.live) throw new Error('i18n:errLive');
  };
  check(pl);
  // Separate audio playlist: its segments go through the same remuxer, into the audio track.
  let apl = null;
  if (audioUrl) {
    apl = parse(await get(audioUrl, 'text', signal), audioUrl);
    check(apl);
    if (pl.init || apl.init) throw new Error('i18n:errSeparateAudio'); // fMP4: not supported yet
    const aAds = dropAds(apl.segments);
    apl.segments = apl.segments.filter((_, i) => aAds.keep[i]);
  }
  const ads = dropAds(pl.segments);
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  const allSeconds = sum(pl.durs);
  const adSeconds = sum(pl.durs.filter((_, i) => !ads.keep[i]));
  pl.segments = pl.segments.filter((_, i) => ads.keep[i]);
  const expected = allSeconds - adSeconds; // length the saved file must have
  const adsSkipped = ads.dropped;
  // Warnings for a file that saved but may be wrong. The popup shows them in amber.
  const notes = [];
  // Real ads are short. A large cut means the "ad" check may have removed part of the show.
  if (adSeconds > 0.1 * allSeconds) notes.push(`i18n:warnAds|${clock(adSeconds)}`);
  await send({ type: 'referer', job, referer, hosts: hostsOf([src, mediaUrl, ...pl.segments, ...(pl.init ? [pl.init] : []), ...(apl ? [audioUrl, ...apl.segments] : [])]) });

  const root = await opfsReady;
  const id = crypto.randomUUID();
  const files = {
    video: await openFile(root, id + '.video'),
    audio: await openFile(root, id + '.audio'),
    raw: await openFile(root, id + '.raw'), // fMP4 stream, or TS when the codecs cannot go to MP4
  };
  const names = Object.values(files).map((f) => f.name);
  const closeAll = () => Promise.all(Object.values(files).map((f) => f.writer.close().catch(() => {})));
  const writeAll = async (file, chunks) => {
    if (!chunks.length) return;
    const size = chunks.reduce((n, c) => n + c.length, 0);
    await file.writer.write(concatBytes(chunks, size)); // one write per segment
  };

  try {
    // mode: 'mp4' (TS remuxed into the video + audio files) or 'raw' (bytes copied as they are)
    let mode = pl.init ? 'raw' : null;
    const remuxer = pl.init ? null : createTsRemuxer({ separateAudio: Boolean(apl) });
    if (pl.init) await files.raw.writer.write(await get(pl.init, 'buffer', signal));
    const total = pl.segments.length + (apl ? apl.segments.length : 0);

    await fetchInOrder(pl.segments, async (buf, i) => {
      if (mode !== 'raw') {
        const out = remuxer.push(buf);
        if (out) {
          mode = 'mp4';
          await writeAll(files.video, out.video);
          await writeAll(files.audio, out.audio);
        } else {
          if (apl) throw new Error('i18n:errSeparateAudio'); // cannot keep two TS streams as one file
          mode = 'raw'; // not H.264 + AAC: keep the TS stream as it is
          await files.raw.writer.write(buf);
        }
      } else {
        await files.raw.writer.write(buf);
      }
      progress(job, { state: 'downloading', done: i + 1, total, ads: adsSkipped });
    }, signal);
    signal.throwIfAborted();
    if (apl) {
      const before = pl.segments.length;
      await fetchInOrder(apl.segments, async (buf, i) => {
        const out = remuxer.pushAudio(buf);
        if (!out) throw new Error('i18n:errSeparateAudio'); // audio is not AAC
        await writeAll(files.audio, out.audio);
        progress(job, { state: 'downloading', done: before + i + 1, total, ads: adsSkipped });
      }, signal);
      signal.throwIfAborted();
    }

    let parts, ext = 'mp4', type = 'video/mp4';
    if (mode === 'mp4') {
      progress(job, { state: 'merging' });
      const end = remuxer.finish();
      // Missing segments or a broken merge make the file shorter or longer than the playlist says.
      if (expected && Math.abs(end.seconds - expected) > Math.max(3, 0.02 * expected)) {
        notes.push(`i18n:warnLength|${clock(end.seconds)}|${clock(expected)}`);
      }
      await writeAll(files.video, end.video);
      await writeAll(files.audio, end.audio);
      await closeAll();
      parts = [end.head, await files.video.handle.getFile(), await files.audio.handle.getFile()];
    } else {
      await closeAll();
      parts = [await files.raw.handle.getFile()];
      if (!pl.init) { ext = 'ts'; type = 'video/mp2t'; notes.push('i18n:noteTs'); }
    }
    // Files from OPFS are read from disk when Chrome saves the Blob.
    const url = URL.createObjectURL(new Blob(parts, { type }));
    jobFiles.set(url, names);
    await send({ type: 'save', job, url, filename: `${title}.${ext}`, note: notes });
  } catch (e) {
    await closeAll();
    await removeFiles(names);
    throw e;
  }
}

// DASH: pick one video and one audio stream, download both, merge their fMP4 data into one MP4.
// src may end in "#vdl-rep=<id>": the video quality chosen in the popup.
async function runDash({ job, src, referer, title, text }, signal) {
  const mpd = parseMpd(text, src);
  if (mpd.live) throw new Error('i18n:errLive');
  if (mpd.encrypted) throw new Error('i18n:errEncrypted');
  const wanted = decodeURIComponent((src.split('#vdl-rep=')[1] || ''));
  const video = mpd.video.find((r) => wanted && r.id === wanted) || mpd.video[0];
  // Audio: one set only (one language). The set marked "main", else the browser's language, else the first set.
  // Best bit rate in it.
  const ui = navigator.language.split('-')[0].toLowerCase();
  const audioSet = (mpd.audio.find((r) => r.main) ||
    mpd.audio.find((r) => r.lang.split('-')[0].toLowerCase() === ui) ||
    mpd.audio.reduce((a, r) => (!a || r.set < a.set ? r : a), null))?.set;
  const audio = mpd.audio.find((r) => r.set === audioSet);
  const streams = [['video', video], ['audio', audio]].filter(([, s]) => s);
  if (!streams.length) throw new Error('i18n:errNoSegments');

  const allUrls = () => streams.flatMap(([, s]) => [s.init?.url, s.index?.url, ...(s.segments || []).map((x) => x.url)]).filter(Boolean);
  await send({ type: 'referer', job, referer, hosts: hostsOf([src, ...allUrls()]) });
  // SegmentBase: read the index (sidx) to learn the segment byte ranges.
  for (const [, s] of streams) {
    if (!s.segments) s.segments = sidxSegments(await get(s.index.url, 'buffer', signal, s.index.range), s.index.url, s.index.range);
    if (!s.segments.length) throw new Error('i18n:errNoSegments');
  }
  await send({ type: 'referer', job, referer, hosts: hostsOf([src, ...allUrls()]) });
  const expected = video ? video.segments.reduce((n, x) => n + x.seconds, 0) : mpd.seconds;

  const root = await opfsReady;
  const id = crypto.randomUUID();
  const files = { video: await openFile(root, id + '.video'), audio: await openFile(root, id + '.audio') };
  const names = Object.values(files).map((f) => f.name);
  const closeAll = () => Promise.all(Object.values(files).map((f) => f.writer.close().catch(() => {})));
  try {
    const remuxer = createFmp4Remuxer();
    const total = streams.reduce((n, [, s]) => n + s.segments.length, 0);
    let done = 0;
    for (const [kind, s] of streams) {
      if (!s.init) throw new Error('i18n:errDashFormat');
      remuxer.addTrack(kind, await get(s.init.url, 'buffer', signal, s.init.range), s.pto);
      await fetchInOrder(s.segments, async (buf, i) => {
        const bytes = remuxer.pushSegment(kind, buf, s.segments[i].range ? s.segments[i].range.start : 0);
        if (bytes.length) await files[kind].writer.write(bytes);
        progress(job, { state: 'downloading', done: ++done, total });
      }, signal);
      signal.throwIfAborted();
    }
    progress(job, { state: 'merging' });
    const end = remuxer.finish();
    const notes = [];
    if (expected && Math.abs(end.seconds - expected) > Math.max(3, 0.02 * expected)) {
      notes.push(`i18n:warnLength|${clock(end.seconds)}|${clock(expected)}`);
    }
    await closeAll();
    const url = URL.createObjectURL(new Blob([end.head, await files.video.handle.getFile(), await files.audio.handle.getFile()], { type: 'video/mp4' }));
    jobFiles.set(url, names);
    await send({ type: 'save', job, url, filename: `${title}.mp4`, note: notes });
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
