import { spawn } from 'child_process';
import { AbortedError } from './ytdlp-limiter';

export class ProcessTimeoutError extends Error {
  constructor(public seconds: number) {
    // "timed out" is what isTransientYoutubeError looks for.
    super(`yt-dlp timed out after ${seconds}s`);
    this.name = 'ProcessTimeoutError';
  }
}

export interface ProcessResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

/** SIGKILL everything in the process group led by `pid`. */
function killGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // ESRCH: the group has already exited, the normal case.
  }
}

/**
 * Run a command in its own process group and collect its output.
 *
 * yt-dlp starts helpers (a deno process per video to solve YouTube's JS
 * challenge, ffmpeg for downloads). Killing only yt-dlp would leave those
 * running, so on timeout or abort the whole group gets SIGKILL. The group is
 * also killed after a normal exit, in case a helper was left behind.
 *
 * The promise settles only once the process has exited (its output pipes have
 * closed), so a limiter slot held for it is never freed early.
 */
export function runProcess(
  cmd: string,
  args: string[],
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ProcessResult> {
  const { timeoutMs, signal } = opts;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AbortedError());
      return;
    }

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(new Error(`Failed to run ${cmd}: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout!.on('data', (d: Buffer) => out.push(d));
    child.stderr!.on('data', (d: Buffer) => err.push(d));

    let killedFor: 'timeout' | 'abort' | null = null;
    const kill = (why: 'timeout' | 'abort') => {
      if (killedFor) return;
      killedFor = why;
      killGroup(child.pid);
    };
    const timer = timeoutMs ? setTimeout(() => kill('timeout'), timeoutMs) : undefined;
    const onAbort = () => kill('abort');
    signal?.addEventListener('abort', onAbort, { once: true });

    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      killGroup(child.pid);
      fn();
    };

    // A spawn failure (missing binary, EACCES) must settle too, or the slot leaks.
    child.on('error', (e) => finish(() => reject(new Error(`Failed to run ${cmd}: ${e.message}`))));
    // A helper left holding the output pipes would delay 'close' until the
    // timeout; once yt-dlp itself has exited, nothing in its group is needed.
    child.on('exit', () => killGroup(child.pid));
    child.on('close', (code) =>
      finish(() => {
        if (killedFor === 'timeout') reject(new ProcessTimeoutError(Math.round(timeoutMs! / 1000)));
        else if (killedFor === 'abort') reject(new AbortedError());
        else resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), code });
      }),
    );
  });
}
