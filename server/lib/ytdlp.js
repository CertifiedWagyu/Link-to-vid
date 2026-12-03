import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { YTDLP_CMD, YTDLP_PREFIX, FFMPEG_DIR } from './config.js';

export const YTDLP_CMD_RUN = YTDLP_CMD;
export const YTDLP_PREFIX_RUN = YTDLP_PREFIX;
export const FFMPEG_DIR_RUN = FFMPEG_DIR;

/**
 * Resolve the cookie file once.
 *
 * You can either:
 *   - mount/provide a file and set COOKIES_FILE=/path/to/cookies.txt
 *   - paste a base64-encoded Netscape cookies.txt into YTDLP_COOKIES_B64
 *
 * The base64 option is the easiest for Render, where you cannot upload files
 * into the container. It is decoded to a private temp file at startup.
 */
function resolveCookiesFile() {
  const existing = process.env.COOKIES_FILE;
  if (existing && fs.existsSync(existing)) return existing;

  const b64 = process.env.YTDLP_COOKIES_B64 || process.env.COOKIES_B64;
  if (!b64) return null;

  try {
    const text = Buffer.from(b64.trim(), 'base64').toString('utf8');
    // A valid Netscape cookie file is tab-separated and contains a header.
    if (!text.includes('\t') || !/netscape|http/i.test(text)) {
      console.warn('YTDLP_COOKIES_B64 does not look like a Netscape cookies.txt file.');
      return null;
    }
    const file = path.join(os.tmpdir(), `ytdlp-cookies-${process.pid}.txt`);
    fs.writeFileSync(file, text, { mode: 0o600 });
    process.env.COOKIES_FILE = file;
    return file;
  } catch (e) {
    console.warn('Could not decode YTDLP_COOKIES_B64:', e.message);
    return null;
  }
}

const COOKIES_FILE = resolveCookiesFile();

export function getCookiesFile() {
  return COOKIES_FILE;
}

let versionCache;
export function getYtDlpVersion() {
  if (versionCache !== undefined) return versionCache;
  try {
    versionCache = execFileSync(YTDLP_CMD_RUN, [...YTDLP_PREFIX_RUN, '--version'], {
      encoding: 'utf8',
      timeout: 15000,
    }).trim();
  } catch {
    versionCache = null;
  }
  return versionCache;
}

/**
 * Flags shared by every yt-dlp invocation.
 * Keeping them in one place makes behavior consistent across analyze/download.
 */
export function commonArgs() {
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--retries', '5',
    '--fragment-retries', '5',
    '--extractor-retries', '3',
    '--socket-timeout', '30',
  ];

  if (COOKIES_FILE) args.push('--cookies', COOKIES_FILE);

  if (process.env.YTDLP_COOKIES_FROM_BROWSER) {
    args.push('--cookies-from-browser', process.env.YTDLP_COOKIES_FROM_BROWSER);
  }
  if (process.env.YTDLP_PROXY) {
    args.push('--proxy', process.env.YTDLP_PROXY);
  }
  if (process.env.YTDLP_USER_AGENT) {
    args.push('--user-agent', process.env.YTDLP_USER_AGENT);
  }
  if (process.env.YTDLP_YOUTUBE_CLIENT) {
    args.push('--extractor-args', `youtube:player_client=${process.env.YTDLP_YOUTUBE_CLIENT}`);
  }

  return args;
}

export function runYtDlp(args, { onProgress, onStdout, signal } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(YTDLP_CMD_RUN, [...YTDLP_PREFIX_RUN, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let killed = false;

    const onAbort = () => {
      killed = true;
      try { proc.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 3000);
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    proc.stdout.on('data', (d) => {
      const s = d.toString();
      stdout += s;
      if (onStdout) onStdout(s);
    });
    proc.stderr.on('data', (d) => {
      const s = d.toString();
      stderr += s;
      // progress lines
      if (onProgress) {
        const lines = s.split(/\r?\n/);
        for (const line of lines) {
          const m = line.match(/\[download\]\s+(\d+\.?\d*)%/);
          if (m) onProgress({ percent: parseFloat(m[1]), raw: line.trim() });
          const m2 = line.match(/\[ExtractAudio\]/);
          if (m2) onProgress({ percent: null, raw: 'Converting audio...' });
          const m3 = line.match(/\[Merger\]/);
          if (m3) onProgress({ percent: null, raw: 'Merging streams...' });
          const m4 = line.match(/\[ffmpeg\]/);
          if (m4) onProgress({ percent: null, raw: 'Processing with FFmpeg...' });
        }
      }
    });
    proc.on('error', (e) => reject(e));
    proc.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (killed) return reject(new Error('Cancelled'));
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error((stderr || stdout || `yt-dlp exited ${code}`).slice(-2000)));
    });
  });
}

const IMPERSONATE_FALLBACK = process.env.YTDLP_IMPERSONATE_FALLBACK || '';

function shouldRetryWithImpersonation(message) {
  if (!IMPERSONATE_FALLBACK) return false;
  return /unexpected response|http error 403|forbidden|blocked|captcha|not a bot|sign in to confirm/i.test(
    String(message || ''),
  );
}

/**
 * Runs yt-dlp, and if the platform blocks the request (common on TikTok,
 * Instagram, and some YouTube clients) retries once with browser TLS
 * impersonation. Requires `curl_cffi` in the container (installed in Docker).
 */
export async function runYtDlpSmart(args, opts = {}) {
  try {
    return await runYtDlp(args, opts);
  } catch (e) {
    const msg = String(e?.message || e);
    if (args.includes('--impersonate') || !shouldRetryWithImpersonation(msg)) throw e;
    try {
      return await runYtDlp(['--impersonate', IMPERSONATE_FALLBACK, '--force-overwrites', ...args], opts);
    } catch {
      // Surface the original platform error if the fallback also fails.
      throw e;
    }
  }
}

export async function fetchInfo(url) {
  const { stdout } = await runYtDlpSmart([
    ...commonArgs(),
    '--dump-single-json',
    url,
  ]);
  let data;
  try { data = JSON.parse(stdout); } catch {
    throw new Error('Could not parse video info');
  }
  return data;
}

export function formatDuration(sec) {
  if (!sec || !isFinite(sec)) return null;
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${m}:${String(r).padStart(2, '0')}`;
}

export function bestThumbnail(info) {
  if (info.thumbnail) return info.thumbnail;
  if (Array.isArray(info.thumbnails) && info.thumbnails.length) {
    const t = info.thumbnails[info.thumbnails.length - 1];
    return t?.url || null;
  }
  return null;
}
