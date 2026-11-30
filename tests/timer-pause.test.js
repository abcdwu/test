import test from 'node:test';
import assert from 'node:assert/strict';
import { QuizTimer } from '../common.js';
for (const mode of ['natural', 'countdown']) {
  test(`${mode}: repeated pauses, reload, background time, and stop exclude rest`, () => {
    let now = 1000;
    let timer = new QuizTimer(mode, 20, () => now);
    now += 15999;
    assert.equal(timer.pause(), true);
    assert.equal(timer.pause(), false);
    const display = timer.displaySeconds;
    now += 86400000;
    assert.equal(timer.elapsedMs, 15999);
    assert.equal(timer.displaySeconds, display);
    assert.equal(timer.expired, false);
    timer = QuizTimer.restore(timer.snapshot(), () => now);
    now += 300000;
    assert.equal(timer.elapsedMs, 15999);
    assert.equal(timer.resume(), true);
    assert.equal(timer.resume(), false);
    now += 20001;
    assert.equal(timer.elapsedMs, 36000);
    const snapshot = timer.snapshot();
    now += 5000;
    timer = QuizTimer.restore(snapshot, () => now);
    assert.equal(timer.elapsedMs, 41000);
    timer.pause(); now += 10000; timer.resume(); now += 1000;
    timer.stop(); timer.stop(); now += 999999;
    assert.equal(timer.elapsedMs, 42000);
    assert.equal(timer.resume(), false);
    assert.equal(timer.pause(), false);
    assert.equal(QuizTimer.restore(timer.snapshot(), () => now).elapsedMs, 42000);
  });
}
test('countdown can pause one millisecond before deadline, but never at or after zero', () => {
  let now = 1000;
  const timer = new QuizTimer('countdown', 1, () => now);
  now += 107999; timer.pause(); now += 999999;
  assert.equal(timer.displaySeconds, 1); assert.equal(timer.expired, false);
  timer.resume(); now++;
  assert.equal(timer.expired, true); assert.equal(timer.pause(), false);
  assert.equal(timer.displaySeconds, 0);
});
test('backward clock changes never reduce observed effective time, including reload', () => {
  let now = 10000;
  let timer = new QuizTimer('natural', 1, () => now);
  now += 2000; assert.equal(timer.elapsedMs, 2000);
  now -= 5000; assert.equal(timer.elapsedMs, 2000);
  timer.pause(); now -= 5000;
  timer = QuizTimer.restore(timer.snapshot(), () => now);
  assert.equal(timer.elapsedMs, 2000); timer.resume(); now += 1000;
  assert.equal(timer.elapsedMs, 3000);
});
test('invalid timer recovery is rejected', () => {
  for (const value of [null, {}, { mode: 'natural', elapsedMs: -1 }]) assert.throws(() => QuizTimer.restore(value));
});
