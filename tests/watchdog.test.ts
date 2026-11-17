import { describe, expect, test } from 'bun:test';
import {
  BOT_CHECKS_TO_ALERT,
  REMINDER_MS,
  STUCK_JOB_MS,
  WINDOW_MS,
  createWatchdog,
} from '../src/services/watchdog';

const BOT = 'ERROR: [youtube] abc: Sign in to confirm you’re not a bot. This helps protect our community.';

function setup() {
  let t = 1_000_000_000;
  const sent: string[] = [];
  const dog = createWatchdog({ now: () => t, send: async (text) => { sent.push(text); } });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { dog, sent, settle, advance: (ms: number) => { t += ms; }, now: () => t };
}

describe('watchdog', () => {
  test('stays quiet below the bot-check threshold', async () => {
    const { dog, sent, settle } = setup();
    for (let i = 0; i < BOT_CHECKS_TO_ALERT - 1; i++) dog.youtubeError(BOT);
    await settle();
    expect(sent).toEqual([]);
  });

  test('counts bot-checked songs from mixes', async () => {
    const { dog, sent, settle } = setup();
    for (let i = 0; i < BOT_CHECKS_TO_ALERT; i++) dog.song(false, BOT);
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('bot-checking');
  });

  test('ignores errors that are not bot checks', async () => {
    const { dog, sent, settle } = setup();
    for (let i = 0; i < 20; i++) dog.youtubeError('ERROR: Video unavailable');
    await settle();
    expect(sent).toEqual([]);
  });

  test('alerts once when YouTube starts bot-checking, then reminds, then reports recovery', async () => {
    const { dog, sent, settle, advance } = setup();
    for (let i = 0; i < BOT_CHECKS_TO_ALERT + 5; i++) dog.youtubeError(BOT);
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("hosts can't get their mixes");
    expect(sent[0]).toContain('bot-checking');

    // Still blocked a few hours later: one reminder.
    advance(REMINDER_MS);
    for (let i = 0; i < BOT_CHECKS_TO_ALERT; i++) dog.youtubeError(BOT);
    await settle();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('still failing');

    // Quiet for a whole window, with songs downloading again.
    advance(WINDOW_MS + 1);
    dog.song(true);
    await dog.check();
    expect(sent).toHaveLength(3);
    expect(sent[2]).toContain('working again');

    await dog.check();
    expect(sent).toHaveLength(3);
  });

  test('alerts when most songs fail, naming the most common error', async () => {
    const { dog, sent, settle } = setup();
    for (let i = 0; i < 4; i++) dog.song(true);
    for (let i = 0; i < 6; i++) dog.song(false, 'ERROR: unable to download video data: HTTP Error 403: Forbidden');
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('6 of 10 songs failed');
    expect(sent[0]).toContain('HTTP 403');
    expect(sent[0]).toContain('yt-dlp may need an update');
  });

  test('alerts when two whole mixes fail', async () => {
    const { dog, sent, settle } = setup();
    dog.mix(false, 'All segments failed to download');
    await settle();
    expect(sent).toEqual([]);
    dog.mix(false, 'All segments failed to download');
    await settle();
    expect(sent).toHaveLength(1);
  });

  test('a few failures among many good songs are normal', async () => {
    const { dog, sent, settle } = setup();
    for (let i = 0; i < 30; i++) dog.song(true);
    for (let i = 0; i < 5; i++) dog.song(false, 'ERROR: Video unavailable');
    dog.mix(true);
    await settle();
    expect(sent).toEqual([]);
  });

  test('reports a mix stuck processing, once', async () => {
    const { dog, sent, advance, now } = setup();
    const jobs = new Map([['abcdef12-job', { status: 'processing', startedAt: now() }]]);
    dog.watchJobs(() => jobs.entries());
    await dog.check();
    expect(sent).toEqual([]);
    advance(STUCK_JOB_MS + 60_000);
    await dog.check();
    await dog.check();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('abcdef12');
  });

  test('reports a failed yt-dlp update at most once a day', async () => {
    const { dog, sent, settle, advance } = setup();
    dog.ytdlpUpdateFailed('network unreachable');
    dog.ytdlpUpdateFailed('network unreachable');
    await settle();
    expect(sent).toHaveLength(1);
    advance(24 * 60 * 60 * 1000);
    dog.ytdlpUpdateFailed('network unreachable');
    await settle();
    expect(sent).toHaveLength(2);
  });

  test('a failing Telegram send never throws into the app', async () => {
    const dog = createWatchdog({ send: async () => { throw new Error('telegram down'); } });
    for (let i = 0; i < BOT_CHECKS_TO_ALERT; i++) dog.youtubeError(BOT);
    await dog.check();
  });
});
