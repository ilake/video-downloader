// dash.js: read a DASH manifest (.mpd) into plain lists of segment URLs.
// Used by the popup (length, qualities) and the offscreen document (download).
// Supports SegmentTemplate ($Number$ or SegmentTimeline), SegmentList and SegmentBase (one file + sidx).
'use strict';

// ISO 8601 duration ("PT1H2M3.5S") to seconds.
function isoSeconds(s) {
  const n = '(\\d+(?:\\.\\d+)?)';
  const m = new RegExp(`^P(?:${n}Y)?(?:${n}M)?(?:${n}D)?(?:T(?:${n}H)?(?:${n}M)?(?:${n}S)?)?$`).exec((s || '').trim());
  if (!m) return 0;
  const [, y, mo, d, h, min, sec] = m.map((x) => Number(x) || 0);
  return y * 31536000 + mo * 2592000 + d * 86400 + h * 3600 + min * 60 + sec;
}

// Child elements by local name: manifests use an XML namespace.
const kids = (el, name) => (el ? [...el.children].filter((c) => c.localName === name) : []);
const kid = (el, name) => kids(el, name)[0] || null;

// Fill a SegmentTemplate URL: $RepresentationID$, $Number$, $Time$, $Bandwidth$, with optional %0Nd.
function fillTemplate(tpl, vars) {
  return tpl.replace(/\$(RepresentationID|Number|Time|Bandwidth)(?:%0(\d+)d)?\$|\$\$/g,
    (m, name, width) => (name ? String(vars[name]).padStart(Number(width) || 0, '0') : '$'));
}

// The address an element's BaseURL gives, relative to the parent's address.
const baseOf = (el, parent) => { const b = kid(el, 'BaseURL'); return b ? new URL(b.textContent.trim(), parent).href : parent; };

// "100-299" to { start: 100, end: 299 }.
function byteRange(s) {
  const m = /^(\d+)-(\d+)$/.exec(s || '');
  return m ? { start: Number(m[1]), end: Number(m[2]) } : null;
}

// One representation's segments. levels: [period, adaptation set, representation], lowest wins.
function segmentsOf(levels, base, rep, periodSeconds) {
  const vars = { RepresentationID: rep.getAttribute('id') || '', Bandwidth: rep.getAttribute('bandwidth') || '' };
  const pick = (name) => levels.map((l) => kid(l, name)).filter(Boolean);
  const attr = (els, name) => { for (let i = els.length - 1; i >= 0; i--) if (els[i].hasAttribute(name)) return els[i].getAttribute(name); return null; };

  const templates = pick('SegmentTemplate');
  if (templates.length) {
    const timescale = Number(attr(templates, 'timescale')) || 1;
    const pto = Number(attr(templates, 'presentationTimeOffset')) || 0;
    const startNumber = Number(attr(templates, 'startNumber') ?? 1);
    const media = attr(templates, 'media');
    const initTpl = attr(templates, 'initialization');
    const init = initTpl ? { url: new URL(fillTemplate(initTpl, vars), base).href } : null;
    const timeline = templates.map((t) => kid(t, 'SegmentTimeline')).filter(Boolean).pop();
    const segments = [];
    if (timeline) {
      const end = pto + periodSeconds * timescale;
      let time = 0, number = startNumber;
      const S = kids(timeline, 'S');
      S.forEach((s, i) => {
        if (s.hasAttribute('t')) time = Number(s.getAttribute('t'));
        const d = Number(s.getAttribute('d'));
        let r = Number(s.getAttribute('r') || 0);
        if (r < 0) { // repeat until the next S, or the end of the period
          const next = S[i + 1]?.hasAttribute('t') ? Number(S[i + 1].getAttribute('t')) : end;
          r = Math.max(0, Math.ceil((next - time) / d) - 1);
        }
        for (let k = 0; k <= r; k++) {
          segments.push({ url: new URL(fillTemplate(media, { ...vars, Number: number, Time: time }), base).href, seconds: d / timescale });
          time += d;
          number++;
        }
      });
    } else {
      const dur = Number(attr(templates, 'duration'));
      if (!dur) return null;
      const count = Math.ceil((periodSeconds * timescale) / dur - 0.001);
      for (let n = 0; n < count; n++) {
        segments.push({
          url: new URL(fillTemplate(media, { ...vars, Number: startNumber + n, Time: pto + n * dur }), base).href,
          seconds: Math.min(dur, periodSeconds * timescale - n * dur) / timescale,
        });
      }
    }
    return { init, segments, pto, timescale };
  }

  const lists = pick('SegmentList');
  if (lists.length) {
    const list = lists[lists.length - 1];
    const timescale = Number(attr(lists, 'timescale')) || 1;
    const dur = Number(attr(lists, 'duration')) || 0;
    const ini = lists.map((l) => kid(l, 'Initialization')).filter(Boolean).pop();
    const init = ini ? { url: new URL(ini.getAttribute('sourceURL') || '', base).href, range: byteRange(ini.getAttribute('range')) } : null;
    const segments = kids(list, 'SegmentURL').map((s) => ({
      url: new URL(s.getAttribute('media') || '', base).href,
      range: byteRange(s.getAttribute('mediaRange')),
      seconds: dur / timescale,
    }));
    return { init, segments, pto: Number(attr(lists, 'presentationTimeOffset')) || 0, timescale };
  }

  // SegmentBase: one file; its sidx box (indexRange) lists the segments. The downloader reads it.
  const bases = pick('SegmentBase');
  const ini = bases.map((b) => kid(b, 'Initialization')).filter(Boolean).pop();
  const indexRange = byteRange(attr(bases, 'indexRange'));
  if (!indexRange) return null; // a plain file with no index: not supported
  return {
    init: { url: base, range: ini ? byteRange(ini.getAttribute('range')) : { start: 0, end: indexRange.start - 1 } },
    index: { url: base, range: indexRange },
    segments: null,
    pto: Number(attr(bases, 'presentationTimeOffset')) || 0,
    timescale: Number(attr(bases, 'timescale')) || 1,
  };
}

// Parse a manifest. Returns { live, encrypted, seconds, video: [...], audio: [...], files: [...], periods: [...] }.
// Each stream: { id, bw, width, height, codecs, init, segments, index, pto, timescale, lang, main, set }.
// A show is often split into several periods (ad breaks). All periods are kept, in order:
// periods[i] = { seconds, video: [...], audio: [...] }. The top-level video and audio lists come from the
// longest period (for the quality menu). seconds is the length of all periods together.
function parseMpd(text, mpdUrl) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const mpd = doc.documentElement;
  if (!mpd || mpd.localName !== 'MPD') throw new Error('i18n:errFormat');
  const mpdBase = baseOf(mpd, mpdUrl);
  const total = isoSeconds(mpd.getAttribute('mediaPresentationDuration'));

  const els = kids(mpd, 'Period');
  if (!els.length) throw new Error('i18n:errFormat');
  const out = { live: mpd.getAttribute('type') === 'dynamic', encrypted: false, seconds: 0, video: [], audio: [], files: [], periods: [] };
  els.forEach((el, i) => {
    const start = isoSeconds(el.getAttribute('start'));
    const next = els[i + 1] && els[i + 1].hasAttribute('start') ? isoSeconds(els[i + 1].getAttribute('start')) : total;
    const seconds = el.hasAttribute('duration') ? isoSeconds(el.getAttribute('duration')) : Math.max(0, next - start);
    out.periods.push(readPeriod(el, baseOf(el, mpdBase), seconds || (els.length === 1 ? total : 0), out));
  });
  out.periods = out.periods.filter((p) => p.video.length || p.audio.length);
  // A stream with no BaseURL at all points at the manifest itself: that one must stay visible.
  out.files = [...new Set(out.files)].filter((f) => f !== new URL(mpdUrl).href);
  out.seconds = out.periods.reduce((n, p) => n + p.seconds, 0) || total;
  const longest = out.periods.reduce((a, p) => (!a || p.seconds > a.seconds ? p : a), null);
  if (longest) { out.video = longest.video; out.audio = longest.audio; }
  return out;
}

// The video and audio streams of one period. Adds to out.files.
// Encrypted (DRM) streams are left out when the period has clear streams of the same kind.
// out.encrypted is set when a kind has only encrypted streams: then the video cannot be saved.
function readPeriod(el, periodBase, seconds, out) {
  const period = { seconds, video: [], audio: [] };
  kids(el, 'AdaptationSet').forEach((set, setIndex) => {
    const setBase = baseOf(set, periodBase);
    for (const rep of kids(set, 'Representation')) {
      const get = (name) => rep.getAttribute(name) || set.getAttribute(name) || '';
      const mime = get('mimeType');
      const type = set.getAttribute('contentType') || mime.split('/')[0] || (get('width') ? 'video' : get('audioSamplingRate') ? 'audio' : '');
      const kind = type === 'video' ? 'video' : type === 'audio' ? 'audio' : null;
      if (!kind) continue; // subtitles, thumbnail images
      const encrypted = kids(set, 'ContentProtection').length > 0 || kids(rep, 'ContentProtection').length > 0;
      const repBase = baseOf(rep, setBase);
      const seg = segmentsOf([el, set, rep], repBase, rep, seconds);
      // A whole file per stream (SegmentBase, or a BaseURL on the set or stream): the page loads it too.
      if ((seg && seg.index) || kid(rep, 'BaseURL') || kid(set, 'BaseURL')) out.files.push(repBase);
      if (!seg) continue;
      const role = kids(set, 'Role').map((r) => r.getAttribute('value'));
      period[kind].push({
        id: rep.getAttribute('id') || '',
        bw: Number(rep.getAttribute('bandwidth')) || 0,
        width: Number(get('width')) || 0,
        height: Number(get('height')) || 0,
        codecs: get('codecs'),
        mime,
        lang: set.getAttribute('lang') || '',
        main: role.includes('main'),
        set: setIndex,
        encrypted,
        ...seg,
      });
    }
  });
  for (const k of ['video', 'audio']) {
    const clear = period[k].filter((r) => !r.encrypted);
    if (clear.length) period[k] = clear;
    else if (period[k].length) out.encrypted = true;
    // WebM streams cannot go into MP4 here. Use them only when there is nothing else.
    const mp4 = period[k].filter((r) => !/webm/i.test(r.mime));
    if (mp4.length) period[k] = mp4;
    // H.264 first, then best bit rate: video[0] is the default download, and it must play everywhere.
    period[k].sort((a, b) => notH264(a.codecs) - notH264(b.codecs) || b.bw - a.bw);
  }
  return period;
}
// Segment byte ranges from a sidx box (SegmentBase). `buf` holds the bytes of index.range.
function sidxSegments(buf, url, indexRange) {
  const b = new Uint8Array(buf);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let p = 0;
  while (p + 8 <= b.length && String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]) !== 'sidx') p += dv.getUint32(p) || b.length;
  if (p + 8 > b.length) throw new Error('i18n:errFormat');
  const size = dv.getUint32(p);
  const version = b[p + 8];
  const timescale = dv.getUint32(p + 16);
  let o = p + 20;
  let first;
  if (version === 0) { first = dv.getUint32(o + 4); o += 8; } else { first = dv.getUint32(o + 8) * 4294967296 + dv.getUint32(o + 12); o += 16; }
  const count = dv.getUint16(o + 2);
  o += 4;
  // first_offset counts from the end of the sidx box.
  let start = indexRange.start + p + size + first;
  const segments = [];
  for (let i = 0; i < count; i++) {
    const ref = dv.getUint32(o);
    if (ref >>> 31) throw new Error('i18n:errFormat'); // nested index: not supported
    const length = ref & 0x7fffffff;
    segments.push({ url, range: { start, end: start + length - 1 }, seconds: dv.getUint32(o + 4) / timescale });
    start += length;
    o += 12;
  }
  return segments;
}

// Video codec name from a CODECS / codecs value, for the quality menu. '' for H.264, which every player plays,
// and for an unknown value. Other codecs (AV1, HEVC, VP9) do not play in some players (QuickTime, older PCs).
function videoCodec(codecs) {
  const c = (codecs || '').toLowerCase();
  if (/(^|,)\s*(avc1|avc3)/.test(c)) return '';
  if (/(^|,)\s*av01/.test(c)) return 'AV1';
  if (/(^|,)\s*(dvh1|dvhe|dav1)/.test(c)) return 'Dolby Vision';
  if (/(^|,)\s*(hvc1|hev1)/.test(c)) return 'HEVC';
  if (/(^|,)\s*(vp09|vp9|vp08|vp8)/.test(c)) return 'VP9';
  return '';
}
// True when the codecs value names a video codec that is not H.264.
const notH264 = (codecs) => videoCodec(codecs) !== '';
// True when the codecs value names sound that is not AAC (AC-3, E-AC-3, Opus): it cannot go into
// every MP4 player, and TS streams with it cannot be saved as MP4 here.
const notAac = (codecs) => /(^|,)\s*(ac-3|ec-3|ac-4|opus|flac|mp4a\.a[56])/i.test(codecs || '') && !/(^|,)\s*mp4a\.40/i.test(codecs || '');
// HLS variant order: H.264 first, then AAC sound, then best bit rate. The first one is the default download.
const variantOrder = (a, b) => notH264(a.codecs) - notH264(b.codecs) || notAac(a.codecs) - notAac(b.codecs) || b.bw - a.bw;

if (typeof module !== 'undefined') module.exports = { parseMpd, sidxSegments, isoSeconds, fillTemplate, videoCodec, notH264, notAac, variantOrder };
