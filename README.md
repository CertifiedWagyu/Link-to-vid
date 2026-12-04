# VideoGrab — Online Video & Audio Downloader

A modern full-stack app that converts public video links into downloadable MP3 or MP4 files. It also includes a browser-side **Video Background Remover** that replaces the background behind a person using MediaPipe full-body person segmentation.

## Stack
- Frontend: React 19 + Vite + Tailwind CSS 4 + TypeScript
- Backend: Node.js (Express) + yt-dlp + FFmpeg
- Background remover: MediaPipe Tasks Vision (`@mediapipe/tasks-vision`) with the full-body multiclass model, running entirely in the browser

## Prerequisites
- Node.js 20+
- Python 3.9+ with `yt-dlp` (`pip install "yt-dlp[default,curl-cffi]"`)
- FFmpeg on PATH (or set `FFMPEG_PATH`)

## Setup
```bash
npm install
cp .env.example .env   # edit if needed
```

## Development
Run backend and frontend in two terminals:
```bash
npm run dev:server   # http://localhost:8787
npm run dev:client   # http://localhost:5173 (proxies /api)
```
Or both together:
```bash
npm run dev
```

`dev:client` and `build` copy the required MediaPipe WASM runtime into `public/mediapipe/wasm`. The files are generated, not committed. The full-body multiclass segmentation model (`selfie_multiclass_256x256.tflite`) lives in `public/models/`; it segments hair, body, face, clothes and accessories so the whole person is preserved, not just a head-and-shoulders portrait.

## Production
```bash
npm run build
npm start            # serves dist + API on PORT
```

## Environment variables
See `.env.example`. The most useful optional settings:

- `YTDLP_COOKIES_B64` — base64-encoded Netscape `cookies.txt` for platforms that require your own logged-in session for public content you have permission to download.
- `COOKIES_FILE` — path to a mounted cookies file instead of the base64 option.
- `YTDLP_IMPERSONATE_FALLBACK` — browser TLS impersonation target (e.g. `chrome`). The Docker image installs `curl-cffi` and retries blocked requests once with impersonation.
- `YTDLP_PROXY` — optional proxy for blocked regions/platforms.
- `YTDLP_YOUTUBE_CLIENT` — optional YouTube player client override if YouTube returns 403.

## Platform notes
- Public YouTube, TikTok, Instagram, Facebook, X/Twitter, Vimeo and many other yt-dlp-supported links work.
- Some posts are restricted by the platform itself. Sensitive, private, age-restricted, DRM-protected, or login-only content is intentionally not bypassed.
- Platform blocking and rate limits change frequently. The server keeps yt-dlp up to date and retries once with browser impersonation when a block is detected.

## Notes
- Only public content you have permission to download is supported.
- Private, DRM-protected, or login-required videos are not supported.
- Temporary files are deleted after download and after a TTL.
- "Best (Original)" quality is gated behind a rewarded ad (one ad per download). The current implementation uses a client-side countdown placeholder; to use real ads, replace the modal in `src/App.tsx` with your ad network's rewarded-ad SDK (e.g., Google AdSense/AdMob rewarded, or a provider like Monumetric/PropellerAds) and call `startConversion()` only after the SDK reports the ad completed.
- The background remover keeps processing on the user's device. Its **Green screen** export is designed for chroma-keying in an editor because browser canvas recordings do not preserve a real alpha channel.
- Do not deploy the frontend alone to a static host without the backend; the API must run on a server with yt-dlp and FFmpeg installed.
