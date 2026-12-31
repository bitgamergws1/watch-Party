// Plays movies straight from R2 when they are not on the server's own disk.
// Bucket: R2_MOVIE_BUCKET (falls back to R2_BUCKET). Folder: public/videos/
const fs = require('fs');
const path = require('path');
const { S3Client, HeadObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

module.exports = function r2Movie(app, videosDir) {
  const env = process.env;
  const Bucket = env.R2_MOVIE_BUCKET || env.R2_BUCKET;
  if (!(env.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && Bucket)) {
    console.log('R2 movies: off (R2 variables not set)');
    return;
  }
  const r2 = new S3Client({
    region: 'auto',
    endpoint: env.R2_ENDPOINT || `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
    forcePathStyle: true,
  });
  const keyFor = (name) => `public/videos/${name}`;
  const valid = (name) => !/[\\/]/.test(name) && /\.(mp4|m4v|webm|mkv)$/i.test(name);

  async function exists(name) {
    try {
      await r2.send(new HeadObjectCommand({ Bucket, Key: keyFor(name) }));
      return true;
    } catch (err) {
      const code = err.$metadata && err.$metadata.httpStatusCode;
      if (code !== 404) console.warn(`R2 movie check failed (${code || err.name}) for ${name}`);
      return false;
    }
  }

  app.post('/api/prepare/:filename', async (req, res, next) => {
    const name = req.params.filename;
    if (!valid(name) || fs.existsSync(path.join(videosDir, name))) return next();
    const base = path.parse(name).name;
    // a browser-friendly copy with the same name wins over the mkv
    for (const candidate of new Set([`${base}.mp4`, `${base}.webm`, name])) {
      if (await exists(candidate)) {
        return res.json({ status: 'ready', progress: 100, url: `/r2-movie/${encodeURIComponent(candidate)}` });
      }
    }
    next();
  });

  app.get('/r2-movie/:filename', async (req, res) => {
    const name = req.params.filename;
    if (!valid(name)) return res.sendStatus(404);
    // a file named .mkv can really be an MP4 inside: label it by its content
    let type;
    try {
      const head = await r2.send(new GetObjectCommand({ Bucket, Key: keyFor(name), Range: 'bytes=0-11' }));
      const bytes = Buffer.from(await head.Body.transformToByteArray());
      if (bytes.toString('latin1', 4, 8) === 'ftyp') type = 'video/mp4';
    } catch (err) {
      console.warn(`R2 movie type check failed for ${name}: ${err.name}`);
    }
    const url = await getSignedUrl(r2, new GetObjectCommand({ Bucket, Key: keyFor(name), ResponseContentType: type }), { expiresIn: 12 * 3600 });
    res.set('Cache-Control', 'no-store').redirect(302, url);
  });
  console.log(`R2 movies: on (bucket "${Bucket}")`);
};
