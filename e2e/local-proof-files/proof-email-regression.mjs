import { chromium, expect } from '@playwright/test';
import { startFixture } from '../local-workspace-page-width/server.mjs';

const [port, lineId] = process.argv.slice(2);
if (!/^\d+$/.test(port) || !/^[a-f0-9-]{36}$/.test(lineId)) throw new Error('Disposable proof fixture required');
const origin = 'http://127.0.0.1:4247';
const backend = 'http://127.0.0.1:' + port;
const htmlRoutes = ['/production/proofing'];
const server = await startFixture(origin, '/e2e/local-proof-files/proof-email-regression-fixture.tsx', htmlRoutes);
const browser = await chromium.launch({ channel: 'chrome', headless: true,
  args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
await context.route('**/*', async route => {
  const url = new URL(route.request().url());
  if (url.origin !== origin) return route.abort();
  if (url.pathname === '/api/auth/session') return route.fulfill({ json: { authenticated: true,
    user: { id: 'staff-proof-test', email: 'staff@example.invalid', accountType: 'INTERNAL_USER', role: 'admin' } } });
  if (/^\/api\/(?:proofing|portal\/proof|orders)\b/.test(url.pathname)) {
    return route.fulfill({ response: await route.fetch({ url: backend + url.pathname + url.search }) });
  }
  return route.continue();
});
await context.routeWebSocket(/.*/, socket => socket.close());
const staff = await context.newPage();
const portal = await context.newPage();
const emailView = await context.newPage();
staff.setDefaultTimeout(15000);
portal.setDefaultTimeout(15000);

async function control(path, method = 'GET') {
  const result = await fetch(backend + '/__proof_email_fixture/' + path, { method });
  if (!result.ok) throw new Error('Disposable fixture control failed: ' + result.status);
  return result.json();
}

function openStaff() {
  return staff.goto(origin + '/production/proofing?lineItemId=' + lineId, { waitUntil: 'domcontentloaded', timeout: 90000 });
}

async function confirmSend(note, version = 1) {
  const button = staff.getByRole('button', { name: 'Send proof', exact: true }).first();
  await expect(button).toBeEnabled({ timeout: 60000 });
  await button.click();
  const dialog = staff.getByRole('dialog', { name: 'Send Proof for Review' });
  await expect(dialog).toContainText('Draft · Not sent');
  await expect(dialog.getByLabel('Email subject')).toHaveValue('Proof Ready for Review - Version ' + version);
  await dialog.getByLabel('Send to email(s)').fill('proof-qa@example.invalid');
  await dialog.getByLabel('Customer note for this proof').fill(note);
  const sent = staff.waitForResponse(r => /\/api\/proofing\/versions\/[^/]+\/send$/.test(r.url()));
  await dialog.getByRole('button', { name: 'Send proof', exact: true }).click();
  const response = await sent;
  expect(response.request().postDataJSON().subject).toBeNull();
  expect(response.status()).toBe(200);
  const body = await response.json();
  expect(body.data.delivery.status).toBe('accepted');
  await expect(dialog).toBeHidden({ timeout: 20000 });
  return body.data.proofVersion;
}

const reports = [];
async function inspectEmail(index, version, id, note, subject = 'Proof Ready for Review - Version ' + version) {
  const messages = await control('deliveries');
  expect(messages).toHaveLength(index + 1);
  const message = messages[index];
  expect(message.to).toBe('proof-qa@example.invalid');
  expect(message.subject).toBe(subject);
  await emailView.setContent(message.html);
  const text = await emailView.locator('body').innerText();
  const excerpts = await emailView.locator('body > p').allTextContents();
  expect(text).toContain('A proof is ready for your review (Version ' + version + ').');
  expect(text).toContain(note);
  expect([...text.matchAll(/\b(?:version\s+|v)(\d+)\b/ig)].map(match => Number(match[1]))).toEqual([version]);
  const link = await emailView.getByRole('link', { name: 'Review Proof', exact: true }).getAttribute('href');
  const destination = new URL(link);
  expect(destination.origin).toBe(origin);
  expect(destination.pathname.startsWith('/portal/proof/')).toBe(true);
  expect(await emailView.getByRole('link', { name: link, exact: true }).getAttribute('href')).toBe(link);
  htmlRoutes.push(destination.pathname);
  const targetResponse = await fetch(backend + '/api' + destination.pathname);
  expect(targetResponse.status).toBe(200);
  const target = (await targetResponse.json()).data;
  expect(target.proofVersion).toMatchObject({ id, versionNumber: version });
  expect(target.proofText?.customerNote).toBe(note);
  await portal.goto(link, { waitUntil: 'domcontentloaded', timeout: 90000 });
  const heading = portal.getByRole('heading', { name: 'Version ' + version, exact: true });
  await expect(heading).toBeVisible({ timeout: 30000 });
  await expect(portal.getByText(note, { exact: true })).toBeVisible();
  reports.push({ subject: message.subject, excerpt: excerpts.find(line => line.includes('A proof is ready')),
    note, approvalPage: await heading.innerText(), target: index === 2 ? 'B' : 'A' });
  return { id, link, file: target.attachments[0].id };
}

try {
  expect(await control('deliveries')).toEqual([]);
  await openStaff();
  const first = await confirmSend('Please review the panel placement.');
  expect(first.customerVersionNumber).toBe(1);
  await expect(staff.getByText('Sent proof v1', { exact: true }).first()).toBeVisible();
  const a = await inspectEmail(0, 1, first.id, 'Please review the panel placement.');

  await staff.getByRole('button', { name: 'Resend notification', exact: true }).click();
  const dialog = staff.getByRole('dialog', { name: 'Resend Proof Notification' });
  const subject = dialog.getByLabel('Email subject');
  await expect(subject).toHaveValue('Proof Ready for Review - Version 1');
  const customSubject = 'Proof Ready for Approval - Version 1';
  await subject.fill(customSubject);
  await dialog.getByRole('combobox', { name: 'Customer contact' }).click();
  await staff.getByRole('option', { name: /Fixture reviewer/ }).click();
  await expect(dialog.getByLabel('Send to name')).toHaveValue('Fixture reviewer');
  const refreshed = staff.waitForResponse(response => /\/api\/proofing\/versions\/[^/]+\/file$/.test(response.url()));
  await staff.evaluate(() => window.dispatchEvent(new Event('proof-fixture-refresh')));
  await refreshed;
  await expect(subject).toHaveValue(customSubject);
  await expect(dialog.getByLabel('Customer note for this proof')).toHaveValue('Please review the panel placement.');
  const resent = staff.waitForResponse(r => /\/api\/proofing\/versions\/[^/]+\/resend$/.test(r.url()));
  await dialog.getByRole('button', { name: 'Resend notification', exact: true }).click();
  const resendResponse = await resent;
  expect(resendResponse.status()).toBe(200);
  expect(resendResponse.request().postDataJSON().subject).toBe(customSubject);
  const resend = (await resendResponse.json()).data;
  expect(resend.proofVersion).toMatchObject({ id: first.id, sentAt: first.sentAt, customerVersionNumber: 1 });
  expect(resend.delivery.status).toBe('accepted');
  await expect(dialog).toBeHidden({ timeout: 20000 });
  const b = await inspectEmail(1, 1, first.id, 'Please review the panel placement.', customSubject);
  expect(b.link).not.toBe(a.link);
  expect(b.file).toBe(a.file);

  await control('prepare-revision', 'POST');
  expect(await control('deliveries')).toHaveLength(2);
  await openStaff();
  const next = await confirmSend('Please review the revised crop.', 2);
  expect(next.customerVersionNumber).toBe(2);
  expect(next.id).not.toBe(first.id);
  const c = await inspectEmail(2, 2, next.id, 'Please review the revised crop.');
  expect(c.file).not.toBe(a.file);
  for (const [label, link] of [['first', a.link], ['resent', b.link]]) {
    await portal.goto(link, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await expect(portal.getByRole('heading', { name: 'Version 1', exact: true })).toBeVisible();
    const previous = await fetch(backend + '/api' + new URL(link).pathname);
    expect(previous.status).toBe(200);
    expect((await previous.json()).data.proofVersion.id, label).toBe(first.id);
  }
  await expect(staff.getByText('Sent proof v1', { exact: true }).first()).toBeVisible();
  await expect(staff.getByText('Sent proof v2', { exact: true }).first()).toBeVisible();
  const historySource = await fetch(backend + '/api/proofing/line-item/' + lineId);
  const history = (await historySource.json()).data.proofVersionHistory;
  expect(history.filter(row => row.sentAt).map(row => [row.id, row.customerVersionNumber])).toEqual([[next.id, 2], [first.id, 1]]);
  expect(history.filter(row => !row.sentAt && row.customerVersionNumber == null)).toHaveLength(4);
  console.log(JSON.stringify({ emails: reports, staffHistory: ['Sent proof v2', 'Sent proof v1'],
    releaseInternalVersions: [first.versionNumber, next.versionNumber], fourUnsentRowsStillUnnumbered: true, freshResendUrl: true,
    originalAndResendStillOpenV1AfterV2: true }));
} finally {
  await browser.close();
  // Vite's dependency discovery can still be closing after a failed assertion.
  let shutdownTimer;
  try {
    await Promise.race([server.close(), new Promise(resolve => { shutdownTimer = setTimeout(resolve, 5000); })]);
  } finally {
    clearTimeout(shutdownTimer);
  }
}
