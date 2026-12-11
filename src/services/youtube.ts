import { watchdog, isBotCheckError } from './watchdog';
import { spawn } from 'child_process';
import { unlink } from 'fs/promises';
import { AbortedError, LOOKUP_TIMEOUT_MS, QueueFullError, onLookupBusy, ytdlpLimiter } from './ytdlp-limiter';
import { ProcessTimeoutError, runProcess } from './ytdlp-process';
import type { VideoInfo } from '../types';

// Get yt-dlp path from environment, fallback to 'yt-dlp'
const YTDLP_PATH = process.env.YTDLP_PATH || 'yt-dlp';

import { getCache, setCache } from './cache';
import { youtubeVideoId } from './youtube-url';

// Title, length and the replay curve hardly change, and a cold lookup takes
// about 2 s, so remember them for a week.
const INFO_TTL_SECONDS = 7 * 24 * 60 * 60;
const HEATMAP_POINTS = 100;

/**
 * Resample yt-dlp's heatmap ({start_time, end_time, value}[]) to a fixed
 * number of evenly spaced values, rounded to 2 decimals. Null when the
 * video has none (new or rarely watched videos, Shorts, live streams).
 */
export function resampleHeatmap(raw: unknown, duration: number, points = HEATMAP_POINTS): number[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || !(duration > 0)) return null;
  const marks = raw.filter(
    (m): m is { start_time: number; end_time: number; value: number } =>
      m && typeof m.start_time === 'number' && typeof m.end_time === 'number' && typeof m.value === 'number',
  );
  if (marks.length === 0) return null;
  const out: number[] = [];
  for (let k = 0; k < points; k++) {
    const t = ((k + 0.5) / points) * duration;
    const mark = marks.find((m) => t >= m.start_time && t < m.end_time) ?? (t < marks[0]!.start_time ? marks[0] : marks[marks.length - 1]);
    const v = Math.min(1, Math.max(0, mark!.value));
    out.push(Math.round(v * 100) / 100);
  }
  return out;
}

onLookupBusy(() => watchdog.lookupBusy());

// A failed lookup is remembered for a while so the same broken video isn't
// tried again every second. A video that is gone stays gone; a timeout, bot
// check or 403 may clear soon (e.g. after a yt-dlp update), so it is kept
// only briefly.
const PERMANENT_FAILURE_TTL_SECONDS = 10 * 60;
const TRANSIENT_FAILURE_TTL_SECONDS = 2 * 60;

export function failureTtlSeconds(message: string): number {
  if (isTransientYoutubeError(message) || isClientBlockedError(message) || isBotCheckError(message)) {
    return TRANSIENT_FAILURE_TTL_SECONDS;
  }
  return /unavailable|private video|removed|terminated|not available|does not exist|members.only/i.test(message)
    ? PERMANENT_FAILURE_TTL_SECONDS
    : TRANSIENT_FAILURE_TTL_SECONDS;
}

/** One log line when a yt-dlp run is killed, with how busy the limiter is. */
function logKill(what: string, error: unknown): void {
  if (error instanceof ProcessTimeoutError) {
    console.warn(`⌛ yt-dlp ${what} timed out after ${error.seconds}s; killed it and its helpers. ${ytdlpLimiter.describe()}`);
  } else if (error instanceof AbortedError) {
    console.log(`🔌 Client left; stopped yt-dlp ${what}. ${ytdlpLimiter.describe()}`);
  }
}

/**
 * Video information via yt-dlp --dump-json, cached per video ID.
 * Callers pass a validated YouTube watch URL (see youtube-url.ts).
 *
 * Runs through the yt-dlp limiter; requests for the same video at the same
 * time share one run. `signal` is the caller's (the browser request's): when
 * every caller has gone, the run is dropped or killed.
 * Throws QueueFullError when the server is too busy, AbortedError when the
 * caller left.
 */
export async function getVideoInfo(url: string, signal?: AbortSignal): Promise<VideoInfo> {
  const videoId = youtubeVideoId(url);
  const cacheKey = videoId ? `info:${videoId}` : null;
  const cached = cacheKey ? getCache<VideoInfo>(cacheKey) : null;
  if (cached) return cached;
  const failKey = videoId ? `info-fail:${videoId}` : null;
  const failed = failKey ? getCache<{ error: string }>(failKey) : null;
  if (failed) throw new Error(`Failed to fetch video info: ${failed.error}`);

  return ytdlpLimiter.shared(`info:${videoId ?? url}`, 'lookup', async (runSignal) => {
    try {
      return await fetchVideoInfo(url, videoId, runSignal);
    } catch (e) {
      logKill(`info lookup for ${url}`, e);
      if (e instanceof AbortedError) throw e;
      const errorMessage = e instanceof Error ? e.message : String(e);
      if (failKey) setCache(failKey, { error: errorMessage }, failureTtlSeconds(errorMessage));
      watchdog.youtubeError(errorMessage);
      console.error('❌ Failed to fetch/parse video info:', errorMessage);
      throw new Error(`Failed to fetch video info: ${errorMessage}`);
    }
  }, signal);
}

async function fetchVideoInfo(url: string, videoId: string | null, signal: AbortSignal): Promise<VideoInfo> {
  console.log(`🔍 Fetching info for: ${url}`);
  const { stdout: stdoutText, stderr: stderrText, code: exitCode } = await runProcess(YTDLP_PATH, [
    '--dump-json',
    '--no-download',
    '--skip-download',
    '--no-playlist',
    '--no-check-certificate',
    // `--` stops option parsing, so a "URL" like `--update-to=...` can't be
    // smuggled in as a yt-dlp option.
    '--',
    url,
  ], { timeoutMs: LOOKUP_TIMEOUT_MS, signal });

  console.log(`📥 yt-dlp info exited with code ${exitCode}`);
  if (stderrText.trim()) {
    console.log(`⚠️ stderr: ${stderrText}`);
  }

  // Handle case where yt-dlp returns empty output or fails
  if (!stdoutText.trim()) {
    if (exitCode !== 0) {
      throw new Error(`yt-dlp failed with exit code ${exitCode}: ${stderrText}`);
    }
    throw new Error('No video info returned - yt-dlp produced empty output');
  }

  // Even with non-zero exit code, try to parse if we have output
  let info;
  try {
    info = JSON.parse(stdoutText);
  } catch {
    console.error('Raw stdout:', stdoutText.slice(0, 500));
    throw new Error('Invalid JSON response from yt-dlp');
  }

  let thumbnailUrl = info.thumbnail || '';
  if (!thumbnailUrl && info.thumbnails && info.thumbnails.length > 0) {
    // Pick the last one (usually highest quality)
    thumbnailUrl = info.thumbnails[info.thumbnails.length - 1].url;
  }

  const duration = info.duration || 0;
  const result: VideoInfo = {
    title: info.title || 'Unknown Title',
    duration,
    thumbnail: thumbnailUrl,
    channel: info.channel || info.uploader || 'Unknown',
    id: info.id || videoId || undefined,
    heatmap: resampleHeatmap(info.heatmap, duration),
  };
  // Only a clean, complete answer is kept for a week; a degraded one
  // (YouTube half-broken, yt-dlp exiting non-zero) is tried again next time.
  if (videoId && exitCode === 0 && duration > 0) setCache(`info:${videoId}`, result, INFO_TTL_SECONDS);
  return result;
}

/** YouTube search through yt-dlp, cached 24 h. Same limiter rules as getVideoInfo. */
export async function searchVideos(query: string, limit: number = 20, signal?: AbortSignal): Promise<VideoInfo[]> {
  // "BTS " and "bts" are the same search.
  const cacheKey = `search:${query.trim().toLowerCase()}:${limit}`;
  const cached = getCache<VideoInfo[]>(cacheKey);
  if (cached) {
    console.log(`🎯 Cache hit for search: "${query}"`);
    return cached;
  }

  return ytdlpLimiter.shared(cacheKey, 'lookup', async (runSignal) => {
    try {
      return await runSearch(query, limit, cacheKey, runSignal);
    } catch (error) {
      logKill(`search "${query}"`, error);
      if (error instanceof AbortedError) throw error;
      watchdog.youtubeError(error instanceof Error ? error.message : String(error));
      console.error('❌ yt-dlp search error:', error instanceof Error ? error.message : error);
      throw error;
    }
  }, signal);
}

async function runSearch(query: string, limit: number, cacheKey: string, signal: AbortSignal): Promise<VideoInfo[]> {
  console.log(`🔍 Searching YouTube: "${query}" (limit: ${limit})`);
  const { stdout: stdoutText, stderr: stderrText, code: exitCode } = await runProcess(YTDLP_PATH, [
    `ytsearch${limit}:${query}`,
    '--dump-json',
    '--no-download',
    '--skip-download',
    '--ignore-errors',
    '--no-check-certificate',
    '--no-playlist',
    '--flat-playlist',
    '--no-warnings',
    '--quiet',
  ], { timeoutMs: LOOKUP_TIMEOUT_MS, signal });

  console.log(`📥 yt-dlp search exited with code ${exitCode}`);

  if (stdoutText.trim() === '') {
    if (exitCode !== 0) {
      throw new Error(`yt-dlp search failed: ${stderrText}`);
    }
    return [];
  }

  const lines = stdoutText.trim().split('\n');
  console.log(`✅ Found ${lines.length} search results`);

  const results = lines.map(line => {
    try {
      const info = JSON.parse(line);

      let thumbnailUrl = info.thumbnail || '';
      if (!thumbnailUrl && info.thumbnails && info.thumbnails.length > 0) {
        thumbnailUrl = info.thumbnails[info.thumbnails.length - 1].url;
      }

      return {
        title: info.title || 'Unknown Title',
        duration: info.duration || 0,
        thumbnail: thumbnailUrl,
        channel: info.channel || info.uploader || 'Unknown',
        url: info.webpage_url || info.url || (info.id ? `https://www.youtube.com/watch?v=${info.id}` : '')
      };
    } catch (e) {
      console.error('⚠️ Failed to parse a search result line:', e);
      return null;
    }
  }).filter(item => item !== null) as VideoInfo[];

  // Cache results for 24 hours
  setCache(cacheKey, results, 24 * 60 * 60);
  return results;
}

export { QueueFullError, AbortedError };

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Hard ceiling on a single yt-dlp invocation so a wedged process can't stall
// an entire generation job forever.
const DOWNLOAD_TIMEOUT_MS = 4 * 60 * 1000;

// Ceiling across all retries and client fallbacks for one segment. Without this,
// repeated timeouts could chain into tens of minutes on a single song.
const SEGMENT_BUDGET_MS = 8 * 60 * 1000;

// Wait before retrying a transient error: this, then twice this. Tests shrink it.
const RETRY_BACKOFF_MS = Number(process.env.YTDLP_RETRY_BACKOFF_MS) || 5000;

// YouTube periodically breaks extraction for whichever player client yt-dlp
// picks by default (the default client's media URLs start returning 403).
// Trying a couple of alternates keeps downloads working during the window
// between YouTube's change and a yt-dlp release that handles it.
// `null` means "let yt-dlp choose", which is the fast path that normally works.
const PLAYER_CLIENT_FALLBACKS: (string | null)[] = [null, 'web_embedded', 'tv_embedded', 'mweb'];

// YouTube's anti-bot challenge and its own rate-limit cooldown are transient -
// a short backoff and retry often succeeds where an immediate retry wouldn't.
export { isBotCheckError };

export function isTransientYoutubeError(message: string): boolean {
  return /sign in to confirm you.?re not a bot/i.test(message) ||
    /rate-limited by youtube/i.test(message) ||
    /content isn.?t available, try again later/i.test(message) ||
    /too many requests/i.test(message) ||
    /HTTP Error 5\d\d/i.test(message) ||
    /timed out|timeout/i.test(message);
}

// Symptoms of the current player client being blocked or broken rather than the
// video being unavailable. A different client usually succeeds immediately, so
// these are worth a fallback rather than a backoff.
// Note: `--download-sections` hands the media URL to ffmpeg, so a 403 there
// surfaces only as "ffmpeg exited with code 8".
export function isClientBlockedError(message: string): boolean {
  return /HTTP Error 403|403 Forbidden/i.test(message) ||
    /ffmpeg exited with code 8/i.test(message) ||
    /requested format is not available/i.test(message) ||
    /unable to download video data/i.test(message) ||
    /only images are available/i.test(message) ||
    /the page needs to be reloaded/i.test(message) ||
    /po token/i.test(message) ||
    /sabr/i.test(message);
}

/**
 * Download a specific segment of audio from a YouTube video
 * Uses yt-dlp's --download-sections to only download the required portion
 * Post-processes with ffmpeg to trim container cue-point rounding excess
 *
 * Resilience has two layers: transient bot-check/rate-limit failures get a
 * backoff and retry on the same client, while failures that look like the
 * client itself being blocked move on to the next client in the fallback list.
 */
export async function downloadSegment(
  url: string,
  startTime: string,
  endTime: string,
  outputPath: string,
  maxRetries: number = 2
): Promise<void> {
  let lastError: Error = new Error('Download failed');
  // Once YouTube has bot-checked this song, that is the real reason it
  // failed, even if a fallback client then fails differently.
  let botError: Error | null = null;
  let deadline = Date.now() + SEGMENT_BUDGET_MS;

  for (const playerClient of PLAYER_CLIENT_FALLBACKS) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (Date.now() >= deadline) {
        console.warn(`⌛ Giving up on ${url} after ${SEGMENT_BUDGET_MS / 60000} minutes`);
        throw botError ?? lastError;
      }

      try {
        // Time spent waiting for a free yt-dlp slot isn't this song's fault,
        // so it doesn't count against its budget.
        const queuedAt = Date.now();
        await ytdlpLimiter.run('download', () => {
          deadline += Date.now() - queuedAt;
          return attemptDownloadSegment(url, startTime, endTime, outputPath, playerClient);
        });
        if (playerClient) {
          console.log(`✅ Downloaded ${url} using fallback player client "${playerClient}"`);
        }
        return;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));

        // A bot check is retried on the default client only. If it persists,
        // each fallback client gets one quick try: the embedded clients are
        // sometimes let through, and retrying them all would cost minutes
        // per song while YouTube blocks the server.
        const botCheck = isBotCheckError(lastError.message);
        if (botCheck) botError ??= lastError;
        if (isTransientYoutubeError(lastError.message) && (!botCheck || playerClient === null) &&
            attempt < maxRetries && Date.now() + RETRY_BACKOFF_MS * (attempt + 1) < deadline) {
          const backoffMs = RETRY_BACKOFF_MS * (attempt + 1);
          console.warn(`⏳ Transient YouTube error for ${url}, retrying in ${backoffMs / 1000}s (attempt ${attempt + 1}/${maxRetries})`);
          await sleep(backoffMs);
          continue;
        }

        if (isClientBlockedError(lastError.message) || botCheck) {
          console.warn(`🔁 Player client "${playerClient ?? 'default'}" blocked for ${url}, trying next client`);
        } else if (!botError) {
          // Genuinely unavailable video (private, deleted, geo-blocked):
          // no client or retry will help.
          throw lastError;
        }
        // (After a bot check, a fallback client failing for its own reasons,
        // such as embedding being disabled, just moves on to the next one.)
        break;
      }
    }
  }

  throw botError ?? lastError;
}

async function attemptDownloadSegment(
  url: string,
  startTime: string,
  endTime: string,
  outputPath: string,
  playerClient: string | null = null
): Promise<void> {
  const sectionArg = `*${startTime}-${endTime}`;

  const args = [
    '--download-sections', sectionArg,
    '-x',                    // Extract audio
    '--audio-format', 'mp3', // Convert to MP3
    '-o', outputPath,        // Output path
    '--no-playlist',         // Don't download playlists
    '--quiet',               // Less output
    '--no-warnings',
    // Let yt-dlp absorb brief network/CDN hiccups before we fall back
    '--retries', '3',
    '--fragment-retries', '3',
    '--extractor-retries', '2',
    '--socket-timeout', '30',
  ];

  if (playerClient) {
    args.push('--extractor-args', `youtube:player_client=${playerClient}`);
  }

  // `--` stops option parsing, so a user-supplied URL can never be read as a yt-dlp option.
  args.push('--', url);

  console.log(`Downloading segment: ${startTime} - ${endTime} from ${url}${playerClient ? ` [client: ${playerClient}]` : ''}`);

  let result;
  try {
    // On timeout the whole process group goes: yt-dlp, its deno helper and ffmpeg.
    result = await runProcess(YTDLP_PATH, args, { timeoutMs: DOWNLOAD_TIMEOUT_MS });
  } catch (error) {
    logKill(`download of ${url}`, error);
    throw error;
  }
  if (result.code !== 0) {
    throw new Error(`yt-dlp download failed: ${result.stderr}`);
  }

  // Trim excess duration caused by container cue-point rounding
  try {
    await trimSegmentToExactDuration(outputPath, startTime, endTime);
  } catch (err) {
    console.warn(`Failed to trim segment ${outputPath}:`, err);
  }
}

/**
 * Trim a downloaded MP3 segment to its exact expected duration.
 * yt-dlp --download-sections often starts from the nearest container cue point
 * (which can be up to ~10 seconds earlier), so we trim the excess from the start.
 */
async function trimSegmentToExactDuration(
  filePath: string,
  startTime: string,
  endTime: string
): Promise<void> {
  const expectedDuration = parseTimeToSeconds(endTime) - parseTimeToSeconds(startTime);
  const trimmedPath = filePath.replace('.mp3', '_trimmed.mp3');
  
  // Get actual duration using ffprobe
  const durationStr = await new Promise<string>((resolve, reject) => {
    const probe = spawn('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath
    ]);
    
    let output = '';
    probe.stdout.on('data', (data) => {
      output += data.toString();
    });
    
    // A spawn failure must settle too: this runs inside a yt-dlp limiter slot.
    probe.on('error', reject);
    probe.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`ffprobe failed with code ${code}`));
        return;
      }
      resolve(output.trim());
    });
  });
  
  const actualDuration = parseFloat(durationStr);
  const excess = actualDuration - expectedDuration;
  
  // Only trim if there's meaningful excess (> 0.5s)
  if (excess > 0.5 && expectedDuration > 0 && actualDuration > 0) {
    console.log(`Trimming ${excess.toFixed(2)}s from start of ${filePath} (actual: ${actualDuration.toFixed(2)}s, expected: ${expectedDuration.toFixed(2)}s)`);
    
    await new Promise<void>((resolve, reject) => {
      const args = [
        '-y',
        '-i', filePath,
        '-ss', excess.toFixed(3),
        '-t', expectedDuration.toFixed(3),
        '-c:a', 'libmp3lame',
        '-q:a', '2',
        '-ar', '44100',
        '-ac', '2',
        trimmedPath
      ];
      
      const trimProcess = spawn('ffmpeg', args);
      let stderr = '';
      
      trimProcess.stderr.on('data', (data) => {
        stderr += data.toString();
      });
      
      trimProcess.on('error', reject);
      trimProcess.on('close', async (trimCode) => {
        if (trimCode !== 0) {
          reject(new Error(`ffmpeg trim failed: ${stderr}`));
          return;
        }
        
        try {
          await unlink(filePath);
          await Bun.write(filePath, Bun.file(trimmedPath));
          await unlink(trimmedPath);
        } catch (e) {
          reject(e);
          return;
        }
        
        resolve();
      });
    });
  }
}

/**
 * Parse time string (SS, MM:SS or HH:MM:SS) to seconds.
 * The frontend accepts plain seconds ("90"), so those must parse too.
 */
export function parseTimeToSeconds(time: string): number {
  const parts = time.split(':').map(Number);
  if (parts.length === 1) {
    return parts[0] || 0;
  } else if (parts.length === 2) {
    return (parts[0] ?? 0) * 60 + (parts[1] ?? 0);
  } else if (parts.length === 3) {
    return (parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0);
  }
  return 0;
}

/**
 * Format seconds to MM:SS or HH:MM:SS
 */
export function formatSecondsToTime(seconds: number): string {
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}
