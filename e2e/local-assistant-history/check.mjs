import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium, expect } from '@playwright/test';
import { startFixture } from '../local-inbound-workflow/server.mjs';

const server = await startFixture(0, '/e2e/local-assistant-history/fixture.tsx');
const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const chat = { id: 'fixture-chat', title: 'Fixture chat', status: 'active', updatedAt: '2026-01-01T00:00:00Z' };
const question = 'Synthetic browser question', unverified = 'POST-only answer', answer = 'Detail-authorized answer';
const message = (id, role, content) => ({ id, role, content, structuredCards: [], createdAt: chat.updatedAt });
const initial = message('previous', 'assistant', 'Previous authorized message');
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
        return ok({ ...chat, messages: [initial, message('u1', 'user', question), message('a1', 'assistant', answer)] });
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
        await expect(page.getByText(answer)).toHaveCount(0);
        if (!sample) await new Promise(resolve => setTimeout(resolve, 1500));
      }
      const heldMs = Math.round(performance.now() - heldSince);
      release();
      if (outcome === 'authorized') {
        await expect(page.getByText(answer, { exact: true })).toBeVisible();
        await expect(page.getByText(answer, { exact: true })).toHaveCount(1);
      } else {
        await expect(page.getByText(/Chat history is unavailable/)).toBeVisible();
        await expect(page.getByRole('button', { name: 'Retry history' })).toBeVisible();
        await expect(page.getByText(initial.content)).toHaveCount(0);
        await expect(page.getByText(answer)).toHaveCount(0);
      }
      await expect(progress).toHaveCount(0);
      await expect(checking).toHaveCount(0);
      await expect(page.getByText(unverified)).toHaveCount(0);
      assert.equal(await page.evaluate(() => window.postAnswerRendered), false, 'Unverified POST answer reached the DOM');
      assert.deepEqual(posts.map(p => p.message), [question]);
      assert.equal(postDetailCount, 1, 'One saved turn should cause exactly one authorized history read');
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({ outcome, browser: browser.version(), heldMs, progressSamples, postDetailCount, posts: posts.length }));
    } finally { release(); await page.close(); }
  }
  assert.equal(failures.length, 0, failures.join('\n'));
} finally { await browser?.close(); await server.close(); }
