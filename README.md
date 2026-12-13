# Chordline Analyzer

Docker service that turns a public media link into a chord chart. It downloads audio with `yt-dlp` and `ffmpeg`, runs Chordline's detector, deletes the audio, and returns only JSON: title, key, BPM, beats, and the chord timeline. The website plays the official player in sync. This service does not re-stream or store the recording.

Public URL: `https://chordline-analyzer.onrender.com`

## Endpoints

- `GET /health` → `{ ok, ytdlp, pot, cachedSongs }` where `pot` is `up` when the local token server answers
- `POST /api/analyze` with `{ "url": "https://www.youtube.com/watch?v=…" }`

The process listens on `0.0.0.0` and `PORT`. Render sets `PORT` (usually 10000). If `PORT` is missing or invalid, the server uses 10000. `PORT=7860` still works.

Charts are cached in SQLite at `ANALYZER_CACHE` (default `/tmp/chordline.sqlite`). Render's free filesystem is ephemeral and is wiped when the instance sleeps, so a missing cache is just a miss and the next request extracts again. New extractions are limited to 8 per IP each 10 minutes. Cache hits are free. Recordings longer than 15 minutes are refused (`MAX_DURATION_SEC`).

`ALLOWED_ORIGINS` is a comma-separated list. The Render blueprint allows `https://stephenhunter.github.io`. Use `*` for local testing.

On startup the container runs [bgutil-ytdlp-pot-provider](https://github.com/Brainicism/bgutil-ytdlp-pot-provider) 2.0.2 at `http://127.0.0.1:4416`, as uid 1000, and shuts that process down with the analyzer. `yt-dlp` asks that server for a PO token and solves the player challenge with `yt-dlp-ejs` on Node (`--js-runtimes node`). No YouTube account cookies are used. For YouTube, clients are tried in order: `web_safari`, then `mweb`, then `tv`. Other hosts are fetched once, with no player-client override.

If YouTube still refuses the datacenter IP, the response is HTTP 422:

```json
{ "error": "That host blocked the download from this server. YouTube often does this for datacenter addresses. The video can still play in the embed.", "code": "blocked" }
```

The website shows that message and still embeds the official player.

## Deploy on Render

From a Chordline checkout:

```bash
node scripts/pack-analyzer.mjs
```

That writes a flat folder to `dist-analyzer/`: `Dockerfile`, `entrypoint.sh`, `render.yaml`, `package.json`, `server.mjs`, and this `README.md`. Push that folder as its own repository (or upload it as the service root). In the Render dashboard, choose **New Blueprint** and point it at that repo. `render.yaml` creates a free Docker web service named `chordline-analyzer` with health check `/health` and the env vars above.

Free instances spin down after about 15 idle minutes. The first request after that takes about a minute. The website calls `GET /health` and waits before it asks for a chart.

Local image, from the packed folder:

```bash
docker build -t chordline-analyzer dist-analyzer
docker run --rm -p 10000:10000 -e ALLOWED_ORIGINS='*' chordline-analyzer
```

## Optional Hugging Face Space

The same image can run as a Docker Space if you add this frontmatter at the top of the README on that Space and set `PORT=7860`:

```yaml
---
title: Chordline Analyzer
emoji: 🎸
colorFrom: yellow
colorTo: indigo
sdk: docker
app_port: 7860
pinned: false
---
```

If you attach storage, set `ANALYZER_CACHE=/data/chordline.sqlite`. The image creates `/data` owned by uid 1000. Hugging Face Docker Spaces require a paid plan, which is why the public analyzer runs on Render.
