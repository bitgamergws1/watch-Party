const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { S3Client, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');
const { WebSocketServer } = require('ws');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegPath = require('ffmpeg-static');
const ffprobePath = require('ffprobe-static').path;

ffmpeg.setFfmpegPath(ffmpegPath);
ffmpeg.setFfprobePath(ffprobePath);

const app = express();
const PORT = process.env.PORT || 3000;

// DATA_DIR is where everything the app writes lives: uploaded/converted movies,
// chat media, the emoji cache. It defaults to this folder, but on a host like
// Render (whose disk is wiped on every restart unless you attach a paid
// Persistent Disk) you can point it at that disk's mount path instead, e.g.
// DATA_DIR=/var/data, so movies and settings survive restarts.
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : __dirname;
fs.mkdirSync(DATA_DIR, { recursive: true });
const VIDEOS_DIR = path.join(DATA_DIR, 'public', 'videos');
const CONVERTED_DIR = path.join(VIDEOS_DIR, 'converted');
const HLS_ROOT = path.join(VIDEOS_DIR, 'hls');
fs.mkdirSync(CONVERTED_DIR, { recursive: true });
fs.mkdirSync(HLS_ROOT, { recursive: true });

app.use(express.static(path.join(__dirname, 'public')));
// Movies live under DATA_DIR, not necessarily inside ./public, so they get
// their own static route at the same /videos/... URLs either way.
app.use('/videos', express.static(VIDEOS_DIR));
require('./r2-movie')(app, VIDEOS_DIR);

// ---------- Animated emoji (Google Noto Animated Emoji, CC BY 4.0) ----------
//
// The chat uses the animated 3D-style emoji instead of each phone's own
// flat glyphs. They're fetched from Google's CDN the first time they're
// needed, cached in ./emoji-cache, and served from our own origin from then
// on (fast, works without the CDN, no third-party requests from the
// browser). Only the codes in EMOJI_CODES can be requested, so this can't be
// used as a general-purpose proxy. If an emoji can't be fetched the page
// simply shows the normal emoji character instead.

const EMOJI_DIR = path.join(DATA_DIR, 'emoji-cache');
const EMOJI_CDN = (process.env.EMOJI_CDN || 'https://fonts.gstatic.com/s/e/notoemoji/latest').replace(/\/$/, '');
const EMOJI_CODES = new Set([
  '1f602', '2764_fe0f', '1f62e', '1f44d', '1f525', '1f62d', '1f37f', '1f480', '1f389', '1f44f', '1f622', '1f64f',
]);
const EMOJI_FORMATS = [['webp', 'image/webp'], ['gif', 'image/gif']];
const emojiInflight = new Map();
const emojiMissAt = new Map(); // code -> time of last failed fetch (retry after 10 min)
fs.mkdirSync(EMOJI_DIR, { recursive: true });

const looksLikeImage = (buf, ext) => (ext === 'webp'
  ? buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP'
  : buf.length > 6 && buf.toString('latin1', 0, 3) === 'GIF');

function cachedEmoji(code) {
  for (const [ext, mime] of EMOJI_FORMATS) {
    const file = path.join(EMOJI_DIR, `${code}.${ext}`);
    if (fs.existsSync(file)) return { file, mime };
  }
  return null;
}

async function fetchEmoji(code) {
  for (const [ext, mime] of EMOJI_FORMATS) {
    try {
      const r = await fetch(`${EMOJI_CDN}/${code}/512.${ext}`, { signal: AbortSignal.timeout(10000) });
      if (!r.ok) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      if (!looksLikeImage(buf, ext) || buf.length > 3 * 1024 * 1024) continue; // never cache anything that isn't the image we asked for
      const file = path.join(EMOJI_DIR, `${code}.${ext}`);
      fs.writeFileSync(`${file}.part`, buf);
      fs.renameSync(`${file}.part`, file);
      return { file, mime };
    } catch {}
  }
  return null;
}

function getEmoji(code) {
  const hit = cachedEmoji(code);
  if (hit) return Promise.resolve(hit);
  if (Date.now() - (emojiMissAt.get(code) || 0) < 10 * 60 * 1000) return Promise.resolve(null);
  if (!emojiInflight.has(code)) {
    emojiInflight.set(code, fetchEmoji(code).then((found) => {
      if (!found) emojiMissAt.set(code, Date.now());
      emojiInflight.delete(code);
      return found;
    }));
  }
  return emojiInflight.get(code);
}

app.get('/emoji/:code', async (req, res) => {
  if (!EMOJI_CODES.has(req.params.code)) return res.sendStatus(404);
  const found = await getEmoji(req.params.code);
  if (!found) return res.sendStatus(404);
  res.set({ 'Content-Type': found.mime, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
  res.sendFile(found.file, { dotfiles: 'allow', cacheControl: false });
});

// warm the cache in the background so the first person to open the chat doesn't wait
setTimeout(async () => { for (const code of EMOJI_CODES) await getEmoji(code); }, 1500).unref();

// ---------- Auto-converter: makes sure whatever file is loaded can actually play in a browser ----------

const BROWSER_VIDEO_CODECS = new Set(['h264', 'vp8', 'vp9']);
const BROWSER_AUDIO_CODECS = new Set(['aac', 'mp3', 'opus', 'vorbis']);
const BROWSER_EXTENSIONS = new Set(['.mp4', '.webm', '.m4v']);

const jobs = new Map(); // filename -> { status: 'converting'|'ready'|'error', progress, url, error }

function probe(filePath) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(filePath, (err, data) => (err ? reject(err) : resolve(data)));
  });
}

function timemarkToSeconds(timemark) {
  const parts = timemark.split(':').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return 0;
  return parts[0] * 3600 + parts[1] * 60 + parts[2];
}

// Plain stream-copy remux: just repackages the existing bytes into an MP4
// box, no re-encoding at all, so it finishes in a couple of seconds
// regardless of file length. mapArgs controls which streams get pulled in;
// videoArgs/audioArgs are usually '-c:v copy' / '-c:a copy' but can be a
// cheap audio-only re-encode when just the audio codec is the problem.
function runRemux(originalPath, convertedPath, mapArgs, videoArgs, audioArgs) {
  return new Promise((resolve) => {
    ffmpeg(originalPath)
      .outputOptions([...mapArgs, ...videoArgs, ...audioArgs, '-movflags', '+faststart'])
      .on('end', () => resolve(true))
      .on('error', () => resolve(false))
      .save(convertedPath);
  });
}

// Fast path for turning a file into a browser-playable MP4. Tries the
// cheapest option that could possibly work before ever touching the slow
// full re-encode:
//   1. Full stream copy (every stream, untouched) - works whenever the
//      video+audio codecs are already browser-friendly and there's
//      nothing else in the container blocking a plain remux.
//   2. Stream copy, but only the first video + first audio track - this is
//      what fixes the vast majority of "remux failed" cases, since MP4
//      can't hold most MKV subtitle formats (ASS/SRT/PGS) or attachment
//      streams (fonts); dropping them keeps it just as fast, no re-encode.
//   3. Video copy + audio re-encode - for the case where the video codec
//      is already fine but the audio isn't (e.g. DTS/AC3 in an MKV rip).
//      Audio encoding is cheap, so this is still fast even though it's not
//      a pure remux.
// Returns true if one of these worked, false if a genuine re-encode of the
// video is unavoidable.
async function tryFastRemux(originalPath, convertedPath, videoOk, audioOk) {
  if (videoOk && audioOk) {
    if (await runRemux(originalPath, convertedPath, ['-map', '0'], ['-c:v', 'copy'], ['-c:a', 'copy'])) return true;
    if (await runRemux(originalPath, convertedPath, ['-map', '0:v:0', '-map', '0:a?'], ['-c:v', 'copy'], ['-c:a', 'copy'])) return true;
    return false;
  }
  if (videoOk && !audioOk) {
    return runRemux(originalPath, convertedPath, ['-map', '0:v:0', '-map', '0:a?'], ['-c:v', 'copy'], ['-c:a', 'aac', '-b:a', '192k']);
  }
  return false; // video itself needs re-encoding (e.g. HEVC, VP9 10-bit) - no fast option exists
}

// Encodes to HLS (segments + a playlist) so the browser can start playing
// as soon as the first few seconds exist, instead of waiting for the whole
// file to finish converting. job.status goes converting -> streaming (now
// playable, still encoding more in the background) -> ready (fully done).
function runHLSConversion(filename, originalPath, hlsDir, playlistPath, playlistUrl, videoOk, duration) {
  const audioArgs = ['-c:a', 'aac', '-b:a', '192k', '-ac', '2'];
  const videoArgs = videoOk
    ? ['-c:v', 'copy']
    : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'];

  let started = false;
  const onProgress = (p) => {
    const job = jobs.get(filename);
    if (!job) return;
    if (!started) {
      started = true;
      job.status = 'streaming';
      job.url = playlistUrl;
    }
    if (duration > 0 && p.timemark) {
      job.progress = Math.min(99, Math.round((timemarkToSeconds(p.timemark) / duration) * 100));
    }
  };

  const onDone = () => jobs.set(filename, { status: 'ready', progress: 100, url: playlistUrl });

  ffmpeg(originalPath)
    .outputOptions([
      // Only take the first video + first audio stream. Without this,
      // ffmpeg auto-includes any embedded subtitle track and the HLS muxer
      // spins up a *second* WebVTT playlist alongside the video one — that
      // extra, unrelated playlist is what was causing the stalls/hiccups.
      '-map', '0:v:0',
      '-map', '0:a:0',
      '-sn',
      ...videoArgs,
      ...audioArgs,
      '-hls_time', '6',
      '-hls_list_size', '0',
      '-hls_playlist_type', 'event',
      '-hls_flags', 'independent_segments',
      '-hls_segment_type', 'mpegts',
      '-hls_segment_filename', path.join(hlsDir, 'seg%05d.ts'),
      '-f', 'hls',
    ])
    .on('progress', onProgress)
    .on('end', onDone)
    .on('error', (err) => jobs.set(filename, { status: 'error', error: `Conversion failed: ${err.message}` }))
    .save(playlistPath);
}

// ---------- ICE servers: how video/voice finds a way through routers ----------
//
// STUN lets two browsers discover their public address, which is enough when
// the network is friendly. TURN is the fallback: a relay that carries the
// media when a direct route is impossible (phone data, office/college wifi,
// two different home networks). The browser asks /api/ice for the list, so
// nothing is baked into the page. With no configuration it uses Google STUN
// plus a free public TURN relay (fine for voice and a few faces, but shared
// and rate-limited). For steady HD screen sharing across networks, give it
// your own relay through ONE of these environment variables:
//   CF_TURN_KEY_ID + CF_TURN_API_TOKEN      Cloudflare Realtime TURN (already filled in below)
//   METERED_DOMAIN + METERED_API_KEY        Metered.ca (free plan)
//   TURN_URLS [+ TURN_SECRET]               your own coturn (secret = "use-auth-secret")
//   TURN_URLS + TURN_USERNAME + TURN_CREDENTIAL   any TURN with a fixed login

const STUN_URLS = ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun.cloudflare.com:3478'];
const OPEN_RELAY = {
  urls: ['turn:openrelay.metered.ca:80', 'turn:openrelay.metered.ca:443', 'turn:openrelay.metered.ca:443?transport=tcp', 'turns:openrelay.metered.ca:443?transport=tcp'],
  username: 'openrelayproject',
  credential: 'openrelayproject',
};
// Cloudflare Realtime TURN. These stay on the server (this file is never sent to
// browsers; only the short-lived login Cloudflare hands back is). Environment
// variables override them, and an empty CF_TURN_KEY_ID switches Cloudflare off.
const CF_TURN_KEY_ID = process.env.CF_TURN_KEY_ID !== undefined ? process.env.CF_TURN_KEY_ID : '1dc203db45493daea74228f1ba34f315';
const CF_TURN_API_TOKEN = process.env.CF_TURN_API_TOKEN !== undefined ? process.env.CF_TURN_API_TOKEN : '4b4ac47336672d85f60a2119e95a9374966f5fd35b3015ecf221dc254e502e2d';
const splitList = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean);
let iceCache = { at: 0, value: null, mode: '' };

async function fetchJson(url, opts) {
  // Some home networks are just slow to open the first HTTPS connection to a
  // new host, so this gets one quick retry before giving up and falling back.
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

async function buildIceServers() {
  const servers = [{ urls: STUN_URLS }];
  const own = splitList(process.env.TURN_URLS);
  let mode = 'free public relay';
  try {
    if (own.length && process.env.TURN_SECRET) {
      // coturn "use-auth-secret": credentials that expire by themselves
      const username = `${Math.floor(Date.now() / 1000) + 24 * 3600}:watchparty`;
      const credential = crypto.createHmac('sha1', process.env.TURN_SECRET).update(username).digest('base64');
      servers.push({ urls: own, username, credential });
      mode = 'your coturn (temporary credentials)';
    } else if (own.length) {
      servers.push({ urls: own, username: process.env.TURN_USERNAME || '', credential: process.env.TURN_CREDENTIAL || '' });
      mode = 'your TURN server';
    } else if (CF_TURN_KEY_ID && CF_TURN_API_TOKEN) {
      const base = (process.env.CF_TURN_BASE || 'https://rtc.live.cloudflare.com').replace(/\/$/, '');
      const j = await fetchJson(`${base}/v1/turn/keys/${encodeURIComponent(CF_TURN_KEY_ID)}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${CF_TURN_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 86400 }),
      });
      const list = Array.isArray(j.iceServers) ? j.iceServers : [j.iceServers];
      // Cloudflare also lists port 53, which browsers refuse to use (it only produces console errors)
      list.forEach((entry) => {
        const urls = (Array.isArray(entry.urls) ? entry.urls : [entry.urls]).filter((u) => !/:53(\?|$)/.test(u));
        if (urls.length) servers.push({ ...entry, urls });
      });
      mode = 'Cloudflare TURN';
    } else if (process.env.METERED_DOMAIN && process.env.METERED_API_KEY) {
      const host = process.env.METERED_DOMAIN.replace(/\/$/, '');
      const base = /^https?:\/\//.test(host) ? host : `https://${host}`;
      servers.push(...(await fetchJson(`${base}/api/v1/turn/credentials?apiKey=${encodeURIComponent(process.env.METERED_API_KEY)}`)));
      mode = 'Metered TURN';
    } else {
      servers.push(OPEN_RELAY);
    }
  } catch (err) {
    console.warn('TURN setup failed (' + err.message + ') - using the free public relay instead');
    servers.push(OPEN_RELAY);
    mode = 'free public relay (your TURN setup failed)';
  }
  return { servers, mode };
}

app.get('/api/ice', async (req, res) => {
  if (!iceCache.value || Date.now() - iceCache.at > 30 * 60 * 1000) {
    const built = await buildIceServers();
    iceCache = { at: Date.now(), value: built.servers, mode: built.mode };
  }
  res.set('Cache-Control', 'no-store').json({ iceServers: iceCache.value });
});

app.get('/api/status/:filename', (req, res) => {
  res.json(jobs.get(req.params.filename) || { status: 'idle' });
});

app.post('/api/prepare/:filename', async (req, res) => {
  const filename = req.params.filename;
  const originalPath = path.join(VIDEOS_DIR, filename);
  const base = path.parse(filename).name;
  const requestedExt = path.extname(filename).toLowerCase();

  // Case 0: a browser-ready file with the same name is already sitting
  // directly in public/videos (e.g. movie.mp4 next to movie.mkv, dropped
  // there by hand or from an earlier run). Use it as-is — no ffprobe, no
  // conversion, don't even touch the mkv.
  for (const readyExt of ['.mp4', '.webm', '.m4v']) {
    if (readyExt === requestedExt) continue;
    const siblingPath = path.join(VIDEOS_DIR, `${base}${readyExt}`);
    if (fs.existsSync(siblingPath)) {
      const job = { status: 'ready', progress: 100, url: `/videos/${base}${readyExt}` };
      jobs.set(filename, job);
      return res.json(job);
    }
  }

  if (!fs.existsSync(originalPath)) {
    const job = { status: 'error', error: 'That file is not in public/videos/ on the server.' };
    jobs.set(filename, job);
    return res.json(job);
  }

  const convertedPath = path.join(CONVERTED_DIR, `${base}.mp4`);
  const convertedUrl = `/videos/converted/${base}.mp4`;
  const hlsDir = path.join(HLS_ROOT, base);
  const playlistPath = path.join(hlsDir, 'playlist.m3u8');
  const playlistUrl = `/videos/hls/${base}/playlist.m3u8`;

  // Case 1: already converted earlier — instant, no reprocessing
  if (fs.existsSync(convertedPath)) {
    const job = { status: 'ready', progress: 100, url: convertedUrl };
    jobs.set(filename, job);
    return res.json(job);
  }

  // Case 1b: a finished HLS version from an earlier run — instant too
  if (fs.existsSync(playlistPath) && fs.readFileSync(playlistPath, 'utf8').includes('#EXT-X-ENDLIST')) {
    const job = { status: 'ready', progress: 100, url: playlistUrl };
    jobs.set(filename, job);
    return res.json(job);
  }

  const existing = jobs.get(filename);
  if (existing && (existing.status === 'converting' || existing.status === 'streaming')) return res.json(existing);

  let info;
  try {
    info = await probe(originalPath);
  } catch (e) {
    const job = { status: 'error', error: 'Could not read this file — is it a valid video?' };
    jobs.set(filename, job);
    return res.json(job);
  }

  const ext = path.extname(filename).toLowerCase();
  const vStream = info.streams.find((s) => s.codec_type === 'video');
  const aStream = info.streams.find((s) => s.codec_type === 'audio');
  const videoOk = !!vStream && BROWSER_VIDEO_CODECS.has(vStream.codec_name) && !(vStream.pix_fmt || '').includes('10');
  const audioOk = !aStream || BROWSER_AUDIO_CODECS.has(aStream.codec_name);

  // Case 2: file already plays fine as-is — skip conversion entirely
  if (BROWSER_EXTENSIONS.has(ext) && videoOk && audioOk) {
    const job = { status: 'ready', progress: 100, url: `/videos/${filename}` };
    jobs.set(filename, job);
    return res.json(job);
  }

  // Case 3: wrong container and/or a codec the browser can't play.
  const duration = parseFloat(info.format.duration) || 0;
  const job = { status: 'converting', progress: 0, url: null };
  jobs.set(filename, job);
  res.json(job);

  // Try the fast stream-copy remux first — for the common case (already
  // h264/aac etc. inside an MKV, or just an audio codec browsers don't
  // like) this finishes in seconds with no re-encoding at all.
  const fastOk = await tryFastRemux(originalPath, convertedPath, videoOk, audioOk);
  if (fastOk) {
    jobs.set(filename, { status: 'ready', progress: 100, url: convertedUrl });
    return;
  }

  // Only genuinely-incompatible video (e.g. HEVC, 10-bit, VP9 in odd
  // profiles) falls through to here — a real re-encode is unavoidable, so
  // stream it as HLS to let playback start on the first segments while the
  // rest keeps encoding in the background.
  fs.mkdirSync(hlsDir, { recursive: true });
  runHLSConversion(filename, originalPath, hlsDir, playlistPath, playlistUrl, videoOk, duration);
});

// ---------- Sync + voice signaling server ----------
//
// The admin (the one browsing with ?admin=1) is the only one allowed to
// drive the shared timeline — load/play/pause/seek from anyone else is
// ignored here, not just hidden in the UI, so a stray click or a reopened
// native controls menu on a viewer's side can never affect everyone else.
// We also keep a small snapshot of "what's currently loaded/playing" so a
// person joining mid-movie gets caught up immediately, without the admin
// needing to press Load again.

const server = http.createServer(app);
// Node's defaults would cut off any request that takes longer than 5 minutes,
// which a multi-gigabyte upload easily does.
server.requestTimeout = 0;
server.timeout = 0;
const wss = new WebSocketServer({ server });
const clients = new Map();
const adminIds = new Set();
const CONTROL_TYPES = new Set(['load', 'play', 'pause', 'seek']);
let roomState = { src: null, playing: false, time: 0, updatedAt: Date.now() };

function send(ws, data) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(data));
}

// ---------- Cloudflare R2 (optional storage for chat media) ----------
//
// By default, shared photos/videos/audio/files live only on this server's
// own disk - fine on a machine you keep running, but on a host like Render,
// that disk is wiped on every restart/redeploy (and on Render's free plan,
// also whenever the service sleeps from inactivity), so anything shared
// mid-session could vanish early. Setting these four environment variables
// moves that storage to a Cloudflare R2 bucket instead: R2_ACCOUNT_ID,
// R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET. With them set, each
// finished upload is pushed to R2 and its local copy is deleted right away,
// so the server's own disk stays essentially empty - it's only ever used as
// a brief scratch space while a file is being received/converted, never as
// long-term storage. Leave them unset and everything behaves exactly as
// before, stored locally under DATA_DIR. Movies loaded by the host (as
// opposed to things shared in chat) are unaffected either way - see
// DEPLOY.md for how those are handled.

const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID || '';
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID || '';
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY || '';
const R2_BUCKET = process.env.R2_BUCKET || '';
const r2Configured = !!(R2_ACCOUNT_ID && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET);
const r2 = r2Configured
  ? new S3Client({
      region: 'auto',
      // R2_ENDPOINT overrides the endpoint entirely (used for local testing
      // against an S3-compatible mock; not needed for real R2 usage).
      endpoint: process.env.R2_ENDPOINT || `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
      forcePathStyle: true,
    })
  : null;

// Streams straight from disk (never buffers the whole file in memory, so a
// multi-gigabyte attachment is fine) and multiparts automatically for
// anything past R2/S3's ~5 GB single-upload limit.
async function r2Put(key, filePath, contentType) {
  const { size } = fs.statSync(filePath);
  const uploader = new Upload({
    client: r2,
    params: { Bucket: R2_BUCKET, Key: key, Body: fs.createReadStream(filePath), ContentType: contentType, ContentLength: size },
  });
  await uploader.done();
}

async function r2Delete(key) {
  try {
    await r2.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: key }));
  } catch (err) {
    console.warn('R2 delete failed for ' + key + ': ' + err.message);
  }
}

// Fetches (optionally a byte range of) an object and hands back a Node
// stream plus the headers to mirror onto the outgoing response - the route
// below then behaves exactly like serving a local file, Range requests
// (video/audio seeking) included.
async function r2Get(key, range) {
  const out = await r2.send(new GetObjectCommand({ Bucket: R2_BUCKET, Key: key, Range: range || undefined }));
  return { body: out.Body, length: out.ContentLength, range: out.ContentRange, partial: !!out.ContentRange };
}

// Uploads a just-finished chat attachment to R2 and frees the local copy,
// so it never lingers on the app's own (often ephemeral) disk. If the
// upload fails for any reason (bad credentials, R2 hiccup), the file is
// simply left on local disk instead - same as if R2 were never configured.
async function offloadToR2(rec, localPath) {
  if (!r2Configured || !localPath) return;
  const key = `chat/${rec.id}${path.extname(localPath)}`;
  try {
    await r2Put(key, localPath, rec.mime);
    fs.unlink(localPath, () => {});
    rec.storage = 'r2';
    rec.r2Key = key;
    rec.finalPath = null;
  } catch (err) {
    console.warn('R2 upload failed for ' + rec.id + ', keeping it on local disk instead: ' + err.message);
  }
}

// ---------- Chat: temporary media sharing ----------
//
// Photos/videos sent in chat are session-only: they live in a scratch folder
// that is NOT under public/ (so they can't be browsed or cached as static
// files), are served with no-store headers, and are deleted when the room
// empties, after a TTL, or when an upload is never attached to a message.
// Nothing here is ever offered as a download.

const MEDIA_DIR = path.join(DATA_DIR, 'tmp', 'chat-media');
// Size limits are deliberately huge: friends sharing a movie, an APK or a
// gallery video shouldn't hit a wall. MAX_UPLOAD_GB caps one file (default
// 10 GB); the room as a whole may use MAX_STORAGE_GB (default 200 GB) but
// never the last 2 GB of free disk. Both can be set as environment variables.
const GB = 1024 * 1024 * 1024;
const MAX_UPLOAD_BYTES = Math.round((Number(process.env.MAX_UPLOAD_GB) || 10) * GB);
const MAX_STORAGE_BYTES = Math.round((Number(process.env.MAX_STORAGE_GB) || 200) * GB);
const DISK_RESERVE_BYTES = 2 * GB;
const MAX_IMAGE_BYTES = MAX_UPLOAD_BYTES;
const MAX_VIDEO_BYTES = MAX_UPLOAD_BYTES;
const MAX_FILE_BYTES = MAX_UPLOAD_BYTES;
const MAX_AUDIO_BYTES = MAX_UPLOAD_BYTES;
const MAX_AUDIO_SECONDS = 24 * 60 * 60;
const MAX_VIDEO_SECONDS = 24 * 60 * 60;
const LIMITS = { image: MAX_IMAGE_BYTES, video: MAX_VIDEO_BYTES, file: MAX_FILE_BYTES, audio: MAX_AUDIO_BYTES };
const TOO_BIG = `That file is too large (the limit is ${(MAX_UPLOAD_BYTES / GB).toFixed(MAX_UPLOAD_BYTES % GB ? 1 : 0)} GB).`;
const LIMIT_MSG = { image: TOO_BIG, video: TOO_BIG, file: TOO_BIG, audio: TOO_BIG };
const MAX_ATTACH = 10;
const MEDIA_TTL_MS = 3 * 60 * 60 * 1000;
const UNATTACHED_TTL_MS = 15 * 60 * 1000;
const IDLE_WIPE_MS = 2 * 60 * 1000;
const TRANSCODE_TIMEOUT_MS = 10 * 60 * 1000;
// a long video is allowed to take longer to convert than a short one
const transcodeTimeout = (seconds) => Math.max(TRANSCODE_TIMEOUT_MS, (seconds || 0) * 3000);

function resetMediaDir() {
  fs.rmSync(MEDIA_DIR, { recursive: true, force: true });
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
}
resetMediaDir(); // anything left over from a previous run is gone

const mediaStore = new Map(); // id -> { id, owner, kind, mime, size, status, error, w, h, duration, attached, createdAt, origPath, finalPath, removed }

function clampInt(v, max) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 0;
}

function cleanFileName(v) {
  const n = (typeof v === 'string' ? v : '').replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, '_').replace(/^\.+/, '').trim().slice(0, 120);
  return n || 'file';
}

// The file's real type is decided from its first bytes ("magic numbers"),
// never from the filename or the Content-Type the client claims. SVG/HTML
// and anything else falls through to null and is refused.
function sniff(buf) {
  const ascii = (a, b) => buf.toString('latin1', a, b);
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { kind: 'image', ext: 'jpg', mime: 'image/jpeg' };
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { kind: 'image', ext: 'png', mime: 'image/png' };
  }
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return { kind: 'image', ext: 'gif', mime: 'image/gif' };
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { kind: 'image', ext: 'webp', mime: 'image/webp' };
  if (ascii(4, 8) === 'ftyp') {
    if (/^(heic|heix|hevc|hevx|heim|heis|mif1|msf1|avif|avis)$/.test(ascii(8, 12))) {
      return { unsupported: "HEIC/AVIF photos aren't supported \u2014 send it as JPG or PNG." };
    }
    return { kind: 'video', ext: 'mp4', mime: 'video/mp4', container: ascii(8, 12) === 'qt  ' ? 'mov' : 'mp4' };
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { kind: 'video', ext: 'mkv', mime: 'video/mp4', container: 'matroska' }; // webm + mkv share this header (a voice note recorded in Chrome is one of these)
  }
  if (buf[0] === 0x30 && buf[1] === 0x26 && buf[2] === 0xb2 && buf[3] === 0x75) {
    return { kind: 'video', ext: 'asf', mime: 'video/mp4', container: 'asf' }; // wma / wmv — probed below to see which
  }
  // audio: the file's own header, so a song is recognised whatever it's called
  const audio = { kind: 'audio', ext: 'bin', mime: 'audio/mpeg' };
  if (ascii(0, 3) === 'ID3') return audio; // mp3 with a tag
  if (buf[0] === 0xff && (buf[1] & 0xf6) === 0xf0) return audio; // raw AAC (ADTS)
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return audio; // MPEG audio: mp3 / mp2 ("mpa")
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return audio;
  if (ascii(0, 4) === 'OggS' || ascii(0, 4) === 'fLaC' || ascii(0, 5) === '#!AMR') return audio;
  return null;
}

// Only counts what's actually sitting on this server's own disk right now -
// anything already offloaded to R2 no longer occupies any of the local
// storage budget, however large it is.
function mediaBytes() {
  let n = 0;
  for (const r of mediaStore.values()) if (r.storage !== 'r2') n += r.size || 0;
  return n;
}

// how much the shared-media folder may hold right now: our own cap, but never
// eating into the last couple of GB of free disk
function storageBudget() {
  let free = Infinity;
  try { const st = fs.statfsSync(MEDIA_DIR); free = st.bavail * st.bsize; } catch {}
  return Math.max(0, Math.min(MAX_STORAGE_BYTES, mediaBytes() + free - DISK_RESERVE_BYTES));
}

function removeMedia(id) {
  const rec = mediaStore.get(id);
  if (!rec) return;
  rec.removed = true;
  mediaStore.delete(id);
  for (const p of [rec.origPath, rec.finalPath]) if (p) fs.unlink(p, () => {});
  if (rec.storage === 'r2' && rec.r2Key) r2Delete(rec.r2Key);
}

function wipeAllMedia() {
  for (const id of [...mediaStore.keys()]) removeMedia(id);
  messages.clear();
  resetMediaDir();
  console.log('Room empty \u2014 chat media wiped.');
}

setInterval(() => {
  const now = Date.now();
  for (const rec of [...mediaStore.values()]) {
    const age = now - rec.createdAt;
    if (age > MEDIA_TTL_MS || (!rec.attached && age > UNATTACHED_TTL_MS)) removeMedia(rec.id);
  }
}, 5 * 60 * 1000).unref();

// Decide the cheapest way to make a video play everywhere (Chrome, Safari,
// iOS, Android). Target is always MP4 + H.264 (8-bit 4:2:0) + AAC:
//   asis   - already exactly that, use the upload untouched
//   remux  - H.264 but wrong container (MOV, MKV) or non-AAC audio: repackage
//            without re-encoding the video (seconds)
//   encode - anything else (HEVC, VP9/WebM, 10-bit, ...): real re-encode
function planVideo(info, container) {
  const v = info.streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const a = info.streams.find((s) => s.codec_type === 'audio');
  if (!v) return null;
  const pixOk = !v.pix_fmt || v.pix_fmt === 'yuv420p' || v.pix_fmt === 'yuvj420p';
  const h264 = v.codec_name === 'h264' && pixOk;
  const audioOk = !a || a.codec_name === 'aac' || a.codec_name === 'mp3';

  let w = v.width || 0;
  let h = v.height || 0;
  const rot = Math.abs(Number((v.tags && v.tags.rotate) || (v.side_data_list || []).map((d) => d.rotation).find((r) => r != null) || 0));
  if (rot === 90 || rot === 270) [w, h] = [h, w]; // phone clips are often stored sideways + a rotate flag

  let mode = 'encode';
  if (h264 && audioOk && container === 'mp4') mode = 'asis';
  else if (h264) mode = 'remux';
  return { mode, audioOk, w, h, duration: parseFloat(info.format.duration) || 0 };
}

// One transcode at a time so a few large videos can't pin the CPU while the
// movie is streaming.
const jobQueue = [];
let jobActive = false;
function enqueue(job) {
  jobQueue.push(job);
  pumpQueue();
}
function pumpQueue() {
  if (jobActive || !jobQueue.length) return;
  jobActive = true;
  const job = jobQueue.shift();
  job().catch(() => {}).finally(() => { jobActive = false; pumpQueue(); });
}

function runFfmpeg(input, output, options, killAfterMs) {
  return new Promise((resolve, reject) => {
    const cmd = ffmpeg(input).outputOptions(options).on('end', resolve).on('error', reject);
    const timer = setTimeout(() => cmd.kill('SIGKILL'), killAfterMs);
    cmd.on('end', () => clearTimeout(timer)).on('error', () => clearTimeout(timer));
    cmd.save(output);
  });
}

async function processVideo(rec, plan) {
  if (rec.removed) return;
  const out = path.join(MEDIA_DIR, `${rec.id}.mp4`);
  const base = ['-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn', '-movflags', '+faststart'];
  const audio = ['-c:a', 'aac', '-b:a', '128k', '-ac', '2'];
  try {
    if (plan.mode === 'remux') {
      const a = plan.audioOk ? ['-c:a', 'copy'] : audio;
      await runFfmpeg(rec.origPath, out, [...base, '-c:v', 'copy', ...a], transcodeTimeout(plan.duration));
    } else {
      await runFfmpeg(rec.origPath, out, [
        ...base,
        // fit inside 1920x1080, keep aspect ratio, even dimensions (H.264 needs that)
        '-vf', 'scale=w=min(1920\\,iw):h=min(1080\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-profile:v', 'main',
        ...audio,
      ], transcodeTimeout(plan.duration));
    }
    if (rec.removed) return fs.unlink(out, () => {});
    // re-read the real dimensions (the scale filter may have changed them)
    try {
      const info = await probe(out);
      const v = info.streams.find((s) => s.codec_type === 'video');
      if (v && v.width && v.height) { rec.w = v.width; rec.h = v.height; }
    } catch {}
    if (rec.removed) return fs.unlink(out, () => {});
    fs.unlink(rec.origPath, () => {});
    rec.origPath = null;
    rec.finalPath = out;
    rec.size = fs.statSync(out).size;
    rec.mime = 'video/mp4';
    await offloadToR2(rec, out);
    rec.status = 'ready';
  } catch (err) {
    fs.unlink(out, () => {});
    if (rec.removed) return;
    // keep a tiny "error" record around so the sender's status poll can report it
    rec.status = 'error';
    rec.error = "Couldn't convert this video.";
    rec.size = 0;
    if (rec.origPath) fs.unlink(rec.origPath, () => {});
    rec.origPath = null;
    setTimeout(() => removeMedia(rec.id), 60 * 1000).unref();
  }
}

// ---- audio ----
// Songs that already play everywhere (mp3, m4a/aac, wav, flac) are kept as
// they are; everything else (ogg, opus, webm, wma, amr, mp2 "mpa" ...) and
// every recorded voice note is converted to AAC in an .m4a so it plays on
// Chrome, Safari, iOS and Android alike.
function planAudio(info, voice) {
  const a = info.streams.find((st) => st.codec_type === 'audio');
  if (!a) return null;
  const fmt = info.format.format_name || '';
  const codec = a.codec_name || '';
  let asis = null;
  if (!voice) {
    if (fmt === 'mp3' && codec === 'mp3') asis = { ext: 'mp3', mime: 'audio/mpeg' };
    else if (fmt === 'wav' && /^pcm_/.test(codec)) asis = { ext: 'wav', mime: 'audio/wav' };
    else if (fmt === 'flac') asis = { ext: 'flac', mime: 'audio/flac' };
    else if (fmt === 'aac' && codec === 'aac') asis = { ext: 'aac', mime: 'audio/aac' };
    else if (/mp4/.test(fmt) && codec === 'aac') asis = { ext: 'm4a', mime: 'audio/mp4' };
  }
  return { asis, voice, duration: parseFloat(info.format.duration) || 0 };
}

// 48 loudness bars for the waveform, from a quick mono 8 kHz decode
function computePeaks(file) {
  return new Promise((resolve) => {
    const chunks = [];
    let bytes = 0;
    const child = spawn(ffmpegPath, ['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '8000', '-f', 's16le', '-']);
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.stdout.on('data', (c) => { bytes += c.length; if (bytes < 64 * 1024 * 1024) chunks.push(c); });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', () => {
      clearTimeout(timer);
      const buf = Buffer.concat(chunks);
      const n = Math.floor(buf.length / 2);
      if (n < 48) return resolve(null);
      const size = Math.floor(n / 48);
      const bars = [];
      for (let b = 0; b < 48; b++) {
        let peak = 0;
        for (let i = b * size; i < (b + 1) * size; i++) peak = Math.max(peak, Math.abs(buf.readInt16LE(i * 2)));
        bars.push(Math.sqrt(peak / 32768));
      }
      const top = Math.max(...bars) || 1;
      resolve(bars.map((v) => Math.max(4, Math.round((v / top) * 100))));
    });
  });
}

// voice notes and songs get their own small queue so a long video conversion
// can never make a voice message wait
const audioQueue = [];
let audioActive = 0;
function enqueueAudio(job) {
  audioQueue.push(job);
  pumpAudio();
}
function pumpAudio() {
  while (audioActive < 2 && audioQueue.length) {
    const job = audioQueue.shift();
    audioActive++;
    job().catch(() => {}).finally(() => { audioActive--; pumpAudio(); });
  }
}

async function processAudio(rec, plan) {
  if (rec.removed) return;
  try {
    let finalPath;
    let mime;
    if (plan.asis) {
      finalPath = path.join(MEDIA_DIR, `${rec.id}.${plan.asis.ext}`);
      fs.renameSync(rec.origPath, finalPath);
      rec.origPath = null;
      mime = plan.asis.mime;
    } else {
      finalPath = path.join(MEDIA_DIR, `${rec.id}.m4a`);
      const opts = ['-map', '0:a:0', '-vn', '-sn', '-dn', '-c:a', 'aac', '-b:a', plan.voice ? '64k' : '160k', '-ac', plan.voice ? '1' : '2', '-movflags', '+faststart'];
      await runFfmpeg(rec.origPath, finalPath, opts, transcodeTimeout(plan.duration));
      mime = 'audio/mp4';
    }
    // the real length (a browser-recorded webm has none in its header)
    try {
      const info = await probe(finalPath);
      rec.duration = parseFloat(info.format.duration) || rec.duration;
    } catch {}
    if (rec.duration > MAX_AUDIO_SECONDS) throw new Error('too long');
    rec.peaks = await computePeaks(finalPath);
    if (rec.removed) return fs.unlink(finalPath, () => {});
    if (rec.origPath) fs.unlink(rec.origPath, () => {});
    rec.origPath = null;
    rec.finalPath = finalPath;
    rec.mime = mime;
    rec.size = fs.statSync(finalPath).size;
    await offloadToR2(rec, finalPath);
    rec.status = 'ready';
  } catch (err) {
    if (rec.removed) return;
    rec.status = 'error';
    rec.error = "Couldn't process this audio.";
    rec.size = 0;
    if (rec.origPath) fs.unlink(rec.origPath, () => {});
    rec.origPath = null;
    setTimeout(() => removeMedia(rec.id), 60 * 1000).unref();
  }
}

function failJson(res, code, error) {
  if (res.headersSent) return;
  res.status(code).json({ error });
}

// Streams the raw request body to disk. The type is checked from the first
// bytes before anything is kept, the size cap is enforced as bytes arrive
// (not trusted from Content-Length), and a failed/aborted upload leaves
// nothing behind.
app.post('/api/chat-upload', (req, res) => {
  const clientId = String(req.headers['x-client-id'] || '');
  if (!clients.has(clientId)) return failJson(res, 403, 'You are not connected to the room.');

  const declared = Number(req.headers['content-length']) || 0;
  if (declared > MAX_UPLOAD_BYTES) return failJson(res, 413, TOO_BIG);
  const budget = storageBudget();
  const used = mediaBytes();
  if (used + declared > budget) return failJson(res, 507, 'The server does not have enough free disk space for that.');

  const id = crypto.randomBytes(16).toString('hex');
  const origPath = path.join(MEDIA_DIR, `${id}.orig`);
  const w = clampInt(req.query.w, 20000);
  const h = clampInt(req.query.h, 20000);
  // Photos/videos are identified from their bytes. "Files" (pdf, docx, xlsx,
  // zip, ...) are stored as opaque data and only ever served as a download
  // with a generic content type, so nothing in them can run in the browser.
  const asFile = req.query.as === 'file';
  const asVoice = req.query.as === 'voice'; // a recorded voice note: always normalised to AAC
  const fileName = cleanFileName(req.query.name);

  let head = Buffer.alloc(0);
  let type = null;
  let out = null;
  let received = 0;
  let finished = false;

  const abort = (code, message) => {
    if (finished) return;
    finished = true;
    if (out) out.destroy();
    fs.unlink(origPath, () => {});
    failJson(res, code, message);
    // Keep reading (and discarding) what's still in flight so the browser can
    // actually receive this error instead of seeing a reset connection, but
    // cut the socket if someone keeps sending far past the limit.
    req.resume();
  };

  const beginSaving = () => {
    type = asFile ? { kind: 'file', ext: 'bin', mime: 'application/octet-stream' } : sniff(head);
    if (!type) return abort(415, 'Only JPG, PNG, GIF, WebP photos and MP4, MOV, WebM, MKV videos can be sent as media \u2014 send other things as a file.');
    if (type.unsupported) return abort(415, type.unsupported);
    if (asVoice && (type.kind === 'image' || type.kind === 'file')) return abort(415, "That doesn't look like an audio recording.");
    if (received > LIMITS[type.kind] || declared > LIMITS[type.kind]) return abort(413, LIMIT_MSG[type.kind]);
    out = fs.createWriteStream(origPath);
    out.on('error', () => abort(500, 'Could not save the upload.'));
    out.write(head);
    return true;
  };

  req.on('data', (chunk) => {
    if (finished) {
      received += chunk.length;
      if (received > MAX_UPLOAD_BYTES + 1024 * 1024) req.destroy();
      return;
    }
    received += chunk.length;
    if (received > MAX_UPLOAD_BYTES) return abort(413, TOO_BIG);
    if (used + received > budget) return abort(507, 'The server ran out of disk space.');
    if (!type) {
      head = Buffer.concat([head, chunk]);
      if (head.length >= 32) beginSaving();
      return;
    }
    if (received > LIMITS[type.kind]) return abort(413, LIMIT_MSG[type.kind]);
    if (!out.write(chunk)) {
      req.pause();
      out.once('drain', () => req.resume());
    }
  });

  req.on('close', () => { if (!req.complete) abort(499, 'Upload cancelled.'); });

  req.on('end', () => {
    if (finished) return;
    if (!type && !beginSaving()) return;
    out.end(async () => {
      if (finished) return;
      finished = true;
      const rec = {
        id, owner: clientId, kind: type.kind, mime: type.mime, size: received, status: 'ready',
        w, h, duration: 0, attached: false, createdAt: Date.now(), origPath, finalPath: null, removed: false,
      };

      if (type.kind === 'file') {
        rec.finalPath = path.join(MEDIA_DIR, `${id}.bin`);
        fs.renameSync(origPath, rec.finalPath);
        rec.origPath = null;
        rec.name = fileName;
        rec.mime = 'application/octet-stream';
        mediaStore.set(id, rec);
        await offloadToR2(rec, rec.finalPath);
        return res.json({ id, kind: 'file', status: 'ready', name: fileName, size: received });
      }

      if (type.kind === 'image') {
        rec.finalPath = path.join(MEDIA_DIR, `${id}.${type.ext}`);
        fs.renameSync(origPath, rec.finalPath);
        rec.origPath = null;
        mediaStore.set(id, rec);
        await offloadToR2(rec, rec.finalPath);
        return res.json({ id, kind: 'image', status: 'ready', w, h });
      }

      let info;
      try {
        info = await probe(origPath);
      } catch {
        fs.unlink(origPath, () => {});
        return failJson(res, 422, "That doesn't look like a valid video.");
      }
      // audio: real audio files, and containers that turn out to hold no video
      // (an .mp4/.m4a song, a webm voice note recorded in the browser)
      const hasVideo = info.streams.some((st) => st.codec_type === 'video' && !(st.disposition && st.disposition.attached_pic));
      if (type.kind === 'audio' || !hasVideo) {
        const aplan = planAudio(info, asVoice);
        if (!aplan) {
          fs.unlink(origPath, () => {});
          return failJson(res, 422, "That file has no audio in it.");
        }
        if (aplan.duration > MAX_AUDIO_SECONDS) {
          fs.unlink(origPath, () => {});
          return failJson(res, 413, 'That audio is too long.');
        }
        rec.kind = 'audio';
        rec.voice = asVoice;
        rec.name = asVoice ? undefined : fileName;
        rec.duration = aplan.duration;
        rec.w = 0;
        rec.h = 0;
        rec.status = 'processing';
        mediaStore.set(id, rec);
        enqueueAudio(() => processAudio(rec, aplan));
        return res.json({ id, kind: 'audio', status: 'processing', duration: rec.duration, name: rec.name, voice: asVoice });
      }
      if (asVoice) {
        fs.unlink(origPath, () => {});
        return failJson(res, 415, 'Voice messages must be audio.');
      }

      const plan = planVideo(info, type.container);
      if (!plan) {
        fs.unlink(origPath, () => {});
        return failJson(res, 422, "That file has no video in it.");
      }
      if (plan.duration > MAX_VIDEO_SECONDS) {
        fs.unlink(origPath, () => {});
        return failJson(res, 413, 'That video is too long.');
      }
      rec.w = plan.w || w;
      rec.h = plan.h || h;
      rec.duration = plan.duration;
      mediaStore.set(id, rec);

      if (plan.mode === 'asis') {
        rec.finalPath = path.join(MEDIA_DIR, `${id}.mp4`);
        fs.renameSync(origPath, rec.finalPath);
        rec.origPath = null;
        await offloadToR2(rec, rec.finalPath);
        return res.json({ id, kind: 'video', status: 'ready', w: rec.w, h: rec.h, duration: rec.duration });
      }

      rec.status = 'processing';
      enqueue(() => processVideo(rec, plan));
      res.json({ id, kind: 'video', status: 'processing', w: rec.w, h: rec.h, duration: rec.duration });
    });
  });
});

app.get('/api/chat-media/:id/status', (req, res) => {
  const rec = mediaStore.get(req.params.id);
  if (!rec) return res.status(404).json({ status: 'gone' });
  res.set('Cache-Control', 'no-store').json({
    status: rec.status, error: rec.error, kind: rec.kind, w: rec.w, h: rec.h, duration: rec.duration,
    peaks: rec.peaks, name: rec.name, size: rec.size, voice: rec.voice,
  });
});

// Lets the sender drop an attachment they staged but decided not to send.
app.delete('/api/chat-media/:id', (req, res) => {
  const rec = mediaStore.get(req.params.id);
  if (rec && rec.owner === String(req.headers['x-client-id'] || '') && !rec.attached) removeMedia(rec.id);
  res.status(204).end();
});

app.get('/chat-media/:id', async (req, res) => {
  const rec = /^[a-f0-9]{32}$/.test(req.params.id) ? mediaStore.get(req.params.id) : null;
  const onR2 = !!(rec && rec.storage === 'r2' && rec.r2Key);
  if (!rec || rec.status !== 'ready' || (!rec.finalPath && !onR2)) return res.sendStatus(404);
  // Photos/videos play inline; ?dl=1 ("Save to device") and every document
  // are sent as a download with the original file name.
  const download = rec.kind === 'file' || req.query.dl === '1';
  if (download) {
    const ext = rec.kind === 'image' || rec.kind === 'audio' ? path.extname(onR2 ? rec.r2Key : rec.finalPath) : rec.kind === 'video' ? '.mp4' : '';
    let dlName = rec.name || `${rec.voice ? 'voice' : rec.kind}-${rec.id.slice(0, 6)}${ext}`;
    // a converted song keeps its name but gets the extension of what we actually send
    if (rec.kind === 'audio' && rec.name) dlName = dlName.replace(/\.[A-Za-z0-9]{1,5}$/, '') + ext;
    res.attachment(dlName);
  }
  res.set({
    'Content-Type': rec.kind === 'file' ? 'application/octet-stream' : rec.mime,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });

  if (onR2) {
    try {
      const out = await r2Get(rec.r2Key, req.headers.range);
      res.set('Accept-Ranges', 'bytes');
      if (out.partial) {
        res.status(206);
        res.set('Content-Range', out.range);
      }
      if (out.length != null) res.set('Content-Length', String(out.length));
      req.on('close', () => out.body.destroy());
      out.body.on('error', () => { if (!res.headersSent) res.sendStatus(502); else res.destroy(); });
      return out.body.pipe(res);
    } catch (err) {
      const status = err.$metadata && err.$metadata.httpStatusCode;
      if (status === 404 || err.name === 'NoSuchKey') return res.sendStatus(404);
      console.error('R2 fetch failed for ' + rec.id + ': ' + err.message);
      return res.sendStatus(502);
    }
  }

  res.sendFile(rec.finalPath, { dotfiles: 'allow', cacheControl: false, etag: false, lastModified: false },
    (err) => { if (err && !res.headersSent) res.sendStatus(404); });
});

// ---------- Chat: messages, receipts, replies, edits, deletes, reactions ----------
//
// Every chat message carries a client-made id (mid). The server keeps one
// record per message: who sent it, its text/attachments, who it went to, and
// the delivered/seen/reaction state. Receipts:
//   sent      - the server accepted it (single tick)
//   delivered - every current recipient's browser received it (double grey)
//   seen      - every current recipient had the chat open on it (double blue)
// Someone who leaves before seeing a message stops counting for it, so one
// dropped connection can never keep a message from turning blue.
//
// Ownership (edit / delete) is tied to a per-tab key the browser sends when
// it identifies itself, not to the socket id, so it survives a reconnect.
// The host (admin) may delete any message, and only a host who supplies the
// correct key (?admin=1&key=...) gets that power, or any of the other
// host-only ones (loading/playing/pausing/seeking the movie, stopping
// someone's screen share or camera).
//
// ADMIN_KEY should be set as a real environment variable in production
// (Render's dashboard, a render.yaml with generateValue: true, etc.) so it
// stays the same across restarts and the host's link keeps working. If it
// isn't set, one is generated at startup instead of leaving the party
// unlocked - but a fresh key is generated every restart in that case, so the
// previous host link breaks. See the console output below for the current
// key and full host link.

const messages = new Map(); // mid -> message record
const MESSAGE_CAP = 2000;
const MID_RE = /^[A-Za-z0-9_-]{8,48}$/;
const SERVER_ONLY_TYPES = new Set(['receipt', 'chat-ack', 'chat-edit', 'chat-delete', 'reactions', 'identified', 'notice', 'stage', 'stage-kick']);
const ADMIN_KEY_WAS_SET = !!process.env.ADMIN_KEY;
const ADMIN_KEY = process.env.ADMIN_KEY || crypto.randomBytes(24).toString('base64url');
const clientKeys = new Map(); // socket id -> stable per-tab key

const REACTIONS = new Map(['👍', '❤️', '😂', '😮', '😢', '🙏', '🔥', '👏', '🎉', '😭'].map((e) => [e.replace(/\uFE0F/g, ''), e]));

const keyOf = (id) => clientKeys.get(id) || id;
const pubOf = (id) => crypto.createHash('sha256').update(keyOf(id)).digest('hex').slice(0, 16);
const broadcastAll = (data) => { for (const ws of clients.values()) send(ws, data); };

function cleanStr(v, max) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';
}

function receiptPayload(rec) {
  const seenBy = [];
  const deliveredTo = [];
  for (const r of rec.recipients) {
    if (rec.seen.has(r)) { seenBy.push(r); deliveredTo.push(r); }
    else if (rec.delivered.has(r)) deliveredTo.push(r);
  }
  return { type: 'receipt', mid: rec.mid, total: rec.recipients.size, delivered: deliveredTo.length, seen: seenBy.length, deliveredTo, seenBy };
}

function notifySender(rec) {
  const ws = clients.get(rec.senderId);
  if (ws) send(ws, receiptPayload(rec));
}

// What a quoted message looks like to everyone else. Built from the
// server's own copy, so a client can't put words in someone's mouth.
function replyPreview(rec) {
  if (rec.deleted) return { mid: rec.mid, deleted: true };
  const first = rec.attachments[0];
  const kind = rec.sticker ? 'sticker' : first ? (first.voice ? 'voice' : first.kind) : 'text';
  const label = first
    ? (first.voice ? 'Voice message' : first.kind === 'audio' || first.kind === 'file' ? first.name || 'Audio' : first.kind === 'video' ? 'Video' : 'Photo')
    : '';
  return { mid: rec.mid, name: rec.name, kind, snippet: (rec.text || label).slice(0, 80) };
}

function attachmentOut(a) {
  return { id: a.id, kind: a.kind, url: `/chat-media/${a.id}`, w: a.w, h: a.h, duration: a.duration, name: a.name, size: a.size, voice: a.voice, peaks: a.peaks };
}

function reactionList(rec) {
  return [...rec.reactions].map(([pub, r]) => [pub, r.emoji, r.name]);
}

function handleChat(id, msg) {
  const ws = clients.get(id);
  const mid = msg.mid;
  const nak = (error, code) => send(ws, { type: 'chat-ack', mid: typeof mid === 'string' ? mid : '', ok: false, error, code });

  if (typeof mid !== 'string' || !MID_RE.test(mid)) return nak('Bad message id.');

  // A retry of something we already accepted (e.g. the ack got lost) —
  // don't broadcast twice, just re-ack and refresh the ticks.
  const existing = messages.get(mid);
  if (existing) {
    existing.senderId = id;
    send(ws, { type: 'chat-ack', mid, ok: true });
    return notifySender(existing);
  }

  const sticker = !!msg.sticker;
  const text = cleanStr(msg.text, sticker ? 16 : 500);
  const name = cleanStr(msg.name, 24) || 'Friend';

  // Attachments are referenced by id only. The server rebuilds each entry
  // from its own record, so a client can't smuggle in an arbitrary URL.
  const attachments = [];
  if (msg.media != null) {
    if (!Array.isArray(msg.media) || msg.media.length > MAX_ATTACH) return nak('Too many attachments.');
    for (const mediaId of msg.media) {
      const rec = typeof mediaId === 'string' ? mediaStore.get(mediaId) : null;
      if (!rec || rec.status !== 'ready' || rec.attached) return nak('An attachment expired \u2014 tap to retry.', 'media');
      attachments.push(rec);
    }
  }
  if (!text && !attachments.length) return nak('Empty message.');
  for (const rec of attachments) rec.attached = true;

  let reply = null;
  if (typeof msg.replyTo === 'string') {
    const target = messages.get(msg.replyTo);
    if (target && !target.deleted) reply = replyPreview(target);
  }

  const recipients = new Set([...clients.keys()].filter((p) => p !== id));
  const rec = {
    mid, senderId: id, senderKey: keyOf(id), name, text, sticker, reply,
    attachments: attachments.map((m) => ({ id: m.id, kind: m.kind, w: m.w, h: m.h, duration: m.duration, name: m.name, size: m.size, voice: m.voice, peaks: m.peaks })),
    edited: false, rev: 0, deleted: false, deletedBy: null, reactions: new Map(),
    recipients, delivered: new Set(), seen: new Set(),
  };
  messages.set(mid, rec);
  if (messages.size > MESSAGE_CAP) messages.delete(messages.keys().next().value);

  const out = { type: 'chat', mid, from: id, name, text, sticker, reply, rev: 0, ts: Date.now(), media: rec.attachments.map(attachmentOut) };
  for (const peerId of recipients) {
    const peerWs = clients.get(peerId);
    if (peerWs) send(peerWs, out);
  }
  send(ws, { type: 'chat-ack', mid, ok: true, ts: out.ts });
  notifySender(rec);
}

function lookupMessage(id, msg, needOwner) {
  const ws = clients.get(id);
  const notice = (text) => send(ws, { type: 'notice', text });
  const rec = typeof msg.mid === 'string' ? messages.get(msg.mid) : null;
  if (!rec) { notice('That message is too old for this.'); return null; }
  if (needOwner && rec.senderKey !== keyOf(id)) { notice('You can only do that to your own messages.'); return null; }
  return { rec, notice };
}

function handleEdit(id, msg) {
  const found = lookupMessage(id, msg, true);
  if (!found) return;
  const { rec, notice } = found;
  if (rec.deleted) return notice('That message was deleted.');
  if (rec.sticker) return notice("Stickers can't be edited.");
  const text = cleanStr(msg.text, 500);
  if (!text && !rec.attachments.length) return notice("A message can't be empty.");
  if (text === rec.text) return;
  rec.text = text;
  rec.edited = true;
  // The edited version hasn't been read by anyone yet, so the ticks start
  // over: everyone has to receive and open it again. rev tags this version so
  // a late "seen" for the old text can't turn the new one blue.
  rec.rev++;
  rec.seen.clear();
  rec.delivered.clear();
  for (const r of [...rec.recipients]) if (!clients.has(r)) rec.recipients.delete(r); // gone before seeing the edit: can't block blue
  broadcastAll({ type: 'chat-edit', mid: rec.mid, text, edited: true, rev: rec.rev });
  notifySender(rec);
}

function handleDelete(id, msg) {
  const found = lookupMessage(id, msg, false);
  if (!found) return;
  const { rec, notice } = found;
  const isOwner = rec.senderKey === keyOf(id);
  if (!isOwner && !adminIds.has(id)) return notice("You can't delete someone else's message.");
  if (rec.deleted) return;
  rec.deleted = true;
  rec.deletedBy = isOwner ? 'sender' : 'host';
  rec.text = '';
  rec.reactions.clear();
  for (const a of rec.attachments) removeMedia(a.id); // the files go too, for everyone
  rec.attachments = [];
  broadcastAll({ type: 'chat-delete', mid: rec.mid, by: rec.deletedBy });
}

function handleReact(id, msg) {
  const found = lookupMessage(id, msg, false);
  if (!found) return;
  const { rec } = found;
  const emoji = typeof msg.emoji === 'string' ? REACTIONS.get(msg.emoji.replace(/\uFE0F/g, '')) : null;
  if (!emoji || rec.deleted) return;
  const pub = pubOf(id);
  const cur = rec.reactions.get(pub);
  if (cur && cur.emoji === emoji) rec.reactions.delete(pub); // same emoji again = take it back
  else rec.reactions.set(pub, { emoji, name: cleanStr(msg.name, 24) || 'Friend' });
  broadcastAll({ type: 'reactions', mid: rec.mid, list: reactionList(rec) });
}

// kind is 'delivered' or 'seen'. Seen implies delivered, so the two events
// can arrive in either order without the ticks ever going backwards.
function markReceipts(id, mids, kind, revs) {
  if (!Array.isArray(mids)) return;
  for (const mid of mids.slice(0, 200)) {
    const rec = typeof mid === 'string' ? messages.get(mid) : null;
    if (!rec || !rec.recipients.has(id)) continue;
    const rev = revs && typeof revs === 'object' ? Number(revs[mid]) || 0 : 0;
    if (rev !== rec.rev) continue; // report about an older version of an edited message
    let changed = false;
    if (!rec.delivered.has(id)) { rec.delivered.add(id); changed = true; }
    if (kind === 'seen' && !rec.seen.has(id)) { rec.seen.add(id); changed = true; }
    if (changed) notifySender(rec);
  }
}

function dropRecipient(id) {
  for (const rec of messages.values()) {
    if (rec.senderId === id) continue;
    if (rec.recipients.has(id) && !rec.seen.has(id)) {
      rec.recipients.delete(id);
      rec.delivered.delete(id);
      notifySender(rec);
    }
  }
  for (const m of mediaStore.values()) {
    if (m.owner === id && !m.attached) removeMedia(m.id); // uploader left before sending it
  }
}

// ---------- Screen share + video call ----------
//
// The video itself travels browser-to-browser (WebRTC). The server only keeps
// a small "who is sending which stream" list, so everybody's layout agrees,
// and puts the movie on hold while anyone is sharing a screen or has their
// camera on. Only the host can stop someone else's stream.

const stages = new Map(); // socket id -> { mic, screen, camera, screenAudio } (MediaStream ids)
const STREAM_ID_RE = /^[A-Za-z0-9{}_-]{1,80}$/;
const stageActive = () => [...stages.values()].some((d) => d.screen || d.camera);

function holdMovie() {
  if (!roomState.playing) return;
  const now = Date.now();
  roomState = { ...roomState, playing: false, time: roomState.time + (now - roomState.updatedAt) / 1000, updatedAt: now };
}

function handleStageSet(id, msg) {
  const clean = (v) => (typeof v === 'string' && STREAM_ID_RE.test(v) ? v : null);
  const decl = { mic: clean(msg.mic), screen: clean(msg.screen), camera: clean(msg.camera), screenAudio: !!msg.screenAudio };
  const wasActive = stageActive();
  if (!decl.mic && !decl.screen && !decl.camera) stages.delete(id);
  else stages.set(id, decl);
  if (!wasActive && stageActive()) holdMovie();
  for (const [peerId, peerWs] of clients) if (peerId !== id) send(peerWs, { type: 'stage', peer: id, ...decl });
}

function handleStageKick(id, msg) {
  if (!adminIds.has(id) || (msg.what !== 'screen' && msg.what !== 'camera')) return;
  const target = clients.get(msg.peer);
  if (target) send(target, { type: 'stage-kick', what: msg.what });
}

let idleTimer = null;

wss.on('connection', (ws) => {
  const id = crypto.randomUUID();
  clients.set(id, ws);
  clearTimeout(idleTimer);

  send(ws, {
    type: 'welcome', id, peers: [...clients.keys()].filter((p) => p !== id), room: roomState,
    stage: [...stages].map(([peer, d]) => ({ peer, ...d })),
  });
  for (const [peerId, peerWs] of clients) {
    if (peerId !== id) send(peerWs, { type: 'peer-joined', id });
  }
  console.log(`Viewer joined (${id}). Total: ${clients.size}`);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type === 'signal') {
      const target = clients.get(msg.target);
      if (target) send(target, { type: 'signal', from: id, data: msg.data });
      return;
    }

    if (msg.type === 'identify') {
      const key = typeof msg.key === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(msg.key) ? msg.key : id;
      clientKeys.set(id, key);
      if (msg.admin && (!ADMIN_KEY || msg.adminKey === ADMIN_KEY)) adminIds.add(id);
      send(ws, { type: 'identified', pub: pubOf(id), admin: adminIds.has(id) });
      return;
    }

    // whatever the host loads: a file/URL, or a YouTube video as "yt:<11-char id>"
    if (msg.type === 'load' && (typeof msg.src !== 'string' || msg.src.length > 2000 || (msg.src.startsWith('yt:') && !/^yt:[A-Za-z0-9_-]{11}$/.test(msg.src)))) return;
    if (msg.type === 'stage-set') return handleStageSet(id, msg);
    if (msg.type === 'stage-kick') return handleStageKick(id, msg);
    if (msg.type === 'chat') return handleChat(id, msg);
    if (msg.type === 'edit') return handleEdit(id, msg);
    if (msg.type === 'delete') return handleDelete(id, msg);
    if (msg.type === 'react') return handleReact(id, msg);
    if (msg.type === 'delivered' || msg.type === 'seen') return markReceipts(id, msg.mids, msg.type, msg.revs);
    if (SERVER_ONLY_TYPES.has(msg.type)) return; // clients must not forge these

    // load/play/pause/seek only take effect when they come from the admin.
    if (CONTROL_TYPES.has(msg.type) && !adminIds.has(id)) return;

    if (msg.type === 'load') {
      roomState = { src: msg.src, playing: false, time: Math.min(Math.max(Number(msg.start) || 0, 0), 1e6), updatedAt: Date.now() };
    } else if (msg.type === 'play') {
      roomState = { ...roomState, playing: true, time: msg.time, updatedAt: Date.now() };
    } else if (msg.type === 'pause') {
      roomState = { ...roomState, playing: false, time: msg.time, updatedAt: Date.now() };
    } else if (msg.type === 'seek') {
      roomState = { ...roomState, time: msg.time, updatedAt: Date.now() };
    }

    for (const [peerId, peerWs] of clients) {
      if (peerId !== id) send(peerWs, msg);
    }
  });

  ws.on('close', () => {
    clients.delete(id);
    adminIds.delete(id);
    for (const peerWs of clients.values()) send(peerWs, { type: 'peer-left', id });
    dropRecipient(id);
    clientKeys.delete(id);
    if (stages.delete(id)) for (const peerWs of clients.values()) send(peerWs, { type: 'stage', peer: id, mic: null, screen: null, camera: null, screenAudio: false });
    // Whole room gone (with a short grace period for reconnect blips): the
    // session is over, so throw away everything that was shared in it.
    if (clients.size === 0) idleTimer = setTimeout(() => { if (clients.size === 0) wipeAllMedia(); }, IDLE_WIPE_MS);
    console.log(`Viewer left (${id}). Total: ${clients.size}`);
  });
});

// 0.0.0.0 (not just localhost) so this is reachable from other devices on the
// LAN, and is what a container/host platform like Render expects.
server.listen(PORT, '0.0.0.0', () => {
  // RENDER_EXTERNAL_URL is set automatically by Render to this service's
  // public https:// address; falls back to localhost for local/LAN use.
  const base = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
  console.log(`Watch party running at ${base}`);
  console.log(`Viewer link (share this):  ${base}/`);
  console.log(`Host link (keep private):  ${base}/?admin=1&key=${ADMIN_KEY}`);
  if (!ADMIN_KEY_WAS_SET) {
    console.warn(
      'ADMIN_KEY was not set, so a random one was generated for this run only - ' +
      'the host link above will stop working the next time the server restarts. ' +
      'Set ADMIN_KEY as a real environment variable to keep the same host link permanently.'
    );
  }
  if (DATA_DIR !== __dirname) console.log(`Data directory: ${DATA_DIR}`);
  console.log(r2Configured ? `Chat media storage: Cloudflare R2 (bucket "${R2_BUCKET}")` : 'Chat media storage: local disk');
  buildIceServers().then((b) => {
    iceCache = { at: Date.now(), value: b.servers, mode: b.mode };
    console.log(`Video calls: STUN + ${b.mode}`);
  }).catch(() => {});
});
