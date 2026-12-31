// Run on the host's PC:  node --env-file=.env stream-to-r2.js "movie.mkv"
// Converts to H.264 HLS and uploads each segment to R2 while encoding.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const ffmpeg = process.env.FFMPEG_PATH || require('ffmpeg-static');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');

const env = process.env;
const input = process.argv[2];
const Bucket = env.R2_MOVIE_BUCKET || env.R2_BUCKET;
const missing = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_PUBLIC_URL'].filter((k) => !env[k]);
if (!input || !fs.existsSync(input)) throw new Error('Give the path of a movie file.');
if (!Bucket || missing.length) throw new Error('Missing in .env: ' + (missing.join(', ') || 'R2_BUCKET'));

const r2 = new S3Client({
  region: 'auto',
  endpoint: env.R2_ENDPOINT || `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
  forcePathStyle: true,
});
const prefix = `public/hls/${Date.now()}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hls-'));
const playlist = path.join(dir, 'playlist.m3u8');
const sent = new Set();
let announced = false;

const put = (name, Body, ContentType, CacheControl) =>
  r2.send(new PutObjectCommand({ Bucket, Key: `${prefix}/${name}`, Body, ContentType, CacheControl }));

// Segments first, then the playlist, so viewers never see a missing file
async function sync() {
  if (!fs.existsSync(playlist)) return;
  const text = fs.readFileSync(playlist, 'utf8');
  for (const name of text.split(/\r?\n/).filter((l) => l.endsWith('.ts'))) {
    if (sent.has(name)) continue;
    await put(name, fs.readFileSync(path.join(dir, name)), 'video/mp2t');
    sent.add(name);
    console.log('uploaded', name);
  }
  await put('playlist.m3u8', text, 'application/vnd.apple.mpegurl', 'no-store');
  if (!announced && sent.size >= 3 || !announced && text.includes('#EXT-X-ENDLIST')) {
    announced = true;
    console.log(`\nPaste this in the admin box:\n${env.R2_PUBLIC_URL.replace(/\/$/, '')}/${prefix}/playlist.m3u8\n`);
  }
}

const child = spawn(ffmpeg, [
  '-v', 'error', '-i', input, '-map', '0:v:0', '-map', '0:a:0', '-sn',
  '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-maxrate', '3M', '-bufsize', '6M', '-pix_fmt', 'yuv420p',
  '-force_key_frames', 'expr:gte(t,n_forced*6)',
  '-c:a', 'aac', '-ac', '2', '-b:a', '128k',
  '-f', 'hls', '-hls_time', '6', '-hls_playlist_type', 'event', '-hls_flags', 'independent_segments+temp_file',
  '-hls_segment_filename', path.join(dir, 'seg%05d.ts'), playlist,
], { stdio: 'inherit' });

let code = null;
child.on('exit', (c) => { code = c ?? 1; });

(async () => {
  for (;;) {
    const finished = code !== null;
    try { await sync(); if (finished) break; } catch (e) { console.error('Upload failed, retrying:', e.message); }
    await new Promise((r) => setTimeout(r, 2000));
  }
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(code === 0 ? 'Done: whole movie is on R2.' : 'FFmpeg failed.');
})();
