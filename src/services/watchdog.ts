/**
 * Watchdog: notices when hosts can't get their mixes and tells the owner on
 * Telegram.
 *
 * It watches what the app already sees, in memory:
 * - YouTube's "Sign in to confirm you're not a bot" check
 * - songs failing to download (403s, timeouts, ...), and whole mixes failing
 * - mixes stuck "processing" for far too long
 * - yt-dlp failing to update itself
 *
 * One message when a problem starts, a reminder every few hours while it
 * lasts, and one when it clears. Without TELEGRAM_BOT_TOKEN and
 * TELEGRAM_CHAT_ID it only logs.
 *
 * The site being down entirely can't be seen from in here; that is
 * scripts/healthcheck.sh's job.
 */

const MINUTE = 60 * 1000;
export const WINDOW_MS = 30 * MINUTE;
export const REMINDER_MS = 3 * 60 * MINUTE;
export const STUCK_JOB_MS = 90 * MINUTE;
const TICK_MS = 5 * MINUTE;

// Thresholds, over the last WINDOW_MS.
export const BOT_CHECKS_TO_ALERT = 5;
export const FAILED_MIXES_TO_ALERT = 2;
// Lookups answered "busy" (503) in the window before we tell the owner.
export const BUSY_LOOKUPS_TO_ALERT = 20;
export const SONGS_FOR_RATE = 10;
export const FAILED_SONG_RATE = 0.5;

const SITE = 'kpopgenerator.cloud';

export function isBotCheckError(message: string): boolean {
  return /sign in to confirm you.?re not a bot/i.test(message);
}

type Send = (text: string) => Promise<void>;
type Event = { at: number; ok: boolean; reason?: string };
interface JobLike { status: string; startedAt: number }

export function createWatchdog(opts: { send?: Send; now?: () => number } = {}) {
  const send = opts.send ?? sendTelegram;
  const now = opts.now ?? Date.now;

  let botChecks: number[] = [];
  let songs: Event[] = [];
  let mixes: Event[] = [];
  let busyLookups: number[] = [];
  let jobSource: () => Iterable<[string, JobLike]> = () => [];
  // Problems currently alerted on: kind -> when we last messaged about it.
  const active = new Map<string, number>();
  const stuckReported = new Set<string>();

  const prune = () => {
    const since = now() - WINDOW_MS;
    botChecks = botChecks.filter((t) => t >= since);
    songs = songs.filter((e) => e.at >= since);
    mixes = mixes.filter((e) => e.at >= since);
    busyLookups = busyLookups.filter((t) => t >= since);
  };

  function notify(text: string): Promise<void> {
    console.warn(`🐶 Watchdog: ${text.replace(/\n/g, ' | ')}`);
    // Only the message: a fetch error can carry the request URL, which holds the bot token.
    return send(text).catch((error) => console.error('Watchdog could not send its alert:', error instanceof Error ? error.message : String(error)));
  }

  function downloadsSummary() {
    const failedSongs = songs.filter((e) => !e.ok);
    const failedMixes = mixes.filter((e) => !e.ok).length;
    const reasons = new Map<string, number>();
    for (const e of failedSongs) {
      const r = shortReason(e.reason ?? '');
      reasons.set(r, (reasons.get(r) ?? 0) + 1);
    }
    const top = [...reasons].sort((a, b) => b[1] - a[1])[0]?.[0];
    const failing =
      botChecks.length >= BOT_CHECKS_TO_ALERT ||
      failedMixes >= FAILED_MIXES_TO_ALERT ||
      (songs.length >= SONGS_FOR_RATE && failedSongs.length / songs.length >= FAILED_SONG_RATE);
    const quiet = botChecks.length === 0 && failedMixes === 0 &&
      (songs.length === 0 || failedSongs.length / songs.length < FAILED_SONG_RATE / 2);
    const stats = `Last 30 min: ${failedSongs.length} of ${songs.length} songs failed, ` +
      `${failedMixes} of ${mixes.length} mixes failed, ${botChecks.length} bot checks.`;
    return { failing, quiet, stats, top, bot: botChecks.length > 0 || top === 'YouTube bot check' };
  }

  /** Look at everything and send whatever is due. */
  async function check(): Promise<void> {
    prune();
    const t = now();
    const d = downloadsSummary();
    const since = active.get('downloads');

    if (d.failing && since === undefined) {
      active.set('downloads', t);
      await notify(
        `⚠️ ${SITE}: hosts can't get their mixes\n${d.stats}` +
        (d.top ? `\nMost common error: ${d.top}` : '') +
        (d.bot
          ? '\nYouTube is bot-checking the server. This usually clears by itself within an hour or two.'
          : '\nIf these are 403 errors, yt-dlp may need an update (admin page → update yt-dlp).'),
      );
    } else if (d.failing && since !== undefined && t - since >= REMINDER_MS) {
      active.set('downloads', t);
      await notify(`⚠️ ${SITE}: still failing\n${d.stats}` + (d.top ? `\nMost common error: ${d.top}` : ''));
    } else if (!d.failing && d.quiet && since !== undefined) {
      active.delete('downloads');
      await notify(`✅ ${SITE}: downloads are working again.\n${d.stats}`);
    }

    const busySince = active.get('busy');
    if (busyLookups.length >= BUSY_LOOKUPS_TO_ALERT && (busySince === undefined || t - busySince >= REMINDER_MS)) {
      active.set('busy', t);
      await notify(
        `🚦 ${SITE}: the server is turning song lookups away (${busyLookups.length} "busy" answers in 30 min). ` +
        'yt-dlp is at its limit of processes at once: YouTube may be slow, or someone is loading a huge mix. ' +
        'Check the logs: journalctl -u kpop-generator | grep yt-dlp',
      );
    } else if (busyLookups.length === 0 && busySince !== undefined) {
      active.delete('busy');
    }

    for (const [id, job] of jobSource()) {
      if (job.status === 'processing' && t - job.startedAt > STUCK_JOB_MS && !stuckReported.has(id)) {
        stuckReported.add(id);
        await notify(`⏳ ${SITE}: a mix has been processing for ${Math.round((t - job.startedAt) / MINUTE)} min (job ${id.slice(0, 8)}). Check the logs: journalctl -u kpop-generator`);
      }
    }
  }

  return {
    /** A failed video info lookup or search. Only bot checks count. */
    youtubeError(message: string) {
      if (!isBotCheckError(message)) return;
      botChecks.push(now());
      void check();
    },
    /** A lookup or search was answered "busy" (503): yt-dlp is at its limit. */
    lookupBusy() {
      busyLookups.push(now());
      void check();
    },
    /** A song in a mix finished downloading, or was skipped. */
    song(ok: boolean, reason?: string) {
      songs.push({ at: now(), ok, reason });
      // Counted per song, not per yt-dlp attempt (one song makes up to six).
      if (!ok && reason && isBotCheckError(reason)) botChecks.push(now());
      if (!ok) void check();
    },
    /** A mix finished, or failed completely. */
    mix(ok: boolean, reason?: string) {
      mixes.push({ at: now(), ok, reason });
      void check();
    },
    /** yt-dlp couldn't update itself. Once a day at most. */
    ytdlpUpdateFailed(error: string) {
      const last = active.get('ytdlp-update');
      if (last !== undefined && now() - last < 24 * 60 * MINUTE) return;
      active.set('ytdlp-update', now());
      void notify(`⚠️ ${SITE}: yt-dlp failed to update itself. If downloads start failing with 403 errors, this is why.\n${error.slice(0, 300)}`);
    },
    ytdlpUpdated() {
      active.delete('ytdlp-update');
    },
    watchJobs(source: () => Iterable<[string, JobLike]>) {
      jobSource = source;
    },
    check,
    /** Re-check on a timer, so recovery and stuck mixes are noticed too. */
    start() {
      const timer = setInterval(() => void check(), TICK_MS);
      timer.unref?.();
      if (!telegramConfigured()) console.log('ℹ️ Watchdog: TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID not set; alerts only go to the log');
    },
  };
}

function shortReason(reason: string): string {
  if (isBotCheckError(reason)) return 'YouTube bot check';
  if (/403|forbidden/i.test(reason)) return 'HTTP 403 from YouTube';
  if (/timed out|timeout/i.test(reason)) return 'yt-dlp timed out';
  if (/too many requests|429|rate-limited/i.test(reason)) return 'YouTube rate limit';
  return reason.replace(/\s+/g, ' ').slice(0, 120) || 'unknown';
}

function telegramConfigured(): boolean {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
}

export async function sendTelegram(text: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  let res: Response;
  try {
    res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    // Rethrown without the original, whose details include the URL with the token.
    throw new Error(`Telegram request failed (${error instanceof Error ? error.name : 'error'})`);
  }
  if (!res.ok) throw new Error(`Telegram answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

/** The app's one watchdog. */
export const watchdog = createWatchdog();
