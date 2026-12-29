# YTH — YouTube Subtitles & Comments Studio

A zero-dependency Node 24+ tool for downloading and archiving transcripts and comments across YouTube channels, playlists, shorts, streams, and single videos. Runs locally with a fast web UI and optional LAN access.

## Quick start

Requires **Node.js 24+** and an up-to-date **`yt-dlp`**. No `npm install` required.

```bash
npm start
# or:
node server.ts
```

Open `http://127.0.0.1:7350` (default port `7350`, LAN binding enabled; set `HOST=127.0.0.1` for local-only access).

## Features

- **Manual search mode (left sidebar)**:
  - Search YouTube directly by any keyword (`Apple`, `Apple 10`, `Apple Max Pro`, etc.) across **Relevance**, **Broad search (all)**, **Newest first**, **Oldest first**, and **Most viewed**.
  - Displays 10 results per batch with **Load more** continuation pagination, thumbnails, duration, publish time, and views; tick videos across multiple searches and click **Start** to fetch only your selected videos.
- **Channels, playlists & single videos**:
  - Supports channel handles/URLs (`/@handle`, `/channel/UC…`, `/c/…`, `/user/…`), playlist URLs (`/playlist?list=…`), and single videos (`youtube.com/watch?v=…`, `youtu.be/…`, `/shorts/…`, `/live/…`, `/embed/…`, or raw 11-character video IDs).
  - Filter channel scans by **All**, **Videos**, **Shorts**, or **Streams**.
- **Video comments on any video**:
  - Fetch **all** comments by default (or cap to `100`, `200`, `500`, `1,000`), sorted by **Top** or **Newest**, with reply threading, creator/pinned badges, live search, copy, and `.txt` / `.json` exports.
  - Available on demand from every video row (even if a video has no captions) or automatically during a run via **Options → Include comments**.
- **Fast Android InnerTube pipeline**:
  - Adaptive concurrency (`1`–`16`, default `6`), `Retry-After` handling on HTTP 429, and automatic visitor session refresh.
- **Proxy modes & pool manager** (`failover`, `direct`, `proxy-only`):
  - `failover` (default): fetches directly and rotates through healthy proxies when challenged or rate-limited.
  - `direct`: direct requests only, with adaptive cooldown on rate checks.
  - `proxy-only`: routes all requests through the proxy pool.
  - Merges custom proxies from `custom-proxies.txt` (added via the UI or `POST /api/proxies`), `YTH_PROXIES`, `proxies.txt`, and public feeds; validates IPv4/IPv6/hostnames and ports, prioritizes proven low-latency proxies, and backs off dead proxies exponentially.
- **Atomic checkpoints & reuse**:
  - `meta.json` saved atomically on progress updates.
  - Already-saved transcripts are recovered after interruptions and reused across jobs with matching language and timestamp settings.
  - Combined `ALL_SUBTITLES.txt` is cached and streamed directly when up to date.
- **Exports & automatic 500k-word splitting**:
  - Single video `.txt`, combined `all.txt`, RAG/NotebookLM-ready `all.md`, per-video comments `.txt` / `.json`, and single-allocation `archive.zip` (transcripts + fetched comments).
  - Combined `.txt` and `.md` exports automatically split into clean multi-part files when exceeding `500,000` words (`YTH_MAX_WORDS_PER_PART`), without breaking mid-video (unless a single transcript itself exceeds the limit). Direct `?part=1`, `?part=2`, … endpoints download individual parts, while `all.txt` / `all.md` bundle all parts in a `.zip` when split.
- **Paced `yt-dlp` fallback mode**: automatically used when `YTH_YTDLP` or `YTH_INTERVAL_SECONDS` is explicitly set (sequential/worker pacing with at least 5 seconds between requests).

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `7350` | HTTP server port |
| `HOST` | `0.0.0.0` | Bind address (`127.0.0.1` for local-only) |
| `YTH_DATA_DIR` | `./downloads` | Directory for saved jobs, transcripts, and comments |
| `YTH_YTDLP` | auto-detect | Path to `yt-dlp` binary |
| `YTH_CONCURRENCY` / `YTH_WORKERS` | `6` (API default) | Default concurrency (`1`–`16` in UI; `1`–`32` in paced mode) |
| `YTH_INTERVAL_SECONDS` | `5` (when set) | Enables paced `yt-dlp` mode with minimum interval between requests |
| `YTH_RETRY_DELAY_SECONDS` | same as interval | Delay before retries / proxy switches in paced mode |
| `YTH_PROXY_ONLY` | `0` | Set `1` to default jobs to `proxy-only` mode |
| `YTH_PROXIES` | empty | Inline comma/newline-separated proxy list (prioritized first) |
| `YTH_PROXY_FILE` | `./proxies.txt` | Feed proxy cache file |
| `YTH_CUSTOM_PROXY_FILE` | `./custom-proxies.txt` | User-added custom proxies file (survives feed refreshes) |
| `YTH_PROXY_LIST_URL` | built-in feeds | Override proxy feed URLs (comma/newline-separated) |
| `YTH_PROXY_REFRESH_MINUTES` | `30` | Periodic feed refresh interval (`0` disables) |
| `YTH_PROXY_COOLDOWN_SECONDS` | `60` | Base cooldown after HTTP 429 / verification |
| `YTH_DISABLE_AUTO_PROXIES` | `0` | Set `1` to disable remote proxy feed fetching on startup |
| `YTH_MAX_WORDS_PER_PART` | `500000` | Word limit per part before combined `.txt`/`.md` exports auto-split |
| `ALLOWED_HOSTS` | empty | Extra comma-separated hostnames allowed by the LAN guard |

## API endpoints

- `GET /api/status` — server capabilities, concurrency/proxy defaults, pool summary, total saved videos, LAN URLs, uptime
- `GET /api/jobs` — saved jobs summary list (newest first)
- `GET /api/search?q=<query>&mode=<mode>&continuation=<token>` — search YouTube videos (`relevance`, `broad`, `newest`, `oldest`, `popular`)
- `GET /api/job?id=<id>` — job details, `etaSec`, `startedAt`, `concurrency`, `proxyMode`, and `videos`
- `GET /api/job/video?id=<id>&vid=<vid>` — single transcript preview JSON
- `GET /api/job/comments?id=<id>&vid=<vid>` — cached video comments JSON
- `POST /api/job/comments?id=<id>&vid=<vid>` — `{ sort?, limit?, proxyMode? }` (`limit` defaults to `"all"`)
- `POST /api/start` — `{ url, scope?, lang?, timestamps?, fetchComments?, concurrency?, proxyMode? }` or `{ videos: [{ id, title }], title?, ... }`
- `POST /api/job/retry?id=<id>` — optional `{ concurrency?, proxyMode? }`
- `POST /api/job/stop?id=<id>` — cleanly stop active job
- `DELETE /api/job?id=<id>` — delete a stopped/completed job and its files
- `GET /api/proxies` — pool counts, protocol breakdown, source status, custom count
- `POST /api/proxies/refresh` — force refresh all configured proxy feeds
- `POST /api/proxies` — `{ text }` to merge custom proxies into `custom-proxies.txt`
- `GET /files/<id>/(all.txt|all.md|archive.zip|<vid>.txt|<vid>-comments.txt|<vid>-comments.json)` — downloads (supports `?part=N&maxWords=M` on `all.txt` / `all.md`)

## Verification

```bash
npm test
# or:
python3 tests/test-queue.py
```

Runs the live Node HTTP server against a synthetic `yt-dlp` subprocess to verify paced sequencing, 429/bot pause handling, checkpoint survival across restarts, cross-channel cache reuse, single-video fetching, comment fetching & export, combined transcript output, and Markdown export without contacting YouTube.

## Limits

This tool reduces request pressure and recovers cleanly from transient errors or rate checks; it cannot bypass YouTube verification or guarantee captions or comments exist on a given video. Only download material you are authorized to access and retain.

## License

[MIT](LICENSE)
