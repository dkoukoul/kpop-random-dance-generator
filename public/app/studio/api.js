/** Every server call the mix builder makes, in one place. */

/** fetch + JSON with a timeout; throws an Error with the server's message. */
export async function request(url, { method = "GET", body, timeoutMs = 20000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const error = new Error((data && data.error) || `Request failed (${res.status})`);
      error.status = res.status;
      // Seconds the server asks us to wait before trying again (503 when busy).
      const retryAfter = Number(res.headers.get("Retry-After"));
      if (retryAfter > 0) error.retryAfter = retryAfter;
      throw error;
    }
    return data;
  } catch (error) {
    if (error.name === "AbortError") throw new Error("The server took too long to answer.");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * request(), but a "server busy" answer (503) is waited out and tried again,
 * as the server's Retry-After asks, until `maxWaitMs` has passed. `onBusy`
 * is called before each wait, to show the user it's still coming; if it
 * returns false, nobody wants the answer any more and we stop.
 *
 * @param {string} url
 * @param {{ method?: string, body?: unknown, timeoutMs?: number }} [options]
 * @param {{ maxWaitMs?: number, onBusy?: () => boolean | void }} [patience]
 */
export async function requestPatiently(url, options = {}, { maxWaitMs = 60000, onBusy } = {}) {
  const started = Date.now();
  for (;;) {
    try {
      return await request(url, options);
    } catch (error) {
      if (error.status !== 503) throw error;
      // Capped, plus a little jitter so many tabs don't come back in step.
      const delay = Math.min(error.retryAfter || 5, 30) * 1000 + Math.random() * 1000;
      if (Date.now() - started + delay > maxWaitMs) throw error;
      if (onBusy?.() === false) throw error;
      await wait(delay);
    }
  }
}

/**
 * Runs at most `size` jobs at once; the next starts only when one finishes.
 * Jobs have a key, so a waiting job can be moved to the front later.
 */
export function createPool(size) {
  const queue = [];
  let active = 0;

  function next() {
    while (active < size && queue.length) {
      const job = queue.shift();
      active++;
      Promise.resolve()
        .then(job.run)
        .then(job.resolve, job.reject)
        .finally(() => {
          active--;
          next();
        });
    }
  }

  return {
    /** Queue `run`; with `first`, ahead of everything waiting. */
    add(key, run, { first = false } = {}) {
      return new Promise((resolve, reject) => {
        const job = { key, run, resolve, reject };
        if (first) queue.unshift(job);
        else queue.push(job);
        next();
      });
    },
    /** Move a job that is still waiting to the front. */
    prioritize(key) {
      const i = queue.findIndex((job) => job.key === key);
      if (i > 0) queue.unshift(...queue.splice(i, 1));
    },
    get waiting() {
      return queue.length;
    },
  };
}

export function trackVisit() {
  return fetch("/api/visit", { method: "POST" }).catch(() => {});
}

export async function loadVersion() {
  const pkg = await request("/package.json");
  return pkg && typeof pkg.version === "string" ? pkg.version : null;
}

export function sendContact({ email, message, website }) {
  return request("/api/contact", { method: "POST", body: { email, message, website } });
}
