const { chromium } = require('playwright');
const { routeBank } = require('./bank-fixture.cjs');
const assert = require('node:assert/strict');
const origin = process.env.MBE_TEST_ORIGIN || 'http://127.0.0.1:8086';
const questions = Array.from({ length: 20 }, (_, i) => ({ id: `pause-${i}`, subject: 'torts', stem: `Pause regression question ${i}`, choices: ['A rule', 'B rule', 'C rule', 'D rule'], answer: 'A', explanation: 'Original explanation' }));
(async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  try {
    for (const [width, height, study, mode] of [[1440,1000,'exam','natural'], [390,844,'exam','countdown'], [820,1180,'tutor','natural']]) {
      const context = await browser.newContext({ viewport: { width, height }, hasTouch: width < 1000 });
      await routeBank(context, questions); await context.route('**/cloud-config.json*', r => r.fulfill({ json: {} }));
      const page = await context.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message));
      await page.clock.install(); await page.goto(origin); await page.locator('#start').waitFor();
      await page.locator('#study-mode').selectOption(study); if (study === 'exam') await page.locator('#timer-mode').selectOption(mode);
      await page.locator('#question-count').fill('20'); await page.locator('#start').click();
      // The requested case: answer question 12, flag it and exclude a choice.
      await page.locator('[data-jump="11"]').dispatchEvent('click');
      await page.locator('[data-choice="0"]').click(); await page.locator('#flag-question').click(); await page.locator('[data-exclude="2"]').click();
      if (study === 'tutor') await page.locator('#check-answer').click();
      await page.clock.fastForward(15000); await page.locator('#pause-quiz').click();
      const frozen = await page.locator('#clock').textContent();
      await page.clock.fastForward(3600000);
      assert.equal(await page.locator('#clock').textContent(), frozen);
      assert.equal(await page.locator('#pause-overlay').isVisible(), true);
      assert.equal(await page.locator('main').evaluate(el => el.inert), true);
      assert.equal(await page.locator('.question').first().isVisible(), false);
      for (const selector of ['[data-choice="1"]', '[data-jump="0"]', '#next', '#end-test', '#exit']) await page.locator(selector).dispatchEvent('click');
      await page.keyboard.press('Escape'); await page.keyboard.press('ArrowRight'); await page.keyboard.press('1'); await page.keyboard.press('Tab');
      assert.equal(await page.locator('#resume-quiz').evaluate(el => el === document.activeElement), true);
      assert.equal(await page.locator('[data-choice="0"]').getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('[data-jump="11"]').getAttribute('aria-current'), 'step');
      page.on('dialog', d => d.accept()); await page.reload(); await page.locator('#resume-quiz').waitFor();
      assert.equal(await page.locator('#clock').textContent(), frozen);
      await page.locator('#resume-quiz').click();
      assert.equal(await page.locator('[data-choice="0"]').getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('#flag-question').getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('[data-exclude="2"]').getAttribute('aria-pressed'), 'true');
      if (study === 'tutor') assert.equal(await page.locator('[data-choice="0"]').isDisabled(), true);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      await page.clock.fastForward(5000);
      const runningClock = await page.locator('#clock').textContent();
      await page.reload(); await page.locator('#pause-quiz').waitFor();
      assert.equal(await page.locator('#pause-overlay').count(), 0);
      const seconds = text => text.split(':').reduce((n, v) => n * 60 + Number(v), 0);
      const recoveredClock = await page.locator('#clock').textContent();
      assert.ok(mode === 'countdown' ? seconds(recoveredClock) <= seconds(runningClock) : seconds(recoveredClock) >= seconds(runningClock), 'running reload includes time spent loading');
      if (mode === 'countdown') {
        await page.clock.fastForward(2160000); await page.locator('#session-rate').waitFor();
      } else {
        await page.locator('#end-test').dispatchEvent('click'); await page.locator('#session-rate').waitFor();
      }
      const attempts = await page.evaluate(async () => { const { mistakeStore } = await import('/browser-store.js?v=14'); return mistakeStore.readAttempts(); });
      assert.equal(attempts.length, 1); assert.equal(attempts[0].details.questions[11].selected, 'A');
      assert.equal(attempts[0].details.questions[11].flagged, true);
      assert.ok(mode === 'countdown' ? attempts[0].details.durationSeconds === 2160 : attempts[0].details.durationSeconds >= 20 && attempts[0].details.durationSeconds < 60, JSON.stringify(attempts[0]));
      assert.deepEqual(errors, []); await context.close();
      console.log(`PASS ${width}px ${study}/${mode}: pause blocks interaction, refresh recovers state, history excludes rest`);
    }
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exit(1); });

