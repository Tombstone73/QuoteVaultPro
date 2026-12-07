import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium, expect } from '@playwright/test';
import { startFixture } from '../local-inbound-workflow/server.mjs';

const server = await startFixture(0, '/e2e/local-assistant-history/fixture.tsx');
const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const chat = { id: 'fixture-chat', title: 'Fixture chat', status: 'active', updatedAt: '2026-01-01T00:00:00Z' };
const question = 'What are the two largest orders that are open?', unverified = 'POST-only answer';
const answer = 'The two largest open orders are:\n\n1. **Order #20538** \u2014 **$21,875.00** \u2014 In Production\n2. **Order #20579** \u2014 **$1,378.00** \u2014 In Production';
const answerHeading = 'The two largest open orders are:';
const message = (id, role, content) => ({ id, role, content, structuredCards: [], createdAt: chat.updatedAt });
const initial = message('previous', 'assistant', 'Previous authorized message');
const saved = { ...message('a1', 'assistant', answer), structuredCards: [{ kind: 'partial_result', toolStatus: 'succeeded',
  sourceLinks: [{ label: 'View order #20538', href: '/orders/fixture-20538' }, { label: 'View order #20579', href: '/orders/fixture-20579' }],
}] };
const base = '/api/assistant/conversations', detail = `${base}/${chat.id}`;

let browser;
const failures = [];
try {
  browser = await chromium.launch({ executablePath: existsSync(chrome) ? chrome : undefined });
  for (const outcome of ['authorized', 'denied']) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, serviceWorkers: 'block' });
    const errors = [], posts = [];
    let release, heldSince, postDetailCount = 0;
    const hold = new Promise(resolve => { release = resolve; });
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url());
      const call = `${req.method()} ${url.pathname}`;
      const ok = data => route.fulfill({ json: { success: true, data } });
      if (url.origin !== origin) { errors.push(`External request: ${url.origin}`); return route.abort(); }
      if (!url.pathname.startsWith('/api/')) return route.continue();
      if (call === 'GET /api/auth/session') return route.fulfill({ json: { authenticated: true, user: { id: 'fixture-staff', role: 'staff' } } });
      if (call === 'GET /api/assistant/capabilities') return ok({ enabled: true, toolsEnabled: true, conversationsEnabled: true, actorScope: { userId: 'fixture-staff', organizationId: 'fixture-org' } });
      if (call === `GET ${base}`) return ok(url.searchParams.has('status') ? [] : [chat]);
      if (call === `GET ${detail}/plans`) return ok([]);
      if (call === `POST ${detail}/turns`) {
        posts.push(req.postDataJSON());
        return ok({ status: 'responded', message: message('a1', 'assistant', unverified) });
      }
      if (call === `GET ${detail}`) {
        if (!posts.length) return ok({ ...chat, messages: [initial] });
        postDetailCount++;
        heldSince ??= performance.now();
        await hold;
        if (outcome === 'denied') return route.fulfill({ status: 403, json: { success: false, error: { code: 'forbidden', message: 'Fixture read denied' } } });
        return ok({ ...chat, messages: [initial, message('u1', 'user', question), saved] });
      }
      errors.push(`Unexpected API: ${call}`);
      return route.abort();
    });
    try {
      await page.goto(`${origin}/orders`);
      await page.getByRole('button', { name: 'Open PrintersHero assistant' }).click();
      await expect(page.getByText(initial.content)).toBeVisible();
      // Also catch a POST-only answer inserted and removed between the samples.
      await page.evaluate(sentinel => {
        window.postAnswerRendered = false;
        new MutationObserver(records => {
          for (const record of records) {
            const nodes = record.type === 'characterData' ? [record.target] : record.addedNodes;
            if (Array.from(nodes).some(node => node.textContent?.includes(sentinel)) || record.oldValue?.includes(sentinel)) window.postAnswerRendered = true;
          }
        }).observe(document.body, { subtree: true, childList: true, characterData: true, characterDataOldValue: true });
      }, unverified);
      await page.getByRole('textbox', { name: 'Message the assistant' }).fill(question);
      await page.getByRole('button', { name: 'Send message' }).click();
      await expect.poll(() => heldSince).toBeDefined();
      const checking = page.getByText('Checking access to chat history...', { exact: true });
      const progress = page.getByTestId('assistant-working-indicator');
      const progressSamples = [];
      for (let sample = 0; sample < 2; sample++) {
        await expect(checking).toBeInViewport();
        try { await expect(progress).toBeInViewport({ timeout: 500 }); progressSamples.push(true); }
        catch (error) { progressSamples.push(false); failures.push(`${outcome} sample ${sample + 1}: ${error.message}`); }
        await expect(page.getByText(initial.content)).toHaveCount(0);
        await expect(page.getByText(unverified)).toHaveCount(0);
        await expect(page.getByText(answerHeading)).toHaveCount(0);
        if (!sample) await new Promise(resolve => setTimeout(resolve, 1500));
      }
      const heldMs = Math.round(performance.now() - heldSince);
      release();
      const checkUnverifiedNotRendered = async () => {
        await expect(page.getByText(unverified)).toHaveCount(0);
        assert.equal(await page.evaluate(() => window.postAnswerRendered), false, 'Unverified POST answer reached the DOM');
      };
      if (outcome === 'authorized') {
        const checkAnswer = async () => {
          const reply = page.getByTestId('assistant-message-content').filter({ hasText: answerHeading });
          await expect(reply).toHaveCount(1);
          const list = reply.locator('ol');
          await expect(list).toBeVisible();
          await expect(list).toHaveCSS('list-style-type', 'decimal');
          await expect(list.locator('li')).toHaveCount(2);
          await expect(list.locator('strong')).toHaveText(['Order #20538', '$21,875.00', 'Order #20579', '$1,378.00']);
          await expect(reply).not.toContainText('**');
          await expect(page.getByRole('link', { name: 'View order #20538' })).toHaveAttribute('href', '/orders/fixture-20538');
          await expect(page.getByRole('link', { name: 'View order #20579' })).toHaveAttribute('href', '/orders/fixture-20579');
        };
        await checkAnswer();
        await checkUnverifiedNotRendered();
        assert.equal(postDetailCount, 1, 'One saved turn should cause exactly one authorized history read');
        const cdp = await page.context().newCDPSession(page);
        const reloaded = page.waitForEvent('load');
        await cdp.send('Page.reload', { ignoreCache: true });
        await reloaded;
        await page.getByRole('button', { name: 'Open PrintersHero assistant' }).click();
        await checkAnswer();
        await page.getByRole('link', { name: 'View order #20538' }).click();
        await expect(page).toHaveURL(`${origin}/orders/fixture-20538`);
      } else {
        await expect(page.getByText(/Chat history is unavailable/)).toBeVisible();
        await expect(page.getByRole('button', { name: 'Retry history' })).toBeVisible();
        await expect(page.getByText(initial.content)).toHaveCount(0);
        await expect(page.getByText(answerHeading)).toHaveCount(0);
        await checkUnverifiedNotRendered();
      }
      await expect(progress).toHaveCount(0);
      await expect(checking).toHaveCount(0);
      await expect(page.getByText(unverified)).toHaveCount(0);
      assert.deepEqual(posts.map(p => p.message), [question]);
      assert.equal(postDetailCount, outcome === 'authorized' ? 2 : 1, 'Only saved-reply and hard-refresh authorization reads are expected');
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({ outcome, browser: browser.version(), heldMs, progressSamples, postDetailCount, posts: posts.length }));
    } finally { release(); await page.close(); }
  }
  assert.equal(failures.length, 0, failures.join('\n'));
} finally { await browser?.close(); await server.close(); }
