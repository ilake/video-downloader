// Watch network responses and remember media URLs per tab.

const FILE_EXT = /\.(mp4|webm|mov|mkv|flv|m4v|m4a|mp3|ogg|ogv|wav)$/i;
const SEGMENT_EXT = /\.(ts|m4s|aac|m4f|cmfv|cmfa)$/i;
const MIN_FILE_SIZE = 100 * 1024; // skip tiny files (UI sounds, previews)

// Ad servers: their videos are ads shown before or during the video.
const AD_HOSTS = /(^|\.)(2mdn\.net|doubleclick\.net|googlesyndication\.com|googleadservices\.com|imasdk\.googleapis\.com|adnxs\.com|springserve\.com|spotxchange\.com|innovid\.com|teads\.tv|serving-sys\.com)$/i;

function kindOf(url, type, size) {
  let path;
  try { const u = new URL(url); path = u.pathname; if (AD_HOSTS.test(u.hostname)) return null; } catch { return null; }
  type = (type || '').toLowerCase().split(';')[0].trim();
  if (type.includes('mpegurl') || /\.m3u8$/i.test(path)) return 'hls';
  if (type.includes('dash+xml') || /\.mpd$/i.test(path)) return 'dash';
  if (SEGMENT_EXT.test(path) || type === 'video/mp2t') return null; // stream pieces
  // A byte range in the address itself: one piece of a file that a player reads part by part
  // (Facebook and Instagram "bytestart=", Vimeo "range=").
  if (/[?&](bytestart|byteend|range)=\d+/i.test(url)) return null;
  const looksMedia = type.startsWith('video/') || type.startsWith('audio/') || FILE_EXT.test(path);
  if (!looksMedia) return null;
  if (size && size < MIN_FILE_SIZE) return null;
  return 'file';
}

// YouTube is not supported: Chrome Web Store does not allow extensions that download from it.
// Covers youtube.com, its embeds (youtube-nocookie.com), short links and its video servers.
const YOUTUBE = /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be|googlevideo\.com)$/i;
function isYouTube(url) {
  try { return YOUTUBE.test(new URL(url).hostname); } catch { return false; }
}

function header(headers, name) {
  const h = headers?.find((x) => x.name.toLowerCase() === name);
  return h ? h.value : '';
}

// Total size from Content-Range ("bytes 0-99/12345") or Content-Length.
function sizeOf(headers) {
  const range = header(headers, 'content-range');
  const m = range.match(/\/(\d+)$/);
  if (m) return Number(m[1]);
  return Number(header(headers, 'content-length')) || 0;
}

// Serialize storage writes so parallel responses do not overwrite each other.
let queue = Promise.resolve();
function withTab(tabId, fn) {
  queue = queue.then(async () => {
    const key = 'tab:' + tabId;
    const list = (await chrome.storage.session.get(key))[key] || [];
    const next = fn(list);
    if (next === null) await chrome.storage.session.remove(key);
    else await chrome.storage.session.set({ [key]: next });
    const n = next ? next.length : 0;
    chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' }).catch(() => {});
  }).catch((e) => console.warn(e));
  return queue;
}

chrome.action.setBadgeBackgroundColor({ color: '#d33' });

chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    if (d.tabId < 0) return;
    if (d.initiator && d.initiator.startsWith('chrome-extension://')) return;
    if (isYouTube(d.url) || (d.initiator && isYouTube(d.initiator))) return;
    const type = header(d.responseHeaders, 'content-type');
    const size = sizeOf(d.responseHeaders);
    const kind = kindOf(d.url, type, size);
    if (!kind) return;
    withTab(d.tabId, (list) => {
      if (list.some((x) => x.url === d.url)) return list;
      list.push({ url: d.url, kind, type, size, time: Date.now() });
      return list;
    });
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

// New page load in a tab: forget the old list.
chrome.webRequest.onBeforeRequest.addListener(
  (d) => { if (d.tabId >= 0) withTab(d.tabId, () => null); },
  { urls: ['<all_urls>'], types: ['main_frame'] }
);

chrome.tabs.onRemoved.addListener((tabId) => withTab(tabId, () => null));

// ---- HLS jobs: the offscreen document downloads and merges; this worker saves. ----
// Job record in storage.session under "job:<stream url>":
//   { title, state, done, total, adNote, name, note, error, time, params }
// state: queued | downloading | merging | saving | done | error

const MAX_ACTIVE = 3; // jobs that download at the same time; the rest wait in a queue
const BUSY = ['downloading', 'merging', 'saving'];

let creating = null;
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  creating ||= chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['BLOBS'],
    justification: 'Download video segments and merge them into one file.',
  }).finally(() => { creating = null; });
  await creating;
}

// Merge into the stored record. Writes run one at a time so updates do not overwrite each other.
// Without `create`, a missing record stays missing: late messages from a cancelled job are dropped.
let jobQueue = Promise.resolve();
function updateJob(job, data, create = false) {
  jobQueue = jobQueue.then(async () => {
    const key = 'job:' + job;
    const old = (await chrome.storage.session.get(key))[key];
    if (!old && !create) return;
    await chrome.storage.session.set({ [key]: { ...old, ...data, time: Date.now() } });
  }).catch((e) => console.warn(e));
  return jobQueue;
}

async function allJobs() {
  const all = await chrome.storage.session.get(null);
  return Object.entries(all).filter(([k]) => k.startsWith('job:')).map(([k, v]) => ({ job: k.slice(4), ...v }));
}

// One DNR rule per job, numbered from the job key.
function ruleId(job) {
  let h = 0;
  for (const c of job) h = (h * 31 + c.charCodeAt(0)) | 0;
  return (Math.abs(h) % 1000000) + 1;
}

// Start queued jobs while there is room. Close the offscreen document when nothing runs.
let pumping = Promise.resolve();
function pump() {
  pumping = pumping.then(async () => {
    await jobQueue;
    const jobs = await allJobs();
    let active = jobs.filter((j) => BUSY.includes(j.state)).length;
    const queued = jobs.filter((j) => j.state === 'queued').sort((a, b) => a.queuedAt - b.queuedAt);
    for (const j of queued) {
      if (active >= MAX_ACTIVE) break;
      active++;
      await updateJob(j.job, { state: 'downloading', done: 0, total: 0 });
      // The offscreen document answers true when it took the job. No answer (no document, closed,
      // or the message was lost) would leave the job at "downloading 0/0" forever: fail it instead.
      let took = false;
      try {
        await ensureOffscreen();
        took = (await chrome.runtime.sendMessage({ ...j.params, type: 'start', target: 'offscreen' })) === true;
      } catch (e) {
        console.warn(e);
      }
      if (!took) {
        active--;
        await updateJob(j.job, { state: 'error', error: 'i18n:errStartFailed' });
      }
    }
    if (!active && (await chrome.offscreen.hasDocument())) await chrome.offscreen.closeDocument();
  }).catch((e) => console.warn(e));
  return pumping;
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.target === 'offscreen') return;
  if (msg.type === 'start') {
    if (isYouTube(msg.src)) return;
    // From the popup: queue the job, then start it if there is room.
    const params = { job: msg.job, src: msg.src, referer: msg.referer, title: msg.title, text: msg.text, mode: msg.mode, audio: msg.audio };
    updateJob(msg.job, {
      title: msg.title, thumb: msg.thumb || '', state: 'queued', queuedAt: Date.now(), params,
      done: 0, total: 0, name: '', note: [], error: '',
    }, true).then(pump);
    return;
  }
  if (msg.type === 'thumb') {
    updateJob(msg.job, { thumb: msg.thumb }); // never creates a record
    return;
  }
  if (msg.type === 'retry') {
    // From the popup: put a failed job back in the queue with the same settings.
    updateJob(msg.job, { state: 'queued', queuedAt: Date.now(), done: 0, total: 0, error: '' }).then(pump);
    return;
  }
  if (msg.type === 'cancel') {
    // From the popup: forget the job first, so its late progress messages are dropped.
    (async () => {
      await jobQueue;
      const key = 'job:' + msg.job;
      await chrome.storage.session.remove(key);
      chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId(msg.job)] });
      if (await chrome.offscreen.hasDocument()) {
        await chrome.runtime.sendMessage({ target: 'offscreen', type: 'cancel', job: msg.job }).catch(() => {});
      }
      // Already saving: stop the Chrome download. onChanged then cleans up the temp files.
      const all = await chrome.storage.session.get(null);
      for (const [k, v] of Object.entries(all)) {
        if (k.startsWith('dl:') && v.job === msg.job) chrome.downloads.cancel(Number(k.slice(3))).catch(() => {});
      }
      pump();
    })();
    return;
  }
  if (msg.type === 'progress') {
    updateJob(msg.job, msg.data).then(() => { if (msg.data.state === 'error') pump(); });
    return;
  }
  if (msg.type === 'referer') {
    // Offscreen requests have no tab (tabId -1). Limit the rule to the stream's hosts.
    const id = ruleId(msg.job);
    const addRules = msg.referer ? [{
      id,
      priority: 1,
      action: { type: 'modifyHeaders', requestHeaders: [{ header: 'referer', operation: 'set', value: msg.referer }] },
      condition: { tabIds: [chrome.tabs.TAB_ID_NONE], requestDomains: msg.hosts, resourceTypes: ['xmlhttprequest'] },
    }] : [];
    chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id], addRules }).then(() => reply(true), () => reply(false));
    return true; // reply later
  }
  if (msg.type === 'save') {
    (async () => {
      await jobQueue;
      if (!(await chrome.storage.session.get('job:' + msg.job))['job:' + msg.job]) {
        // Cancelled while merging: drop the file.
        await chrome.runtime.sendMessage({ target: 'offscreen', type: 'revoke', url: msg.url }).catch(() => {});
        pump();
        return;
      }
      await updateJob(msg.job, { state: 'saving' });
      pendingNames.set(msg.url, msg.filename);
      const id = await chrome.downloads.download({ url: msg.url, filename: msg.filename, conflictAction: 'uniquify' });
      await chrome.storage.session.set({ ['dl:' + id]: { job: msg.job, url: msg.url, filename: msg.filename, note: msg.note } });
    })().catch((e) => updateJob(msg.job, { state: 'error', error: e.message }).then(pump)).finally(() => reply(true));
    return true;
  }
});

// Blob downloads can lose the requested name (Chrome falls back to the blob id,
// and other download extensions can rename files). Insist on our name here.
const pendingNames = new Map(); // blob url -> file name
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  const name = item.byExtensionId === chrome.runtime.id && pendingNames.get(item.url);
  if (!name) return; // not ours: let Chrome or other extensions decide
  pendingNames.delete(item.url);
  suggest({ filename: name, conflictAction: 'uniquify' });
});

// Count finished downloads, for the one-time review prompt in the popup. Kept only on this computer.
async function countSuccess() {
  const { okCount = 0 } = await chrome.storage.local.get('okCount');
  await chrome.storage.local.set({ okCount: okCount + 1 });
}

chrome.downloads.onChanged.addListener(async (d) => {
  if (!d.state || (d.state.current !== 'complete' && d.state.current !== 'interrupted')) return;
  const key = 'dl:' + d.id;
  const info = (await chrome.storage.session.get(key))[key];
  if (!info) {
    // A plain video file that the popup saved directly, without a job.
    if (d.state.current === 'complete') {
      const [item] = await chrome.downloads.search({ id: d.id });
      if (item?.byExtensionId === chrome.runtime.id) await countSuccess();
    }
    return; // not one of our jobs
  }
  await chrome.storage.session.remove(key);
  // Wait until the offscreen document deleted its temp files, before pump() may close it.
  await chrome.runtime.sendMessage({ target: 'offscreen', type: 'revoke', url: info.url }).catch(() => {});
  chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId(info.job)] });
  if (d.state.current === 'complete') {
    const [item] = await chrome.downloads.search({ id: d.id });
    const name = item ? item.filename.split(/[\\/]/).pop() : info.filename;
    await updateJob(info.job, { state: 'done', name, note: info.note, downloadId: d.id });
    await countSuccess();
  } else {
    await updateJob(info.job, { state: 'error', error: 'i18n:errSaveInterrupted' });
  }
  pump();
});
