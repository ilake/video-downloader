// sites.js: videos that the network list cannot save on its own.
// Some sites play picture and sound from separate files (Bilibili, Instagram, Facebook), or need the
// page's Referer (TikTok). Each site here has a function that runs inside the page (chrome.scripting),
// so its requests carry the page's own cookies, and returns the video of the current page.
// The popup turns that answer into one list item: a DASH manifest, or a plain MP4 file with sound.
'use strict';

// ---- Functions that run in the page. Each must be self-contained: no outer names. ----

// Bilibili: ask the player's API, as the page does.
async function pageBilibili(id, part) {
  const key = /^av/i.test(id) ? `aid=${id.slice(2)}` : `bvid=${id}`;
  const getJson = async (url) => (await fetch(url, { credentials: 'include' })).json();
  const view = await getJson(`https://api.bilibili.com/x/web-interface/view?${key}`);
  if (view.code !== 0 || !view.data?.pages?.length) return null;
  const page = view.data.pages[part - 1] || view.data.pages[0];
  // fnval 4048: DASH, with every quality and codec the account may use.
  const play = await getJson(`https://api.bilibili.com/x/player/playurl?${key}&cid=${page.cid}&fnval=4048&fnver=0&fourk=1`);
  if (play.code !== 0 || !play.data?.dash) return null;
  return { dash: play.data.dash, seconds: play.data.timelength / 1000 };
}

// TikTok: the page data holds the video addresses. After moving to another video in the page, the
// data still describes the first one: then read the current address again.
async function pageTikTok(id) {
  const read = (doc) => {
    try {
      const d = JSON.parse(doc.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__').textContent);
      const item = d.__DEFAULT_SCOPE__['webapp.video-detail'].itemInfo.itemStruct;
      return item.id === id ? item : null;
    } catch { return null; }
  };
  let item = read(document);
  if (!item) {
    const html = await (await fetch(location.href, { credentials: 'include' })).text();
    item = read(new DOMParser().parseFromString(html, 'text/html'));
  }
  if (!item) return null;
  const v = item.video;
  const files = (v.bitrateInfo || [])
    .filter((b) => /h264/i.test(b.CodecType) && b.PlayAddr?.UrlList?.length)
    .map((b) => ({ url: b.PlayAddr.UrlList[0], height: Math.min(b.PlayAddr.Width, b.PlayAddr.Height), bw: b.Bitrate }));
  if (!files.length && v.playAddr) files.push({ url: v.playAddr, height: Math.min(v.width, v.height), bw: 0 });
  return { title: item.desc, seconds: v.duration, files };
}

// Instagram, Threads and Facebook keep the video data as JSON in the page. Find the object for the
// video in the address (shortcode or id) and take its MP4 files with sound.
// Instagram and Threads: video_versions. Facebook: progressive_urls (older pages: browser_native_hd_url / _sd_url).
async function pageMeta(want) {
  const found = [];
  const walk = (o, depth) => {
    if (depth > 80 || !o) return;
    if (typeof o === 'string') {
      if (o.length > 50 && (o[0] === '{' || o[0] === '[')) { try { walk(JSON.parse(o), depth + 1); } catch { /* not JSON */ } }
      return;
    }
    if (typeof o !== 'object') return;
    if (Array.isArray(o.video_versions) && o.video_versions.length) found.push(o);
    else if (Array.isArray(o.progressive_urls) && o.progressive_urls.length) found.push(o);
    else if (o.browser_native_hd_url || o.browser_native_sd_url) found.push(o);
    for (const k in o) walk(o[k], depth + 1);
  };
  const scan = (doc) => {
    for (const s of doc.querySelectorAll('script[type="application/json"]')) {
      try { walk(JSON.parse(s.textContent), 0); } catch { /* not JSON */ }
    }
  };
  const ids = (o) => [o.code, o.pk, o.id, o.videoId, o.video_id].filter(Boolean).map(String);
  const pick = () => found.find((o) => ids(o).includes(want)) || null;
  scan(document);
  let o = pick();
  if (!o) {
    // Moved to this video inside the page: its data is not in the page yet. Read the address again.
    found.length = 0;
    const html = await (await fetch(location.href, { credentials: 'include' })).text();
    scan(new DOMParser().parseFromString(html, 'text/html'));
    o = pick() || (found.length === 1 ? found[0] : null);
  }
  if (!o) return null;
  const files = [];
  if (o.video_versions) {
    const seen = new Set();
    for (const v of o.video_versions) {
      if (seen.has(v.url)) continue;
      seen.add(v.url);
      files.push({ url: v.url, height: Math.min(v.width || 0, v.height || 0) || v.height || 0, bw: (v.width || 0) * (v.height || 0) });
    }
  } else if (o.progressive_urls) {
    for (const p of o.progressive_urls) {
      if (!p.progressive_url) continue;
      const q = String(p.metadata?.quality || '').toUpperCase();
      files.push({ url: p.progressive_url, height: 0, label: q || 'MP4', bw: q === 'HD' ? 2 : 1 });
    }
  } else {
    if (o.browser_native_hd_url) files.push({ url: o.browser_native_hd_url, height: 0, label: 'HD', bw: 2 });
    if (o.browser_native_sd_url) files.push({ url: o.browser_native_sd_url, height: 0, label: 'SD', bw: 1 });
  }
  const caption = o.caption?.text || o.message?.text || o.title?.text || '';
  return { title: caption, seconds: o.video_duration || o.length_in_second || (o.playable_duration_in_ms || 0) / 1000, files };
}

// ---- Popup side ----

// The answer from Bilibili's API as a DASH manifest: one file per stream, with its index (SegmentBase).
// For each quality, one video stream: H.264 when there is one, because every player can play it.
// HEVC or AV1 only when the quality has no H.264 stream. Dolby Vision streams are left out.
function biliMpd(info) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const rank = (c) => (/^avc1/.test(c) ? 0 : /^(hev1|hvc1)/.test(c) ? 1 : /^av01/.test(c) ? 2 : -1);
  const best = new Map(); // quality id -> stream
  for (const v of info.dash.video || []) {
    const r = rank(v.codecs || '');
    if (r < 0) continue;
    const cur = best.get(v.id);
    if (!cur || r < rank(cur.codecs)) best.set(v.id, v);
  }
  const rep = (s, kind) => {
    const sb = s.segment_base || s.SegmentBase || {};
    const init = sb.initialization || sb.Initialization;
    const index = sb.index_range || sb.indexRange;
    const url = s.baseUrl || s.base_url;
    if (!init || !index || !url) return '';
    const size = kind === 'video' ? ` width="${s.width}" height="${s.height}"` : '';
    return `<Representation id="${kind}-${s.id}-${s.codecid || 0}" bandwidth="${s.bandwidth}" codecs="${esc(s.codecs)}"` +
      ` mimeType="${esc(s.mimeType || s.mime_type || kind + '/mp4')}"${size}>` +
      `<BaseURL>${esc(url)}</BaseURL><SegmentBase indexRange="${index}"><Initialization range="${init}"/></SegmentBase>` +
      '</Representation>';
  };
  const seconds = info.dash.duration || info.seconds || 0;
  return '<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static"' +
    ` mediaPresentationDuration="PT${seconds}S"><Period>` +
    `<AdaptationSet contentType="video">${[...best.values()].map((v) => rep(v, 'video')).join('')}</AdaptationSet>` +
    `<AdaptationSet contentType="audio">${(info.dash.audio || []).map((a) => rep(a, 'audio')).join('')}</AdaptationSet>` +
    '</Period></MPD>';
}

// A plain-file answer as a list item. Its quality menu holds the files; the job downloads the chosen one.
function fileItem(pageUrl, info) {
  if (!info?.files?.length) return null;
  let files = info.files.slice().sort((a, b) => b.bw - a.bw);
  // No size given (Instagram lists its best version first): offer that one only.
  if (!files.some((f) => f.height || f.label)) files = files.slice(0, 1);
  const seen = new Set();
  const variants = files.map((f) => {
    let label = f.label || (f.height ? `${f.height}p` : 'MP4');
    if (seen.has(label)) label += ` (${seen.size + 1})`;
    seen.add(label);
    return { url: f.url, label, bw: f.bw };
  });
  return { kind: 'file', url: pageUrl, viaJob: true, seconds: info.seconds, pageTitle: info.title, variants: variants.length > 1 ? variants : [], fileUrl: variants[0].url };
}

const SITES = [
  {
    // www.bilibili.com/video/BV… or /video/av…, with an optional ?p= part number
    match: /^https:\/\/www\.bilibili\.com\/(?:[a-z-]+\/)?video\/(BV[0-9A-Za-z]{10}|av\d+)/i,
    args: (m, url) => [m[1], Number(url.searchParams.get('p')) || 1],
    func: pageBilibili,
    cdn: /(^|\.)(bilivideo\.(com|cn)|akamaized\.net|hdslb\.com)$/,
    item: (m, url, info) => ({
      kind: 'dash',
      url: `https://www.bilibili.com/video/${m[1]}/?p=${Number(url.searchParams.get('p')) || 1}`,
      mpdText: biliMpd(info),
      inline: true, // the manifest goes with the job: there is no file to download it from
    }),
  },
  {
    match: /^https:\/\/www\.tiktok\.com\/@[^/]+\/video\/(\d+)/,
    args: (m) => [m[1]],
    func: pageTikTok,
    cdn: /(^|\.)(tiktok\.com|tiktokcdn(-\w+)?\.com|tiktokv\.com|ttwstatic\.com)$/,
    item: (m, url, info) => fileItem(`https://www.tiktok.com/video/${m[1]}`, info),
  },
  {
    // Instagram posts and reels, Threads posts: the shortcode is in the address
    match: /^https:\/\/www\.(?:instagram\.com\/(?:[\w.]+\/)?(?:p|reels?|tv)|threads\.(?:com|net)\/@[\w.]+\/post)\/([\w-]+)/,
    args: (m) => [m[1]],
    func: pageMeta,
    cdn: /(^|\.)(fbcdn\.net|cdninstagram\.com)$/,
    item: (m, url, info) => fileItem(url.origin + url.pathname, info),
  },
  {
    // Facebook videos and reels: the id is in the address
    match: /^https:\/\/(?:www|m|web)\.facebook\.com\/(?:watch\/?\?(?:.*&)?v=|reel\/|[^/]+\/videos\/(?:[^/]+\/)?|video\.php\?(?:.*&)?v=)(\d+)/,
    args: (m) => [m[1]],
    func: pageMeta,
    cdn: /(^|\.)(fbcdn\.net|cdninstagram\.com)$/,
    item: (m, url, info) => fileItem(`https://www.facebook.com/watch/?v=${m[1]}`, info),
  },
];

// The video of this tab as a list item, from the site's own data, or null.
// Other playlists of the same video to offer in the quality menu.
// Vimeo's player asks for AV1 only ("omit=h264-..."). The same playlist without that gives H.264,
// which plays in every player.
function hlsAlternates(url) {
  const u = new URL(url);
  if (!/(^|\.)vimeocdn\.com$/i.test(u.hostname)) return [];
  const omit = u.searchParams.get('omit');
  if (!omit || !omit.split('-').includes('h264')) return [];
  u.searchParams.set('omit', 'av1-hevc-opus');
  return [u.href];
}

async function siteItem(tab) {
  let url;
  try { url = new URL(tab.url); } catch { return null; }
  for (const site of SITES) {
    const m = site.match.exec(tab.url);
    if (!m) continue;
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: site.func, args: site.args(m, url) });
    const item = res?.result ? site.item(m, url, res.result) : null;
    if (item) item.cdn = site.cdn; // the site's video servers: the popup hides other finds from them
    return item;
  }
  return null;
}

if (typeof module !== 'undefined') module.exports = { biliMpd, fileItem, SITES };
