import test from "node:test";
import assert from "node:assert/strict";
import { createRateLimiter, retryDelayMs, isDailyQuotaError } from "../rate_limiter.js";

function fakeClock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms) => { t += ms; }
  };
}

test("limiter lets at most `limit` calls start per window", async () => {
  const clock = fakeClock();
  const limiter = createRateLimiter({ limit: 3, windowMs: 60_000, ...clock });
  const starts = [];
  await Promise.all(Array.from({ length: 7 }, () => limiter.acquire().then(() => starts.push(clock.now()))));
  assert.equal(starts.length, 7);
  for (const s of starts) {
    const inWindow = starts.filter((x) => x >= s && x < s + 60_000).length;
    assert.ok(inWindow <= 3, `window starting at ${s} has ${inWindow} calls`);
  }
  assert.deepEqual(starts.slice(0, 3), [0, 0, 0]);
  assert.ok(starts[3] >= 60_000);
});

test("retryDelayMs reads Gemini's suggested wait", () => {
  assert.equal(retryDelayMs('{"retryDelay":"34s"}'), 34_000);
  assert.equal(retryDelayMs("Please retry in 33.45s."), 33_450);
  assert.equal(retryDelayMs("Please retry in 17m43.7s."), 1_063_700);
  assert.equal(retryDelayMs("no hint"), null);
});

test("daily quota errors are recognised", () => {
  assert.ok(isDailyQuotaError('"quotaId":"GenerateRequestsPerDayPerProjectPerModel-FreeTier"'));
  assert.ok(!isDailyQuotaError('"quotaId":"GenerateRequestsPerMinutePerProjectPerModel-FreeTier"'));
});
