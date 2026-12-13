// analyzer-server/server.ts
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";

// analyzer-server/lib/ratelimit.ts
function createRateLimiter(max, windowMs) {
  const hits = /* @__PURE__ */ new Map();
  return {
    allow(ip, now) {
      const recent = (hits.get(ip) ?? []).filter((stamp) => now - stamp < windowMs);
      if (recent.length >= max) {
        hits.set(ip, recent);
        return false;
      }
      recent.push(now);
      hits.set(ip, recent);
      return true;
    }
  };
}

// analyzer-server/lib/cache.ts
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
function connect(file) {
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS songs (
    id TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    created INTEGER NOT NULL
  )`);
  const read = db.prepare("SELECT payload FROM songs WHERE id = ?");
  const write = db.prepare("INSERT INTO songs (id, payload, created) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, created = excluded.created");
  const tally = db.prepare("SELECT COUNT(*) AS n FROM songs");
  return {
    get(id) {
      const row = read.get(id);
      return row?.payload ?? null;
    },
    put(id, payload) {
      write.run(id, payload, Date.now());
    },
    count() {
      const row = tally.get();
      return Number(row?.n ?? 0);
    }
  };
}
function openSongCache(file) {
  let inner = connect(file);
  function call(fn, fallback) {
    try {
      return fn(inner);
    } catch {
      try {
        inner = connect(file);
        return fn(inner);
      } catch {
        return fallback;
      }
    }
  }
  return {
    get: (id) => call((db) => db.get(id), null),
    put: (id, payload) => {
      call((db) => {
        db.put(id, payload);
        return true;
      }, false);
    },
    count: () => call((db) => db.count(), 0)
  };
}

// src/core/theory/pitch.ts
var SHARP_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
var FLAT_NAMES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];
function mod(n, m) {
  return (n % m + m) % m;
}
function spell(pc, flats) {
  const names = flats ? FLAT_NAMES : SHARP_NAMES;
  return names[mod(pc, 12)];
}
function preferFlats(tonic, mode) {
  const t = mod(tonic, 12);
  if (mode === "major") return [5, 10, 3, 8, 1, 6].includes(t);
  return [2, 7, 0, 5, 10, 3].includes(t);
}
var GUITAR_OPEN_MIDI = [40, 45, 50, 55, 59, 64];
var GUITAR_OPEN_PC = GUITAR_OPEN_MIDI.map((m) => mod(m, 12));

// src/core/theory/chords.ts
var DSP_QUALITIES = [
  "maj",
  "min",
  "7",
  "maj7",
  "m7",
  "sus2",
  "sus4",
  "dim",
  "aug",
  "5",
  "6",
  "m6",
  "add9",
  "9",
  "m9",
  "maj9",
  "7sus4"
];
var INTERVALS = {
  maj: [0, 4, 7],
  min: [0, 3, 7],
  "7": [0, 4, 7, 10],
  maj7: [0, 4, 7, 11],
  m7: [0, 3, 7, 10],
  sus2: [0, 2, 7],
  sus4: [0, 5, 7],
  dim: [0, 3, 6],
  aug: [0, 4, 8],
  "5": [0, 7],
  "6": [0, 4, 7, 9],
  m6: [0, 3, 7, 9],
  "9": [0, 2, 4, 7, 10],
  m9: [0, 2, 3, 7, 10],
  maj9: [0, 2, 4, 7, 11],
  add9: [0, 2, 4, 7],
  "7sus4": [0, 5, 7, 10]
};
var QUALITY_SUFFIX = {
  maj: "",
  min: "m",
  "7": "7",
  maj7: "maj7",
  m7: "m7",
  sus2: "sus2",
  sus4: "sus4",
  dim: "dim",
  aug: "aug",
  "5": "5",
  "6": "6",
  m6: "m6",
  "9": "9",
  m9: "m9",
  maj9: "maj9",
  add9: "add9",
  "7sus4": "7sus4"
};
function chordPitchClasses(chord) {
  const set = /* @__PURE__ */ new Set();
  for (const interval of INTERVALS[chord.quality]) set.add(mod(chord.root + interval, 12));
  if (chord.bass != null) set.add(mod(chord.bass, 12));
  return [...set];
}
function formatChord(chord, flats = false) {
  const root = spell(chord.root, flats);
  const suffix = QUALITY_SUFFIX[chord.quality];
  const bass = chord.bass != null && mod(chord.bass, 12) !== mod(chord.root, 12) ? `/${spell(chord.bass, flats)}` : "";
  return `${root}${suffix}${bass}`;
}

// analyzer-server/lib/schema.ts
var MAX_DURATION_SEC = Number(process.env.MAX_DURATION_SEC || 15 * 60);
function readUrlField(body) {
  if (!body || typeof body !== "object") return null;
  const url = body.url;
  return typeof url === "string" ? url : null;
}
function beatsFor(bpm, durationSec) {
  if (!(bpm > 0) || !(durationSec > 0)) return [];
  const step = 60 / bpm;
  const beats = [];
  for (let t = 0; t < durationSec - 0.01; t += step) beats.push(Math.round(t * 1e3) / 1e3);
  return beats;
}
function buildAnalyzeBody(media, meta, analysis, cached) {
  const flats = preferFlats(analysis.key.tonic, analysis.key.mode);
  return {
    id: media.id,
    platform: media.platform,
    videoId: media.videoId,
    title: meta.title,
    author: meta.author,
    durationSec: meta.durationSec,
    thumbnailUrl: meta.thumbnailUrl ?? media.thumbnailUrl,
    bpm: analysis.bpm,
    key: analysis.key,
    chords: analysis.events.map((event) => ({
      start: Math.round(event.start * 1e3) / 1e3,
      end: Math.round(event.end * 1e3) / 1e3,
      symbol: formatChord(event.chord, flats),
      root: event.chord.root,
      quality: event.chord.quality,
      ...event.chord.bass != null ? { bass: event.chord.bass } : {}
    })),
    beats: beatsFor(analysis.bpm, meta.durationSec),
    cached
  };
}
function corsHeaders(origin, allowed = process.env.ALLOWED_ORIGINS || "*") {
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400"
  };
  const list = allowed.split(",").map((item) => item.trim()).filter(Boolean);
  if (list.length === 0 || list.includes("*")) {
    headers["Access-Control-Allow-Origin"] = "*";
    return headers;
  }
  if (origin && list.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers.Vary = "Origin";
  }
  return headers;
}

// src/core/source/youtube.ts
var ID = "[A-Za-z0-9_-]{11}";
function parseYouTubeId(input) {
  const text = input.trim();
  if (!text || text.length > 400) return null;
  if (/^[A-Za-z0-9_-]{11}$/.test(text)) return text;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.replace(/^www\./, "").toLowerCase();
  const allowed = host === "youtu.be" || host === "youtube.com" || host.endsWith(".youtube.com") || host === "music.youtube.com" || host === "m.youtube.com";
  if (!allowed) return null;
  if (host === "youtu.be") {
    const id = url.pathname.split("/").filter(Boolean)[0] ?? "";
    return new RegExp(`^${ID}$`).test(id) ? id : null;
  }
  const query = url.searchParams.get("v");
  if (query && new RegExp(`^${ID}$`).test(query)) return query;
  const parts = url.pathname.split("/").filter(Boolean);
  const markers = ["embed", "shorts", "live", "v"];
  for (let i = 0; i < parts.length - 1; i++) {
    if (markers.includes(parts[i]) && new RegExp(`^${ID}$`).test(parts[i + 1])) return parts[i + 1];
  }
  return null;
}
function canonicalYouTubeUrl(videoId) {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

// src/core/source/mediaUrl.ts
var YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
function blockedIpv4(host) {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!v4) return host === "0.0.0.0" || host.startsWith("127.");
  const a = Number(v4[1]);
  const b = Number(v4[2]);
  if ([a, b, Number(v4[3]), Number(v4[4])].some((part) => part > 255)) return true;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}
function blockedHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host === "metadata.google.internal" || host === "metadata.internal") return true;
  if (blockedIpv4(host)) return true;
  if (!host.includes(":")) return false;
  if (host === "::" || host === "::1") return true;
  if (host.startsWith("fe80:") || host.startsWith("fe80")) return true;
  if (/^f[cd][0-9a-f]{0,2}:/.test(host)) return true;
  if (host.startsWith("::ffff:")) return blockedIpv4(host.slice("::ffff:".length));
  return false;
}
function asHttp(input) {
  const text = input.trim();
  if (!text || text.length > 500 || text.includes("\n")) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  if (blockedHost(url.hostname)) return null;
  return url;
}
function bare(url) {
  url.hash = "";
  return url.toString();
}
function canonicalizeMediaUrl(input) {
  const youtubeId = parseYouTubeId(input);
  if (youtubeId && YOUTUBE_ID.test(youtubeId)) {
    return {
      ok: true,
      media: {
        platform: "youtube",
        id: `youtube:${youtubeId}`,
        canonicalUrl: canonicalYouTubeUrl(youtubeId),
        videoId: youtubeId,
        thumbnailUrl: `https://i.ytimg.com/vi/${youtubeId}/hqdefault.jpg`
      }
    };
  }
  const url = asHttp(input);
  if (!url) return { ok: false, error: "That doesn't look like a public http(s) link." };
  const host = url.hostname.replace(/^www\./, "").toLowerCase();
  const vimeo = /^(?:player\.)?vimeo\.com$/.test(host) ? url.pathname.match(/\/(?:video\/)?(\d+)/) : null;
  if (vimeo) {
    const videoId = vimeo[1];
    return {
      ok: true,
      media: {
        platform: "vimeo",
        id: `vimeo:${videoId}`,
        canonicalUrl: `https://vimeo.com/${videoId}`,
        videoId,
        thumbnailUrl: null
      }
    };
  }
  if (host === "soundcloud.com" || host === "on.soundcloud.com" || host.endsWith(".soundcloud.com")) {
    url.search = "";
    const canonicalUrl2 = bare(url);
    return {
      ok: true,
      media: {
        platform: "soundcloud",
        id: `soundcloud:${url.pathname.replace(/\/+$/, "") || "/"}`,
        canonicalUrl: canonicalUrl2,
        videoId: null,
        thumbnailUrl: null
      }
    };
  }
  if (host === "bandcamp.com" || host.endsWith(".bandcamp.com")) {
    url.search = "";
    const canonicalUrl2 = bare(url);
    return {
      ok: true,
      media: {
        platform: "bandcamp",
        id: `bandcamp:${host}${url.pathname.replace(/\/+$/, "")}`,
        canonicalUrl: canonicalUrl2,
        videoId: null,
        thumbnailUrl: null
      }
    };
  }
  if (host === "tiktok.com" || host.endsWith(".tiktok.com")) {
    const clip = url.pathname.match(/\/video\/(\d+)/);
    url.search = "";
    return {
      ok: true,
      media: {
        platform: "tiktok",
        id: clip ? `tiktok:${clip[1]}` : `tiktok:${bare(url)}`,
        canonicalUrl: bare(url),
        videoId: clip?.[1] ?? null,
        thumbnailUrl: null
      }
    };
  }
  if (!host.includes(".")) return { ok: false, error: "That host isn't a public site." };
  url.hash = "";
  const canonicalUrl = url.toString();
  return {
    ok: true,
    media: {
      platform: "other",
      id: `url:${canonicalUrl}`,
      canonicalUrl,
      videoId: null,
      thumbnailUrl: null
    }
  };
}

// analyzer-server/lib/analyze.ts
async function handleAnalyze(body, ip, deps) {
  const url = readUrlField(body);
  if (!url) return { status: 400, json: { error: "Send { url }.", code: "bad_request" } };
  const parsed = canonicalizeMediaUrl(url);
  if (!parsed.ok) return { status: 400, json: { error: parsed.error, code: "bad_url" } };
  const hit = deps.cache.get(parsed.media.id);
  if (hit) {
    const stored = JSON.parse(hit);
    return { status: 200, json: { ...stored, cached: true } };
  }
  const now = deps.now ?? Date.now();
  if (!deps.allow(ip, now)) {
    return { status: 429, json: { error: "Too many new songs from this address. Try again in a few minutes.", code: "rate_limit" } };
  }
  try {
    const extracted = await deps.extract(parsed.media);
    const limit = deps.maxDurationSec ?? MAX_DURATION_SEC;
    if (extracted.durationSec > limit) {
      return { status: 413, json: { error: `That recording is longer than ${Math.round(limit / 60)} minutes.`, code: "too_long" } };
    }
    const payload = buildAnalyzeBody(parsed.media, extracted, extracted.analysis, false);
    deps.cache.put(parsed.media.id, JSON.stringify(payload));
    return { status: 200, json: payload };
  } catch (error) {
    const coded = error;
    const code = coded.code === "blocked" ? "blocked" : "extract_failed";
    const status = code === "blocked" ? 422 : 502;
    return { status, json: { error: coded.message || "Could not read audio from that link.", code } };
  }
}

// analyzer-server/extract.ts
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path2 from "node:path";

// src/core/dsp/fft.ts
function fft(re, im) {
  const n = re.length;
  if (im.length !== n || n < 2 || (n & n - 1) !== 0) {
    throw new Error("FFT length must be a power of two");
  }
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const aRe = re[i + j];
        const aIm = im[i + j];
        const bRe = re[i + j + half];
        const bIm = im[i + j + half];
        const vRe = bRe * wRe - bIm * wIm;
        const vIm = bRe * wIm + bIm * wRe;
        re[i + j] = aRe + vRe;
        im[i + j] = aIm + vIm;
        re[i + j + half] = aRe - vRe;
        im[i + j + half] = aIm - vIm;
        const nextRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nextRe;
      }
    }
  }
}
function hann(length) {
  const window = new Float32Array(length);
  if (length <= 1) {
    if (length === 1) window[0] = 1;
    return window;
  }
  for (let i = 0; i < length; i++) {
    window[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / (length - 1)));
  }
  return window;
}

// src/core/dsp/chroma.ts
function chromaFromMagnitudes(magnitudes, binHz, minHz = 45, maxHz = 4200, cents = 0) {
  const chroma = new Float64Array(12);
  const bins = magnitudes.length;
  for (let i = 1; i < bins; i++) {
    const freq = i * binHz;
    if (freq < minHz || freq > maxHz) continue;
    const mag = magnitudes[i];
    if (mag <= 1e-8) continue;
    const midi = 69 + 12 * Math.log2(freq / 440) - cents / 100;
    const nearest = Math.round(midi);
    const distance = Math.abs(midi - nearest);
    if (distance > 0.5) continue;
    const weight = Math.cos(distance * Math.PI) ** 2;
    chroma[mod(nearest, 12)] += mag * weight;
  }
  return chroma;
}
function tuningAlignment(magnitudes, binHz, cents) {
  let score = 0;
  for (let i = 1; i < magnitudes.length; i++) {
    const freq = i * binHz;
    if (freq < 70 || freq > 4200) continue;
    const mag = magnitudes[i];
    if (mag <= 1e-8) continue;
    const midi = 69 + 12 * Math.log2(freq / 440) - cents / 100;
    const distance = Math.abs(midi - Math.round(midi));
    score += mag * Math.cos(Math.min(distance, 0.5) * Math.PI) ** 2;
  }
  return score;
}
function tuningCentsFromMagnitudes(magnitudes, binHz) {
  let bestCents = 0;
  let best = -Infinity;
  for (let cents = -50; cents <= 50; cents += 1) {
    const score = tuningAlignment(magnitudes, binHz, cents);
    if (score > best) {
      best = score;
      bestCents = cents;
    }
  }
  return bestCents;
}
function normalizeL1(vector) {
  let sum = 0;
  for (let i = 0; i < vector.length; i++) sum += vector[i];
  if (sum <= 1e-12) return vector;
  const out = new Float64Array(vector.length);
  for (let i = 0; i < vector.length; i++) out[i] = vector[i] / sum;
  return out;
}
function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-12);
}
function argmax(vector) {
  let best = 0;
  for (let i = 1; i < vector.length; i++) if (vector[i] > vector[best]) best = i;
  return best;
}
function downsample(input, fromRate, toRate) {
  if (fromRate <= toRate + 1) return input;
  const ratio = fromRate / toRate;
  const length = Math.floor(input.length / ratio);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j];
    out[i] = sum / (end - start);
  }
  return out;
}
function waveformPeaks(samples, buckets) {
  const peaks = new Array(buckets).fill(0);
  if (!samples.length || buckets <= 0) return peaks;
  const size = samples.length / buckets;
  let global = 1e-6;
  for (let i = 0; i < buckets; i++) {
    const start = Math.floor(i * size);
    const end = Math.min(samples.length, Math.max(start + 1, Math.floor((i + 1) * size)));
    let max = 0;
    for (let j = start; j < end; j++) {
      const value = Math.abs(samples[j]);
      if (value > max) max = value;
    }
    peaks[i] = max;
    if (max > global) global = max;
  }
  for (let i = 0; i < buckets; i++) peaks[i] /= global;
  return peaks;
}

// src/core/dsp/tempo.ts
function estimateBpm(samples, sampleRate) {
  if (samples.length < sampleRate) return 0;
  const hop = 256;
  const frames = Math.floor(samples.length / hop);
  const flux = new Float32Array(frames);
  let prev = 0;
  for (let i = 0; i < frames; i++) {
    let energy = 0;
    const start = i * hop;
    for (let j = 0; j < hop; j++) energy += Math.abs(samples[start + j]);
    const value = energy / hop;
    const diff = value - prev;
    flux[i] = diff > 0 ? diff : 0;
    prev = value;
  }
  let maxFlux = 0;
  for (let i = 0; i < frames; i++) if (flux[i] > maxFlux) maxFlux = flux[i];
  if (maxFlux < 1e-5) return 0;
  const gate = maxFlux * 0.5;
  let onsets = 0;
  for (let i = 0; i < frames; i++) {
    if (flux[i] < gate) flux[i] = 0;
    else onsets += 1;
  }
  if (onsets < 4) return 0;
  let mean = 0;
  for (let i = 0; i < frames; i++) mean += flux[i];
  mean /= frames;
  if (mean < 1e-6) return 0;
  for (let i = 0; i < frames; i++) flux[i] -= mean;
  const minBpm = 60;
  const maxBpm = 180;
  const minLag = Math.max(1, Math.round(60 / maxBpm * sampleRate / hop));
  const maxLag = Math.min(frames - 2, Math.round(60 / minBpm * sampleRate / hop));
  if (maxLag <= minLag) return 0;
  let bestLag = minLag;
  let best = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let corr = 0;
    for (let i = 0; i + lag < frames; i++) corr += flux[i] * flux[i + lag];
    const bpm2 = 60 * sampleRate / (lag * hop);
    const prior = bpm2 >= 84 && bpm2 <= 148 ? 1.08 : 1;
    const score = corr * prior;
    if (score > best) {
      best = score;
      bestLag = lag;
    }
  }
  const bpm = 60 * sampleRate / (bestLag * hop);
  return Math.round(bpm * 10) / 10;
}

// src/core/theory/transpose.ts
function formatKey(key) {
  const flats = preferFlats(key.tonic, key.mode);
  const name = spell(key.tonic, flats);
  return key.mode === "major" ? `${name} major` : `${name} minor`;
}

// src/core/dsp/key.ts
var MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
var MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
function pearson(a, b) {
  const n = a.length;
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < n; i++) {
    meanA += a[i];
    meanB += b[i];
  }
  meanA /= n;
  meanB /= n;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  if (denA < 1e-12 || denB < 1e-12) return 0;
  return num / Math.sqrt(denA * denB);
}
function estimateKey(chroma) {
  let best = 0;
  let second = 0;
  let tonic = 0;
  let mode = "major";
  const profiles = [
    { mode: "major", weights: MAJOR },
    { mode: "minor", weights: MINOR }
  ];
  for (const profile of profiles) {
    for (let t = 0; t < 12; t++) {
      const rotated = new Array(12);
      for (let degree = 0; degree < 12; degree++) rotated[degree] = chroma[(t + degree) % 12] ?? 0;
      const score = pearson(rotated, profile.weights);
      if (score > best) {
        second = best;
        best = score;
        tonic = t;
        mode = profile.mode;
      } else if (score > second) second = score;
    }
  }
  const key = { tonic, mode };
  const confidence = Math.max(0, Math.min(1, (best - second) / 0.35));
  return { ...key, confidence, label: formatKey(key) };
}

// src/core/dsp/recognize.ts
var WINDOW = 8192;
var HOP = 2048;
var ANALYSIS_RATE = 22050;
var COMPLEXITY = {
  maj: 0,
  min: 0,
  "5": 0.01,
  sus2: 0.012,
  sus4: 0.012,
  dim: 0.015,
  aug: 0.015,
  "6": 0.035,
  m6: 0.035,
  add9: 0.04,
  "7": 0.04,
  maj7: 0.045,
  m7: 0.04,
  "7sus4": 0.045,
  "9": 0.06,
  m9: 0.06,
  maj9: 0.06
};
var TEMPLATES = [];
for (let root = 0; root < 12; root++) {
  for (const quality of DSP_QUALITIES) {
    const template = new Float64Array(12);
    for (const interval of INTERVALS[quality]) template[mod(root + interval, 12)] = 1;
    TEMPLATES.push(template);
  }
}
var STATE_COUNT = TEMPLATES.length;
var LOG_TRANS = buildTransitions();
function decodeState(index) {
  const qCount = DSP_QUALITIES.length;
  return { root: Math.floor(index / qCount), quality: DSP_QUALITIES[index % qCount] };
}
function buildTransitions() {
  const weights = new Float64Array(STATE_COUNT * STATE_COUNT);
  for (let i = 0; i < STATE_COUNT; i++) {
    let sum = 0;
    const from = decodeState(i);
    for (let j = 0; j < STATE_COUNT; j++) {
      const to = decodeState(j);
      let weight;
      if (i === j) weight = 14;
      else if (from.root === to.root) weight = 2.2;
      else {
        const interval = mod(to.root - from.root, 12);
        if (interval === 5 || interval === 7) weight = 3.4;
        else if (interval === 2 || interval === 9 || interval === 10) weight = 1.3;
        else weight = 0.45;
      }
      weights[i * STATE_COUNT + j] = weight;
      sum += weight;
    }
    for (let j = 0; j < STATE_COUNT; j++) {
      weights[i * STATE_COUNT + j] = Math.log(weights[i * STATE_COUNT + j] / sum);
    }
  }
  return weights;
}
function penalizedCosine(chroma, state) {
  return cosine(chroma, TEMPLATES[state]) - COMPLEXITY[decodeState(state).quality];
}
function classifyChroma(chroma) {
  let best = 0;
  let bestScore = -Infinity;
  let second = -Infinity;
  for (let i = 0; i < TEMPLATES.length; i++) {
    const score = penalizedCosine(chroma, i);
    if (score > bestScore) {
      second = bestScore;
      bestScore = score;
      best = i;
    } else if (score > second) second = score;
  }
  const decoded = decodeState(best);
  return {
    root: decoded.root,
    quality: decoded.quality,
    confidence: Math.max(0, bestScore - Math.max(0, second))
  };
}
function viterbi(emissions) {
  const frames = emissions.length;
  if (!frames) return [];
  const states = emissions[0].length;
  const dp = [new Float64Array(states)];
  const back = [];
  const uniform = Math.log(1 / states);
  for (let s = 0; s < states; s++) dp[0][s] = uniform + emissions[0][s];
  for (let t = 1; t < frames; t++) {
    const row = new Float64Array(states);
    const bt = new Int16Array(states);
    const prev = dp[t - 1];
    for (let j = 0; j < states; j++) {
      let best = -Infinity;
      let arg = 0;
      for (let i = 0; i < states; i++) {
        const score = prev[i] + LOG_TRANS[i * STATE_COUNT + j];
        if (score > best) {
          best = score;
          arg = i;
        }
      }
      row[j] = best + emissions[t][j];
      bt[j] = arg;
    }
    dp.push(row);
    back.push(bt);
  }
  const path3 = new Array(frames);
  let state = 0;
  const last = dp[frames - 1];
  for (let s = 1; s < states; s++) if (last[s] > last[state]) state = s;
  path3[frames - 1] = state;
  for (let t = frames - 1; t > 0; t--) {
    state = back[t - 1][state];
    path3[t - 1] = state;
  }
  return path3;
}
function prepare(samples, sampleRate) {
  const down = downsample(samples, sampleRate, ANALYSIS_RATE);
  const rate = sampleRate > ANALYSIS_RATE + 1 ? ANALYSIS_RATE : sampleRate;
  return { samples: down, sampleRate: rate, duration: samples.length / sampleRate };
}
function estimateTuningCents(samples, sampleRate) {
  const size = WINDOW;
  if (samples.length < size) return 0;
  const window = hann(size);
  const re = new Float32Array(size);
  const im = new Float32Array(size);
  const mags = new Float32Array((size >> 1) + 1);
  const starts = [0, Math.floor(samples.length / 3), Math.floor(samples.length * 2 / 3)].filter((start) => start + size <= samples.length);
  for (const start of starts) {
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < size; i++) re[i] = samples[start + i] * window[i];
    fft(re, im);
    for (let i = 0; i < mags.length; i++) mags[i] += Math.hypot(re[i], im[i]);
  }
  return tuningCentsFromMagnitudes(mags, sampleRate / size);
}
function analyzeFrames(samples, sampleRate, cents) {
  const window = hann(WINDOW);
  const re = new Float32Array(WINDOW);
  const im = new Float32Array(WINDOW);
  const frames = [];
  const mean = new Float64Array(12);
  let meanWeight = 0;
  const binHz = sampleRate / WINDOW;
  if (samples.length < WINDOW) return { frames, meanChroma: mean };
  for (let start = 0; start + WINDOW <= samples.length; start += HOP) {
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < WINDOW; i++) re[i] = samples[start + i] * window[i];
    fft(re, im);
    const bins = (WINDOW >> 1) + 1;
    const mag = new Float32Array(bins);
    for (let i = 0; i < bins; i++) mag[i] = Math.hypot(re[i], im[i]);
    const chroma = chromaFromMagnitudes(mag, binHz, 70, 4200, cents);
    const bass = chromaFromMagnitudes(mag, binHz, 55, 220, cents);
    let energy = 0;
    for (let i = 0; i < 12; i++) energy += chroma[i];
    if (energy < 1e-4) continue;
    const normal = normalizeL1(chroma);
    for (let i = 0; i < 12; i++) mean[i] += normal[i];
    meanWeight += 1;
    let bassEnergy = 0;
    for (let i = 0; i < 12; i++) bassEnergy += bass[i];
    const bassPc = argmax(bass);
    const bassMean = bassEnergy / 12;
    const bassReliable = bassEnergy > 1e-4 && bass[bassPc] > bassMean * 2.4;
    const emissions2 = new Array(STATE_COUNT);
    for (let s = 0; s < STATE_COUNT; s++) emissions2[s] = Math.log(Math.max(1e-4, penalizedCosine(normal, s)));
    if (bassReliable) {
      let best = -Infinity;
      for (let s = 0; s < STATE_COUNT; s++) if (emissions2[s] > best) best = emissions2[s];
      for (let s = 0; s < STATE_COUNT; s++) {
        if (emissions2[s] >= best - 0.04 && decodeState(s).root === bassPc) emissions2[s] += 0.3;
      }
    }
    const scored = classifyChroma(normal);
    frames.push({
      time: (start + WINDOW / 2) / sampleRate,
      root: scored.root,
      quality: scored.quality,
      confidence: scored.confidence,
      bassPc,
      bassReliable,
      ...{ emissions: emissions2 }
    });
    void emissions2;
  }
  if (meanWeight > 0) {
    for (let i = 0; i < 12; i++) mean[i] /= meanWeight;
  }
  if (!frames.length) return { frames, meanChroma: mean };
  const emissions = frames.map((frame) => frame.emissions);
  const path3 = viterbi(emissions);
  for (let i = 0; i < frames.length; i++) {
    const decoded = decodeState(path3[i]);
    frames[i].root = decoded.root;
    frames[i].quality = decoded.quality;
  }
  return { frames, meanChroma: mean };
}
function framesToEvents(frames, duration) {
  if (!frames.length) return [];
  const runs = [];
  let current = {
    root: frames[0].root,
    quality: frames[0].quality,
    start: 0,
    end: frames[0].time,
    frames: [frames[0]]
  };
  for (let i = 1; i < frames.length; i++) {
    const frame = frames[i];
    if (frame.root === current.root && frame.quality === current.quality) {
      current.end = frame.time;
      current.frames.push(frame);
    } else {
      current.end = frame.time;
      runs.push(current);
      current = { root: frame.root, quality: frame.quality, start: frame.time, end: frame.time, frames: [frame] };
    }
  }
  current.end = duration;
  runs.push(current);
  if (runs.length) runs[0].start = 0;
  const minDur = 0.2;
  const merged = [];
  for (const run2 of runs) {
    if (merged.length && run2.end - run2.start < minDur) {
      const prev = merged[merged.length - 1];
      prev.end = run2.end;
      prev.frames.push(...run2.frames);
      continue;
    }
    merged.push({ ...run2, frames: run2.frames.slice() });
  }
  return merged.map((run2) => {
    const bass = slashBass(run2.frames, run2.root, run2.quality);
    const chord = bass == null ? { root: run2.root, quality: run2.quality } : { root: run2.root, quality: run2.quality, bass };
    return {
      id: `${run2.start.toFixed(3)}-${formatChord(chord)}`,
      chord,
      start: run2.start,
      end: Math.max(run2.end, run2.start + 0.05)
    };
  });
}
function slashBass(frames, root, quality) {
  const hist = new Float64Array(12);
  let total = 0;
  for (const frame of frames) {
    if (!frame.bassReliable) continue;
    hist[frame.bassPc] += 1;
    total += 1;
  }
  if (total < 2) return void 0;
  const best = argmax(hist);
  if (best === root) return void 0;
  if (hist[best] / total < 0.62) return void 0;
  const tones = chordPitchClasses({ root, quality });
  if (!tones.includes(best)) return void 0;
  return best;
}
function recognizeChords(samples, sampleRate) {
  const prepared = prepare(samples, sampleRate);
  const duration = prepared.duration;
  const silent = isSilent(prepared.samples);
  const peaks = waveformPeaks(samples, Math.min(420, Math.max(80, Math.round(duration * 8))));
  if (silent || prepared.samples.length < WINDOW) {
    const key2 = estimateKey(new Float64Array(12));
    return { events: [], key: key2, bpm: 0, duration, peaks, sampleRate };
  }
  const tuningCents = estimateTuningCents(prepared.samples, prepared.sampleRate);
  const { frames, meanChroma } = analyzeFrames(prepared.samples, prepared.sampleRate, tuningCents);
  const events = framesToEvents(frames, duration);
  const key = estimateKey(meanChroma);
  const bpm = estimateBpm(prepared.samples, prepared.sampleRate);
  return { events, key, bpm, duration, peaks, sampleRate };
}
function isSilent(samples) {
  let energy = 0;
  const step = Math.max(1, Math.floor(samples.length / 8e3));
  for (let i = 0; i < samples.length; i += step) energy += samples[i] * samples[i];
  return energy < 1e-6;
}

// analyzer-server/lib/wav.ts
function readWavPcm(bytes) {
  if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Extractor did not return a WAV file.");
  }
  let offset = 12;
  let sampleRate = 22050;
  let channels = 1;
  let bits = 16;
  let data = null;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (id === "fmt ") {
      channels = bytes.readUInt16LE(start + 2);
      sampleRate = bytes.readUInt32LE(start + 4);
      bits = bytes.readUInt16LE(start + 14);
    } else if (id === "data") {
      data = bytes.subarray(start, start + size);
      break;
    }
    offset = start + size + size % 2;
  }
  if (!data) throw new Error("WAV is missing audio data.");
  if (bits !== 16) throw new Error(`Unsupported WAV bit depth ${bits}.`);
  const frameBytes = channels * 2;
  const frames = Math.floor(data.length / frameBytes);
  const samples = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += data.readInt16LE(i * frameBytes + c * 2);
    samples[i] = sum / channels / 32768;
  }
  return { samples, sampleRate };
}

// analyzer-server/extract.ts
function run(command, args, timeoutMs, cwd) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > 2e6) stdout = stdout.slice(-5e5);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}
function blockedMessage(stderr) {
  return /sign in|confirm you.?re not a bot|403|unavailable|private video|blocked/i.test(stderr);
}
var YOUTUBE_PLAYER_CLIENTS = ["web_safari", "mweb", "tv"];
function playerClientsFor(platform) {
  return platform === "youtube" ? [...YOUTUBE_PLAYER_CLIENTS] : [null];
}
function ytdlpCommandArgs(url, client, flags) {
  const args = ["--js-runtimes", "node", ...flags];
  if (client) args.push("--extractor-args", `youtube:player_client=${client}`);
  args.push("--", url);
  return args;
}
async function firstSuccess(dir, url, clients, flags, timeoutMs) {
  let last = { code: -1, stdout: "", stderr: "" };
  let lastClient = null;
  for (const client of clients) {
    lastClient = client;
    last = await run("yt-dlp", ytdlpCommandArgs(url, client, flags), timeoutMs, dir);
    if (last.code === 0) return { result: last, client };
    console.warn("yt-dlp failed", JSON.stringify({ client, code: last.code, stderr: String(last.stderr).slice(-500) }));
  }
  return { result: last, client: lastClient };
}
async function extractSong(media) {
  const dir = await mkdtemp(path2.join(tmpdir(), "chordline-"));
  try {
    const clients = playerClientsFor(media.platform);
    const metaAttempt = await firstSuccess(dir, media.canonicalUrl, clients, ["-J", "--no-playlist", "--no-warnings"], 4e4);
    const meta = metaAttempt.result;
    if (meta.code !== 0) {
      const error = new Error(blockedMessage(meta.stderr) ? "That host blocked the download from this server. YouTube often does this for datacenter addresses. The video can still play in the embed." : "Could not read that link.");
      error.code = blockedMessage(meta.stderr) ? "blocked" : "extract_failed";
      throw error;
    }
    const info = JSON.parse(meta.stdout);
    const durationSec = Number(info.duration ?? 0);
    if (durationSec > MAX_DURATION_SEC) {
      const error = new Error(`That recording is longer than ${Math.round(MAX_DURATION_SEC / 60)} minutes.`);
      error.code = "too_long";
      throw error;
    }
    const downloadClients = metaAttempt.client ? [metaAttempt.client, ...clients.filter((client) => client !== metaAttempt.client)] : clients;
    const downloadAttempt = await firstSuccess(
      dir,
      media.canonicalUrl,
      downloadClients,
      ["--no-playlist", "--no-warnings", "--no-progress", "-f", "ba/b", "-o", "audio.%(ext)s"],
      9e4
    );
    const downloaded = downloadAttempt.result;
    if (downloaded.code !== 0) {
      const error = new Error(blockedMessage(downloaded.stderr) ? "That host blocked the audio download from this server. YouTube often does this for datacenter addresses. The video can still play in the embed." : "Could not download audio from that link.");
      error.code = blockedMessage(downloaded.stderr) ? "blocked" : "extract_failed";
      throw error;
    }
    const source = (await readdir(dir)).find((file) => file.startsWith("audio."));
    if (!source) {
      const error = new Error("The download did not include an audio file.");
      error.code = "extract_failed";
      throw error;
    }
    const wavPath = path2.join(dir, "song.wav");
    const encoded = await run("ffmpeg", ["-y", "-i", path2.join(dir, source), "-t", String(MAX_DURATION_SEC), "-ac", "1", "-ar", "22050", "-c:a", "pcm_s16le", wavPath], 6e4, dir);
    if (encoded.code !== 0) {
      const error = new Error("Audio was downloaded but could not be decoded.");
      error.code = "extract_failed";
      throw error;
    }
    const wav = await readFile(wavPath);
    const pcm = readWavPcm(wav);
    const analysis = recognizeChords(pcm.samples, pcm.sampleRate);
    return {
      title: info.title || media.platform,
      author: info.uploader || info.channel || "",
      durationSec: durationSec || analysis.duration,
      thumbnailUrl: info.thumbnail || media.thumbnailUrl,
      analysis: { bpm: analysis.bpm, duration: analysis.duration, key: analysis.key, events: analysis.events }
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// analyzer-server/server.ts
function listenPort() {
  const parsed = Number(process.env.PORT);
  if (Number.isFinite(parsed) && parsed > 0 && parsed < 65536) return parsed;
  return 1e4;
}
var port = listenPort();
var cacheFile = process.env.ANALYZER_CACHE || "/tmp/chordline.sqlite";
var cache = openSongCache(cacheFile);
var limiter = createRateLimiter(Number(process.env.RATE_LIMIT_MAX || 8), Number(process.env.RATE_LIMIT_WINDOW_MS || 10 * 60 * 1e3));
function ytdlpVersion() {
  const result = spawnSync("yt-dlp", ["--version"], { encoding: "utf8" });
  return (result.stdout || "").trim() || "missing";
}
async function potStatus() {
  try {
    const response = await fetch("http://127.0.0.1:4416/ping", { signal: AbortSignal.timeout(800) });
    return response.ok ? "up" : "down";
  } catch {
    return "down";
  }
}
function clientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const first = raw?.split(",")[0]?.trim();
  return first || req.socket.remoteAddress || "unknown";
}
function send(res, status, json, origin) {
  const body = JSON.stringify(json);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...corsHeaders(origin)
  });
  res.end(body);
}
async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 2e4) throw new Error("Request is too large.");
    chunks.push(buffer);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
var server = createServer(async (req, res) => {
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : void 0;
  const url = new URL(req.url || "/", "http://localhost");
  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders(origin));
    res.end();
    return;
  }
  try {
    if (req.method === "GET" && url.pathname === "/health") {
      send(res, 200, { ok: true, ytdlp: ytdlpVersion(), pot: await potStatus(), cachedSongs: cache.count() }, origin);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/analyze") {
      const body = await readJson(req);
      const result = await handleAnalyze(body, clientIp(req), {
        cache,
        extract: extractSong,
        allow: (ip, now) => limiter.allow(ip, now)
      });
      send(res, result.status, result.json, origin);
      return;
    }
    send(res, 404, { error: "Not found." }, origin);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Server error.";
    send(res, 400, { error: message, code: "bad_request" }, origin);
  }
});
server.listen(port, "0.0.0.0", () => {
  console.log(`Chordline analyzer listening on ${port}`);
});
