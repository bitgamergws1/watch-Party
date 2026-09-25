# Deploying to Render

> **Before you push anything to GitHub:** `server.js` has a real Cloudflare
> TURN API token baked in as a default (from an earlier request). That's
> fine for running it locally, but if this repo is **public**, that token is
> public too. Either make the GitHub repo **private**, or delete the two
> baked-in values in `server.js` (search for `CF_TURN_KEY_ID` /
> `CF_TURN_API_TOKEN`) and set them only as Render environment variables
> instead (see step 5) — Render's env vars are never visible in your repo.

## 1. Get the code onto Render
Push `server.js`, `public/index.html`, `package.json`, `render.yaml` and
`.gitignore` to a GitHub/GitLab repo (same folder layout as here — keep
`index.html` inside a `public/` folder next to `server.js`), then in Render:

- **Easiest — Blueprint:** Render dashboard → **New** → **Blueprint** → pick
  the repo. Render reads `render.yaml` and creates the service (on the
  **free** plan) with `ADMIN_KEY` generated automatically. Click **Apply**.
- **Manual:** **New** → **Web Service** → pick the repo. Build command
  `npm install`, start command `npm start`. Then add the environment
  variables listed below by hand (Settings → Environment).

Either way, first deploy takes a few minutes (it's compiling nothing, just
installing prebuilt binaries like `ffmpeg-static`). The free plan sleeps
after periods of inactivity and takes 30–60s to wake back up on the next
visit — normal, not a problem, and doesn't affect anything already in
progress in an active session.

## 2. Find your host link
Once it's live, open the service's **Logs** tab in Render. On startup the
server prints:

```
Viewer link (share this):  https://your-app.onrender.com/
Host link (keep private):  https://your-app.onrender.com/?admin=1&key=xxxxxxxx...
```

The **viewer link** is what you send to friends. The **host link** is yours
only — anyone who has it can control playback, kick screen shares, and
delete any message. Bookmark it; it isn't shown anywhere in the app itself,
only in the logs (which only you, as the Render account owner, can see).

## 3. Why `ADMIN_KEY` matters
Without it, host powers would be handed to *anyone* who guesses the URL
pattern (`?admin=1`) — which is public knowledge since it's in this same
file. `ADMIN_KEY` is the secret that's checked against `?key=` before
granting those powers, and it's never sent to the browser except as part of
the one host link you were given.

- **With `render.yaml` (Blueprint):** `generateValue: true` makes Render
  generate a random key once, store it in the service's environment (not in
  your repo), and keep reusing it on every restart/redeploy — including
  every time a free-plan service wakes back up. Your host link keeps
  working forever.
- **If you skip it entirely:** the server still won't hand out host powers
  for free — it generates its own random key at boot instead. But that key
  is different every time the process restarts, so your saved host link
  would silently stop working. Setting `ADMIN_KEY` yourself (or letting the
  Blueprint do it) avoids that.
- **To set your own value:** Render dashboard → your service → Environment
  → **Add Environment Variable** → key `ADMIN_KEY`, any long random string
  you like (`openssl rand -hex 24` on a Mac/Linux terminal, or just mash the
  keyboard for 30+ characters).

## 4. Storage: chat media (photos/videos/voice notes/files) and movies
Render's web services have an **ephemeral** filesystem by default — files
written while the app runs disappear on the next restart or redeploy, and
on the **free** plan, also whenever the service sleeps from inactivity and
wakes back up. Two different things live on that disk, and they're handled
differently:

**Chat media** (anything shared in the chat panel) — this is what step 5
below solves. Set up a Cloudflare R2 bucket and the app pushes each
finished upload there right away, deleting its own local copy immediately
after. With that done, the free plan's disk being wiped doesn't matter for
chat media at all — nothing meant to survive is ever sitting only on it.
Skip R2 and chat media still works, it just won't outlive a sleep/restart
(matches the "session-only" design anyway, just possibly cut a bit short).

**The movie itself** (what the host loads to watch together) — this one's
simpler than it looks:
- **Loading from a direct video URL needs no server storage at all** and
  works great on the free plan as-is — nothing to set up. This is the
  easiest path if your movie is already hosted somewhere (your own storage,
  a friend's link, etc).
- **Loading a local file** (one already sitting in `public/videos/` on the
  server) needs it to actually be there, which needs either shell access to
  place it (paid plans only) or a **Persistent Disk** (also paid — Starter
  plan or above). If you want this, add a `disks:` section back to
  `render.yaml` and set `DATA_DIR` to its mount path, same idea as chat
  media not needing it. Ask if you'd like this filled in — it's a small
  addition once you're on a paid plan.

## 5. Set up Cloudflare R2 (for durable chat media on the free plan)
1. Cloudflare dashboard → **R2 Object Storage** → **Create bucket**. Any
   name, any region. Note the bucket name.
2. **R2** → **Manage API tokens** → **Create API token**. Permissions:
   **Object Read & Write**, scoped to that bucket. Cloudflare shows an
   **Access Key ID** and a **Secret Access Key** — copy both now, the
   secret isn't shown again.
3. Your **Account ID** is on the R2 overview page (right sidebar) or any
   Cloudflare dashboard page's URL.
4. In Render → your service → Environment, set:
   - `R2_ACCOUNT_ID`
   - `R2_ACCESS_KEY_ID`
   - `R2_SECRET_ACCESS_KEY`
   - `R2_BUCKET` (the bucket name from step 1)
5. Redeploy (or it picks them up on the next restart). The startup log
   will say `Chat media storage: Cloudflare R2 (bucket "...")` once it's
   working. If those four aren't all set, it just logs `local disk` and
   behaves exactly as before — nothing breaks either way.

R2's free tier (10 GB storage, generous request allowance) is plenty for
chat attachments, which are meant to be temporary regardless.

## 6. Screen share / video calls across different networks
`server.js` has Cloudflare TURN credentials baked in as a working default,
so this needs no setup to function. But if your repo is public (see the
warning at the top of this file), set `CF_TURN_KEY_ID` and
`CF_TURN_API_TOKEN` in Render's Environment tab instead, and delete the
baked-in values from `server.js` before pushing — env vars override the
file either way, so setting them here works even before you've cleaned up
the file, but removing the file's copy is what actually stops it being
public.

## 7. Redeploying after code changes
Push to your repo's default branch — Render redeploys automatically. Your
`ADMIN_KEY` isn't affected by a redeploy (only by deleting the environment
variable yourself).
