const listEl = document.getElementById('list');

// ---- i18n: texts come from _locales/<lang>/messages.json ----
const t = (key, ...args) => chrome.i18n.getMessage(key, args.map(String)) || key;
// Errors and notes from the worker may be "i18n:<key>" or "i18n:<key>|<arg>|<arg>";
// anything else (HTTP errors) shows as is.
const tr = (s) => {
  if (!s || !s.startsWith('i18n:')) return s || '';
  const [key, ...args] = s.slice(5).split('|');
  return t(key, ...args);
};
const notesOf = (job) => [].concat(job.note || []).filter(Boolean); // old records hold one string
document.documentElement.lang = chrome.i18n.getUILanguage();
for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);

const fromTemplate = (id) => document.getElementById(id).content.firstElementChild.cloneNode(true);

function showEmpty(titleKey, hintKey) {
  const el = fromTemplate('tpl-empty');
  el.querySelector('.t').textContent = t(titleKey);
  el.querySelector('.h').textContent = hintKey ? t(hintKey) : '';
  el.querySelector('.h').hidden = !hintKey;
  listEl.replaceChildren(el);
}

function fmtSize(n) {
  if (!n) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(i ? 1 : 0) + ' ' + u[i];
}

function fmtDuration(sec) {
  if (!sec || !isFinite(sec)) return '';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${p(h)}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}

function safeName(s) {
  return (s || 'video').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 120) || 'video';
}

function extOf(item) {
  const m = new URL(item.url).pathname.match(/\.([a-z0-9]{2,4})$/i);
  if (m) return m[1].toLowerCase();
  const t = item.type || '';
  if (t.includes('webm')) return 'webm';
  if (t.includes('mpeg') && t.startsWith('audio')) return 'mp3';
  return 'mp4';
}

async function getText(url) {
  return (await fetch(url, { credentials: 'include' })).text();
}

// Length of a media playlist in seconds, its first segment and its fMP4 init segment (EXT-X-MAP).
// A segment or init is { url, range }: range is set for EXT-X-BYTERANGE (part of a file).
function playlistSeconds(text, base) {
  const segs = [];
  let dur = 0, init = null, pending = null;
  const rangeEnd = {}; // url -> end of its last range: a range without "@offset" continues from there
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    if (l.startsWith('#EXTINF:')) dur = parseFloat(l.slice(8)) || 0;
    else if (l.startsWith('#EXT-X-MAP:')) {
      const uri = (l.match(/URI="([^"]*)"/) || [])[1];
      const m = l.match(/BYTERANGE="(\d+)(?:@(\d+))?"/) || [];
      const start = Number(m[2] || 0); // no "@offset": from byte 0
      if (uri) init = { url: new URL(uri, base).href, range: m[1] ? { start, end: start + Number(m[1]) - 1 } : null };
    } else if (l.startsWith('#EXT-X-BYTERANGE:')) {
      const m = /^(\d+)(?:@(\d+))?$/.exec(l.slice(17).trim());
      if (m) pending = { length: Number(m[1]), offset: m[2] === undefined ? null : Number(m[2]) };
    } else if (l && !l.startsWith('#')) {
      const u = new URL(l, base).href;
      let range = null;
      if (pending) {
        const start = pending.offset ?? rangeEnd[u] ?? 0;
        range = { start, end: start + pending.length - 1 };
        rangeEnd[u] = range.end + 1;
        pending = null;
      }
      segs.push({ url: u, range, dur, init }); // the init in force for this segment: a playlist can switch maps
    }
  }
  return { seconds: segs.reduce((a, s) => a + s.dur, 0), first: segs[0] || null, init: segs[0] ? segs[0].init : init };
}

// Quality variants of one master playlist, added to item x. Their playlists are hidden from the list.
function readVariants(x, master, text, hidden) {
  let inf = null;
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    if (l.startsWith('#EXT-X-STREAM-INF:')) inf = l;
    // Audio and subtitle renditions (EXT-X-MEDIA URI=): the player loads them too. Alone they are not the video.
    else if (l.startsWith('#EXT-X-MEDIA:')) {
      const uri = (l.match(/[:,]URI="([^"]+)"/) || [])[1];
      if (uri) hidden.add(new URL(uri, master).href);
    } else if (l && !l.startsWith('#') && inf) {
      const url = new URL(l, master).href;
      const bw = Number((inf.match(/[:,]BANDWIDTH=(\d+)/) || [])[1]) || 0;
      const h = (inf.match(/RESOLUTION=\d+x(\d+)/) || [])[1];
      const codecs = (inf.match(/[:,]CODECS="([^"]*)"/) || [])[1] || '';
      // The job gets the master playlist with the chosen variant after "#vdl-var=": only the master
      // names the separate audio playlist (EXT-X-MEDIA) that goes with the picture.
      x.variants.push({ url: `${master}#vdl-var=${encodeURIComponent(url)}`, media: url, bw, codecs, codec: videoCodec(codecs), label: h ? `${h}p` : `${(bw / 1e6).toFixed(1)} Mbps` });
      hidden.add(url);
      inf = null;
    }
  }
}

// Read each HLS playlist once: quality variants and length.
// The player also loads one variant, so hide variants whose master is in the list.
async function readHls(items) {
  const hidden = new Set();
  await Promise.all(items.filter((x) => x.kind === 'hls').map(async (x) => {
    try {
      const text = await getText(x.url);
      x.variants = [];
      // Named like a playlist but not one (an ad description, an error page): not a video.
      if (!text.trimStart().startsWith('#EXTM3U')) { hidden.add(x.url); return; }
      // Other playlists of the same video (sites.js), for codecs the player did not ask for.
      const lists = [[x.url, text]];
      for (const alt of hlsAlternates(x.url)) {
        const t = await getText(alt).catch(() => '');
        if (t.trimStart().startsWith('#EXTM3U')) lists.push([alt, t]);
      }
      for (const [master, body] of lists) readVariants(x, master, body, hidden);
      // H.264 first, then AAC sound, then best quality: the first entry is the default, and it must play everywhere.
      // One entry per size and codec: the others differ only in sound format or bit rate.
      x.variants.sort(variantOrder);
      const seen = new Set();
      x.variants = x.variants.filter((v) => !seen.has(v.label + v.codec) && seen.add(v.label + v.codec));
      // Use the lowest quality for the thumbnail: smallest download.
      const media = x.variants.length ? x.variants[x.variants.length - 1].media : x.url;
      const info = playlistSeconds(media === x.url ? text : await getText(media), media);
      x.seconds = info.seconds;
      x.thumbFrom = info.first ? info : null;
    } catch { /* keep the item if the playlist cannot be read */ }
  }));
  return items.filter((x) => !hidden.has(x.url));
}

// Read each DASH manifest once: video qualities and length.
// The manifest may name whole files per stream (SegmentBase). The page loads those too, so hide them.
async function readDash(items) {
  const hidden = new Set();
  await Promise.all(items.filter((x) => x.kind === 'dash').map(async (x) => {
    try {
      x.mpdText ||= await getText(x.url); // a sites.js item has its manifest already
      const mpd = parseMpd(x.mpdText, x.url);
      x.seconds = mpd.seconds;
      mpd.files.forEach((f) => hidden.add(f));
      const seen = new Set();
      // mpd.video: H.264 first, so the first entry (the default) plays everywhere.
      x.variants = mpd.video.map((r) => {
        const codec = videoCodec(r.codecs);
        let label = r.height ? `${r.height}p` : `${(r.bw / 1e6).toFixed(1)} Mbps`;
        if (seen.has(label + codec)) label += ` ${(r.bw / 1e6).toFixed(1)} Mbps`; // same height and codec, other bit rate
        seen.add(label + codec);
        return { url: `${x.url}#vdl-rep=${encodeURIComponent(r.id)}`, bw: r.bw, label, codec };
      });
    } catch { /* keep the item; the download reports the problem */ }
  }));
  return items.filter((x) => !(x.kind === 'file' && hidden.has(x.url)));
}

// Length of a direct media file, read from its metadata.
function fileSeconds(url) {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.muted = true;
    let settled = false;
    const done = (d) => {
      if (settled) return;
      settled = true;
      v.removeAttribute('src');
      v.load();
      resolve(d);
    };
    v.onloadedmetadata = () => done(v.duration);
    v.onerror = () => done(0);
    setTimeout(() => done(0), 5000);
    v.src = url;
  });
}

// A file, or part of it: { url, range }.
async function fetchPart(p) {
  const headers = p.range ? { Range: `bytes=${p.range.start}-${p.range.end}` } : {};
  return (await fetch(p.url, { credentials: 'include', headers })).arrayBuffer();
}

// Thumbnail from an HLS stream itself: turn its first segment into a small MP4 and draw one frame.
// info: from playlistSeconds(). TS segments go through remux.js, fMP4 segments (EXT-X-MAP) through fmp4.js.
async function segmentThumb(info) {
  if (info.init) return fmp4Thumb(info.init, info.first);
  const mp4 = tsToMp4([await fetchPart(info.first)]);
  return mp4 ? frameFrom(mp4.blob) : '';
}

// One fMP4 init + one media segment: a small video-only MP4, then one frame.
async function fmp4Thumb(init, seg) {
  const remuxer = createFmp4Remuxer();
  remuxer.addInit('main', await fetchPart(init));
  const out = remuxer.pushSegment('main', await fetchPart(seg), seg.range ? seg.range.start : 0);
  const end = remuxer.finish();
  return end.hasVideo ? frameFrom(new Blob([end.head, out.video], { type: 'video/mp4' })) : '';
}

// A frame from a DASH manifest: lowest video quality, first segment, turned into a small MP4 by fmp4.js.
// `text`: the manifest, when already loaded.
async function dashThumb(mpdUrl, text) {
  const mpd = parseMpd(text ?? await getText(mpdUrl), mpdUrl);
  const rep = mpd.video[mpd.video.length - 1];
  if (!rep || mpd.encrypted || !rep.init) return '';
  const segments = rep.segments || sidxSegments(await fetchPart(rep.index), rep.index.url, rep.index.range);
  return segments[0] ? fmp4Thumb(rep.init, segments[0]) : '';
}

// Load a short MP4 in a hidden video and draw one frame. The blob is same-origin, so the canvas stays readable.
async function frameFrom(blob) {
  const url = URL.createObjectURL(blob);
  try {
    return await new Promise((resolve) => {
      const v = document.createElement('video');
      v.muted = true;
      v.preload = 'auto';
      v.onloadedmetadata = () => { v.currentTime = v.duration / 2; }; // middle of the segment: many videos start black
      v.onseeked = () => {
        const c = document.createElement('canvas');
        c.width = 240;
        c.height = 135;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, 240, 135);
        const fit = Math.min(240 / v.videoWidth, 135 / v.videoHeight);
        const w = v.videoWidth * fit, h = v.videoHeight * fit;
        ctx.drawImage(v, (240 - w) / 2, (135 - h) / 2, w, h);
        resolve(c.toDataURL('image/jpeg', 0.8));
      };
      v.onerror = () => resolve('');
      setTimeout(() => resolve(''), 8000);
      v.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Thumbnail fallback: a screenshot of the player area of the page (largest visible video or iframe).
// Fallback: the page's og:image.
async function pageThumb(tab) {
  try {
    const [{ result: r }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const els = [...document.querySelectorAll('video, iframe')]
          .map((e) => e.getBoundingClientRect())
          .filter((b) => b.width > 120 && b.height > 70 && b.bottom > 0 && b.top < innerHeight)
          .sort((a, b) => b.width * b.height - a.width * a.height);
        const b = els[0];
        return {
          rect: b && { x: Math.max(0, b.left), y: Math.max(0, b.top), w: Math.min(b.width, innerWidth), h: Math.min(b.height, innerHeight) },
          vw: innerWidth,
          og: document.querySelector('meta[property="og:image"]')?.content || '',
        };
      },
    });
    if (r.rect) {
      const shot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 80 });
      const img = await createImageBitmap(await (await fetch(shot)).blob());
      const scale = img.width / r.vw; // screenshot pixels per CSS pixel
      const canvas = document.createElement('canvas');
      canvas.width = 240;
      canvas.height = 135;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, 240, 135);
      const sw = r.rect.w * scale, sh = r.rect.h * scale;
      const fit = Math.min(240 / sw, 135 / sh);
      const dw = sw * fit, dh = sh * fit;
      ctx.drawImage(img, r.rect.x * scale, r.rect.y * scale, sw, sh, (240 - dw) / 2, (135 - dh) / 2, dw, dh);
      return canvas.toDataURL('image/jpeg', 0.8);
    }
    return r.og;
  } catch {
    return ''; // chrome:// pages and the web store block scripts
  }
}

const BUSY = ['queued', 'downloading', 'merging', 'saving'];
// Errors that come from the stream itself: a retry gets the same result, so no retry button.
// Network errors (HTTP status, timeouts) and an interrupted save can be retried.
const FINAL_ERRORS = new Set(['errNotM3u8', 'errEncrypted', 'errNoSegments', 'errNoH264', 'errLive', 'errSeparateAudio', 'errFormat', 'errNoRange', 'errNoAudio', 'errKey']
  .map((k) => 'i18n:' + k));

// Bar width and text for one job record.
function jobStatus(job) {
  switch (job.state) {
    case 'queued': return { pct: 0, text: t('stateQueued') };
    case 'downloading': {
      if (!job.total) return { pct: 0, text: t('stateReading') };
      const pct = (job.done / job.total) * 95; // last 5%: merge + save
      return { pct, text: t('statePercent', Math.floor(pct)) };
    }
    case 'merging': return { pct: 96, text: t('stateMerging') };
    case 'saving': return { pct: 98, text: t('stateSaving') };
    case 'done': return { pct: 100, text: [t('stateDone'), ...notesOf(job).map(tr)].join(' · ') };
    default: return { pct: 100, text: t('stateFailed', tr(job.error)) };
  }
}

// Download button of a detected item: busy while its job runs.
function itemState(div, job) {
  const dl = div.querySelector('.dl');
  const busy = job && BUSY.includes(job.state);
  dl.disabled = busy;
  div.querySelector('.title').disabled = busy;
  dl.querySelector('.label').textContent = !busy ? t('btnDownload') : job.state === 'queued' ? t('stateQueued') : t('btnDownloading');
}

// Downloads section: every job from every tab, newest first.
const jobsEl = document.getElementById('jobs');
const jobRows = new Map(); // job key -> row
const thumbTried = new Set(); // job keys we already tried to make a thumbnail for

// A frame from a playlist or a DASH manifest: lowest quality, first real segment.
async function thumbFromPlaylist(src) {
  const text = await getText(src);
  if (/<MPD[\s>]/.test(text.slice(0, 4096))) return dashThumb(src, text);
  let media = src, mediaText = text;
  const variants = [...text.matchAll(/#EXT-X-STREAM-INF:[^\n]*BANDWIDTH=(\d+)[^\n]*\n\s*([^#\s][^\n]*)/g)]
    .map((m) => ({ bw: Number(m[1]), url: new URL(m[2].trim(), src).href }))
    .sort((a, b) => a.bw - b.bw);
  if (variants.length) { media = variants[0].url; mediaText = await getText(media); }
  const info = playlistSeconds(mediaText, media);
  return info.first ? segmentThumb(info) : '';
}
function renderJob(key, job) {
  let row = jobRows.get(key);
  if (!job) { row?.remove(); jobRows.delete(key); return; }
  if (!row) {
    row = fromTemplate('tpl-job');
    row.querySelector('.retry').title = t('btnRetry');
    row.querySelector('.show').title = t('btnShowFile');
    const job = key.slice(4);
    row.querySelector('.retry').onclick = () => chrome.runtime.sendMessage({ type: 'retry', job });
    jobRows.set(key, row);
    jobsEl.querySelector('.rows').prepend(row);
  }
  row.querySelector('.jtitle').textContent = job.title || (job.name || '').replace(/\.[^.]+$/, '');
  const img = row.querySelector('img');
  if (job.thumb && img.src !== job.thumb) { img.src = job.thumb; img.hidden = false; }
  if (!job.thumb && job.params?.src && !thumbTried.has(key)) {
    thumbTried.add(key);
    thumbFromPlaylist(job.params.src).then((t) => {
      if (t) chrome.runtime.sendMessage({ type: 'thumb', job: key.slice(4), thumb: t });
    }).catch(() => {});
  }
  const { pct, text } = jobStatus(job);
  row.querySelector('.progress').className = 'progress ' + job.state + (job.state === 'done' && notesOf(job).length ? ' warn' : '');
  row.querySelector('.bar span').style.width = pct.toFixed(1) + '%';
  row.querySelector('.ptext').textContent = text;
  // ✕ cancels a running job. On a failed job that a retry cannot fix, it removes the row.
  const busy = BUSY.includes(job.state);
  const final = job.state === 'error' && FINAL_ERRORS.has(job.error);
  const cancel = row.querySelector('.cancel');
  cancel.hidden = !busy && !final;
  cancel.title = busy ? t('btnCancel') : t('btnRemove');
  cancel.onclick = busy
    ? () => chrome.runtime.sendMessage({ type: 'cancel', job: key.slice(4) })
    : () => chrome.storage.session.remove(key);
  row.querySelector('.retry').hidden = job.state !== 'error' || final;
  const show = row.querySelector('.show');
  show.hidden = !(job.state === 'done' && job.downloadId);
  show.onclick = () => chrome.downloads.show(job.downloadId);
  jobsEl.hidden = jobRows.size === 0;
  jobsEl.querySelector('.clear-done').hidden = ![...jobRows.values()].some((r) => /done|error/.test(r.querySelector('.progress').className));
}

async function showJobs(onChange) {
  const all = await chrome.storage.session.get(null);
  Object.entries(all)
    .filter(([k]) => k.startsWith('job:'))
    .sort((a, b) => (a[1].queuedAt || 0) - (b[1].queuedAt || 0))
    .forEach(([k, v]) => renderJob(k, v));
  jobsEl.hidden = jobRows.size === 0;
  // Only forgets the rows. Saved files stay in the Downloads folder.
  jobsEl.querySelector('.clear-done').onclick = async () => {
    const all = await chrome.storage.session.get(null);
    const done = Object.keys(all).filter((k) => k.startsWith('job:') && ['done', 'error'].includes(all[k].state));
    await chrome.storage.session.remove(done);
  };
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'session') return;
    for (const [k, c] of Object.entries(changes)) {
      if (!k.startsWith('job:')) continue;
      renderJob(k, c.newValue);
      onChange(k, c.newValue);
    }
  });
}

// Ask for a review once, after the 3rd finished download. Both links show, so no answer is steered.
const REVIEW_URL = 'https://chromewebstore.google.com/detail/okohdedllchfnfjibbkdnmncfldelnho/reviews';
const ISSUES_URL = 'https://github.com/ilake/video-downloader/issues';
const REVIEW_AFTER = 3;
async function showReview() {
  const box = document.getElementById('review');
  const check = async () => {
    const { okCount = 0, reviewAsked = false } = await chrome.storage.local.get(['okCount', 'reviewAsked']);
    box.hidden = reviewAsked || okCount < REVIEW_AFTER;
  };
  const answer = (url) => async () => {
    box.hidden = true;
    await chrome.storage.local.set({ reviewAsked: true });
    if (url) chrome.tabs.create({ url });
  };
  box.querySelector('.go').onclick = answer(REVIEW_URL);
  box.querySelector('.issue').onclick = answer(ISSUES_URL);
  box.querySelector('.close').onclick = answer('');
  box.querySelector('.close').title = t('reviewClose');
  chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local') check(); });
  await check();
}

async function main() {
  showReview();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const key = 'tab:' + tab.id;
  const thumbPromise = pageThumb(tab); // take the screenshot before the list work starts
  const rows = new Map(); // job key -> detected item row on this tab
  showJobs((k, job) => { if (rows.has(k)) itemState(rows.get(k), job); });
  // YouTube: not supported (Chrome Web Store rule). The downloads list still shows.
  if (/(^|\.)(youtube\.com|youtube-nocookie\.com)$/i.test(new URL(tab.url || 'about:blank').hostname)) {
    showEmpty('youtubeTitle', 'youtubeHint');
    return;
  }
  const found = (await chrome.storage.session.get(key))[key] || [];
  // Sites that the network list cannot save on its own (sites.js): ask the page for its video.
  const site = await siteItem(tab).catch(() => null);
  if (site?.item) {
    // Files from the site's video servers are the same video, or other videos on the page, often
    // without sound or without the Referer they need: hide them.
    for (let i = found.length - 1; i >= 0; i--) if (found[i].kind === 'file' && site.item.cdn?.test(new URL(found[i].url).hostname)) found.splice(i, 1);
    found.push(site.item);
  }
  // Videos of other posts on the page (X): their id is in the file path.
  for (const id of site?.hide || []) {
    for (let i = found.length - 1; i >= 0; i--) if (new URL(found[i].url).pathname.includes('/' + id + '/') || new URL(found[i].url).pathname.includes('/' + id + '.')) found.splice(i, 1);
  }
  const items = await readDash(await readHls(found));

  if (!items.length) {
    showEmpty('emptyTitle', 'emptyHint');
    return;
  }

  const itemRows = [];
  for (const item of items.slice().reverse()) {
    const div = fromTemplate('tpl-item');
    const meta = div.querySelector('.meta');
    meta.textContent = item.kind === 'file' ? fmtSize(item.size) : '';
    meta.hidden = !meta.textContent;
    div.querySelector('.name').title = t('editName');
    div.querySelector('.quality').title = t('quality');
    div.querySelector('.dl .label').textContent = t('btnDownload');

    const durEl = div.querySelector('.dur');
    const setDur = (sec) => { const t = fmtDuration(sec); if (t) { durEl.textContent = t; durEl.hidden = false; } };
    if (item.kind === 'hls' || item.kind === 'dash') setDur(item.seconds);
    else if (item.seconds) setDur(item.seconds);
    else if (item.kind === 'file') fileSeconds(item.url).then(setDur);

    const quality = div.querySelector('.quality');
    const variants = item.variants || [];
    // Codecs other than H.264 are named, so the user knows the file may not play everywhere.
    for (const v of variants) quality.add(new Option(v.codec ? `${v.label} · ${v.codec}` : v.label, v.url));
    // Sound only, saved as .m4a: streams, and MP4 files (read through a job, which keeps the sound track only).
    const plainFile = item.kind === 'file' && !item.viaJob;
    const canAudio = !plainFile || ['mp4', 'm4v', 'mov'].includes(extOf(item));
    if (canAudio) {
      if (!variants.length) quality.add(new Option(t('videoOption'), '')); // the video itself, so there is a choice
      quality.add(new Option(t('audioOnly'), 'audio'));
    }
    quality.hidden = quality.options.length < 2; // one choice: nothing to pick
    const audio = () => quality.value === 'audio';

    // The name box shows the final file name: page title + quality. The user can edit it.
    const title = div.querySelector('.title');
    const videoExt = plainFile ? extOf(item) : 'mp4';
    const ext = () => (audio() ? 'm4a' : videoExt);
    const extEl = div.querySelector('.ext');
    // A sites.js item may bring its own title (caption), better than a generic tab title.
    // "(20+) " at the start of a tab title is an unread count, not part of the name.
    const chosen = () => variants.find((v) => v.url === quality.value);
    const autoName = () => safeName((item.pageTitle || (tab.title || '').replace(/^\(\d+\+?\)\s*/, '')).slice(0, 80)) + (chosen() ? ' ' + chosen().label : '');
    title.value = autoName();
    extEl.textContent = '.' + ext();
    let edited = false;
    title.oninput = () => { edited = true; };
    quality.onchange = () => {
      if (!edited) title.value = autoName();
      extEl.textContent = '.' + ext();
    };

    // The sound-only download is a job of its own, so it can run next to the video download.
    const jobOf = () => item.url + (audio() ? '#vdl-audio' : '');
    rows.set('job:' + item.url, div);
    if (canAudio) rows.set('job:' + item.url + '#vdl-audio', div);
    itemRows.push([item, div]);
    const dl = div.querySelector('.dl');
    dl.onclick = async () => {
      const base = safeName(title.value);
      if (plainFile && !audio()) {
        chrome.downloads.download({ url: item.url, filename: `${base}.${videoExt}`, conflictAction: 'uniquify' });
        dl.querySelector('.label').textContent = t('btnStarted');
        dl.disabled = true;
        return;
      }
      // Sound only: the default video choice carries the sound (HLS: its audio group).
      // A sites.js file: the job downloads the chosen MP4 with the page's Referer.
      const pick = audio() || !quality.value ? (variants[0]?.url || '') : quality.value;
      const src = pick || (item.viaJob ? item.fileUrl : item.url);
      const job = jobOf();
      itemState(div, { state: 'queued' });
      const img = div.querySelector('.thumb img');
      // The service worker runs the job in a hidden offscreen document. It keeps going after this popup closes.
      const sent = img.hidden ? '' : img.src;
      chrome.runtime.sendMessage({
        type: 'start', job, src, referer: tab.url, title: base, thumb: sent,
        text: item.inline ? item.mpdText : undefined, mode: item.kind === 'file' ? 'file' : undefined, audio: audio() || undefined,
      });
      // The stream frame may still be loading. Send it when ready: it beats the page screenshot.
      item.thumbReady?.then((t) => { if (t && t !== sent) chrome.runtime.sendMessage({ type: 'thumb', job, thumb: t }); });
    };
    listEl.appendChild(div);
  }

  // Button state for items that already have a job.
  const jobs = await chrome.storage.session.get([...rows.keys()]);
  for (const [k, job] of Object.entries(jobs)) itemState(rows.get(k), job);

  // Thumbnails: a frame from the stream when possible, else the page screenshot.
  for (const [item, div] of itemRows) {
    const img = div.querySelector('.thumb img');
    const show = (src) => { if (src) { img.src = src; img.hidden = false; } return src; };
    const stream = item.thumbFrom ? segmentThumb(item.thumbFrom).catch(() => '')
      : item.kind === 'dash' ? dashThumb(item.url, item.mpdText).catch(() => '')
      : Promise.resolve('');
    item.thumbReady = stream.then((s) => s || thumbPromise);
    thumbPromise.then((page) => { if (img.hidden) show(page); });
    stream.then(show);
  }
}

main();
