import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium, expect } from '@playwright/test';
import { startFixture } from '../local-inbound-workflow/server.mjs';
import { chat, invoice, legacy, balance } from './fixtures.mjs';

// Reuse the ordinary launcher, overlay, query client and router mount.
const server = await startFixture(0, '/e2e/local-assistant-history/fixture.tsx');
const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const base = '/api/assistant/conversations', detail = `${base}/${chat.id}`;
const leaks = /[{}]|\b[0-9a-f]{64}\b|\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b|native\.reviewed_operation|purchase_orders\.|customers\.adjust_balance|purchase_order\.|vendor_document\.|sourceId|vendorId|materialId|proposalFingerprint|fixture-token/i;
const failures = [];
let browser;
try {
  browser = await chromium.launch({ executablePath: existsSync(chrome) ? chrome : undefined });
  const { summarizeSavedNativeProposal } = await server.ssrLoadModule('/shared/nativeReviewPresentation.ts');
  for (const f of [invoice, legacy, balance]) {
    const messages = f.messages.map(m => m.role !== 'assistant' ? m : { ...m, content: summarizeSavedNativeProposal(m.structuredCards[0].plan) });
    const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1440, height: 960 } });
    const errors = [], turns = [], plans = [];
    let release, hold, held = 0, savedPlan = false, allowPreparation = false;
    const defer = () => { hold = new Promise(resolve => { release = resolve; }); };
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url()), call = `${req.method()} ${url.pathname}`;
      const ok = data => route.fulfill({ json: { success: true, data } });
      if (url.origin !== origin) { errors.push(`External request: ${url.origin}`); return route.abort(); }
      if (!url.pathname.startsWith('/api/')) return route.continue();
      if (call === 'GET /api/auth/session') return route.fulfill({ json: { authenticated: true, user: { id: 'staff', role: 'staff' } } });
      if (call === 'GET /api/assistant/capabilities') return ok({ enabled: true, toolsEnabled: true, conversationsEnabled: true, actorScope: { userId: 'staff', organizationId: 'org' } });
      if (call === `GET ${base}`) return ok(url.searchParams.has('status') ? [] : [chat]);
      if (call === `GET ${detail}/plans`) return ok(savedPlan ? [f.plan] : []);
      if (call === `POST ${detail}/turns`) { turns.push(req.postDataJSON()); return ok({ status: 'responded', message: { ...f.messages[1], content: 'POST-only sentinel' } }); }
      if (call === `GET ${detail}`) {
        if (turns.length && hold) { held++; await hold; }
        return ok({ ...chat, messages: turns.length ? messages : [] });
      }
      if (call === `POST ${detail}/plans`) {
        plans.push(req.postDataJSON());
        // Exercise the explicit prepare/retry click even if this UI auto-prepares.
        if (!allowPreparation) return route.fulfill({ status: 409, json: { success: false, error: { message: 'Fixture deferred preparation' } } });
        savedPlan = true;
        return ok({ plan: f.plan, confirmationToken: 'fixture-token' });
      }
      errors.push(`Unexpected API: ${call}`); return route.abort();
    });
    const history = page.getByTestId('assistant-message-history');
    async function checkDisplay(phase) {
      try {
        const article = history.locator('article').filter({ has: page.getByTestId('assistant-message-content') });
        await expect(article).toBeVisible();
        const leak = (await history.innerText()).match(leaks);
        assert.ok(!leak, `initial display leaked ${leak?.[0]}`);
        const technical = article.locator('details').filter({ has: page.locator('summary', { hasText: /technical/i }) });
        assert.equal(await technical.count(), 1, 'technical disclosure missing or duplicated');
        assert.equal(await technical.evaluate(el => el.open), false, 'technical disclosure expanded by default');
        const review = technical.locator('xpath=ancestor::section[1]');
        const reviewText = await review.innerText();
        const narrative = await article.getByTestId('assistant-message-content').innerText();
        if (f === balance) {
          assert.match(narrative, /adjust balance for River Graphics/i);
          for (const re of [/Artwork allowance/, /Before:\s*20\.00/, /After:\s*25\.00/]) assert.match(reviewText, re);
        } else {
          const missing = (text, checks) => checks.filter(re => !re.test(text)).map(String);
          const prose = missing(narrative, [/draft purchase order/i, /Alder Print Supply/, /INV-4175/, /2 lines/]);
          const card = missing(reviewText, [/Alder Print Supply/, /INV-4175/, /December-invoice\.pdf/, /Artwork setup/, /Free text/i, /Satin wall film/, /Matched:/i, /Quantity:\s*2 roll/i, /44\.50/, /15\.00/, /Tax:\s*\$0\.00/i, /Shipping:\s*Not supplied/i,
            ...(f === invoice ? [/Line total:\s*\$89\.00/, /PO total:\s*\$104\.00/, /FILM-54/] : [])]);
          assert.ok(!prose.length && !card.length, `Missing in conversation: ${prose}; missing in review: ${card}`);
        }
        await technical.locator('summary').click();
        await expect(technical.getByText(f.operation, { exact: true })).toBeVisible();
        await technical.locator('summary').click();
        console.log(`PASS ${f.operation}: ${phase}`);
      } catch (e) { failures.push(`${f.operation} ${phase}: ${e.message}`); }
    }
    async function releaseHistory(n) {
      await expect.poll(() => held).toBe(n);
      await expect(history.getByText('Checking access to chat history...')).toBeVisible();
      assert.doesNotMatch(await history.innerText(), /POST-only sentinel|INV-4175|River Graphics|Alder Print Supply/i);
      release(); hold = null;
      await expect(history.getByText(f.question, { exact: true })).toBeVisible();
    }
    try {
      await page.goto(`${origin}/orders`);
      const launcher = page.getByRole('button', { name: 'Open PrintersHero assistant' });
      await launcher.click();
      await expect(history.getByText('Ask about the record', { exact: false })).toBeVisible();
      defer();
      await page.getByRole('textbox', { name: 'Message the assistant' }).fill(f.question);
      await page.getByRole('button', { name: 'Send message' }).click();
      await releaseHistory(1);
      await checkDisplay('saved proposal after send');
      const prepare = history.getByRole('button', { name: /prepare|preparation|review plan/i });
      await expect(prepare).toBeEnabled();
      allowPreparation = true;
      const prior = plans.length;
      await prepare.click();
      await expect.poll(() => plans.length).toBe(prior + 1);
      for (const payload of plans) {
        assert.equal(payload.turnId, f.turnId);
        assert.deepEqual(Object.keys(payload).sort(), ['context', 'turnId']);
      }
      await expect(history.getByRole('button', { name: /\bGO\b/i })).toBeVisible();
      await checkDisplay('prepared plan');
      defer();
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
      await page.reload();
      await expect(launcher.or(history)).toBeVisible();
      if (!(await history.isVisible())) await launcher.click();
      await releaseHistory(2);
      await checkDisplay('restored plan after reload');
      assert.equal(plans.length, prior + 1, 'restoring the saved plan must not issue another POST');
      assert.deepEqual(turns.map(t => t.message), [f.question]);
      console.log(`${f.operation}: ${held} authorized reads deferred, ${plans.length} mocked preparations, no GO click`);
    } catch (e) { failures.push(`${f.operation}: ${e.message}`); }
    finally { release?.(); await page.close(); failures.push(...errors); }
  }
  console.log(`Chromium ${browser.version()}`);
  assert.equal(failures.length, 0, failures.join('\n'));
} finally { await browser?.close(); await server.close(); }
