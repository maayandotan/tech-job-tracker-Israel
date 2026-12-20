// Sliding-window rate limiter: at most `limit` calls start in any `windowMs` window.
// Callers await acquire() before each request; extra calls wait in FIFO order.
export function createRateLimiter({ limit, windowMs, now = Date.now, sleep = defaultSleep }) {
  const starts = [];
  let chain = Promise.resolve();

  async function waitForSlot() {
    for (;;) {
      const t = now();
      while (starts.length && t - starts[0] >= windowMs) starts.shift();
      if (starts.length < limit) {
        starts.push(t);
        return;
      }
      await sleep(windowMs - (t - starts[0]) + 10);
    }
  }

  return {
    acquire() {
      const slot = chain.then(waitForSlot);
      chain = slot.catch(() => {});
      return slot;
    },
    get pending() {
      return starts.length;
    }
  };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Reads the server's suggested wait ("retryDelay":"34s" / "retry in 33.4s") from a Gemini error.
export function retryDelayMs(serializedError) {
  const m =
    serializedError.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/) ||
    serializedError.match(/retry in (?:(\d+)m)?(\d+(?:\.\d+)?)s/i);
  if (!m) return null;
  if (m.length === 2) return Math.ceil(Number(m[1]) * 1000);
  return Math.ceil((Number(m[1] || 0) * 60 + Number(m[2])) * 1000);
}

// A per-day quota cannot recover within minutes, so retrying only burns time.
export function isDailyQuotaError(serializedError) {
  return /PerDay/i.test(serializedError) || /requests per day/i.test(serializedError);
}
