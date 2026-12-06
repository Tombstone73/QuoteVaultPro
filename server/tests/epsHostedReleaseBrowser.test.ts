import { expect, jest, test } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

// Run the invoice page's callbacks without loading React, opening a browser or contacting EPS.
const file = 'client/src/pages/invoice-detail.tsx';
const page = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function initializer(name: string) {
  function visit(node: ts.Node): string | undefined {
    if (ts.isVariableDeclaration(node) && node.name.getText(page) === name) return node.initializer?.getText(page);
    return ts.forEachChild(node, visit);
  }
  const expression = visit(page);
  if (!expression) throw Error(`Missing invoice callback: ${name}`);
  return `const ${name} = ${expression};`;
}

const callbacks = ['openHostedPaymentWindow', 'openEpsHostedPayment', 'resumeEpsHostedPayment'];
const script = ts.transpileModule(callbacks.map(initializer).join('\n') + '\n;({openEpsHostedPayment,resumeEpsHostedPayment});', {
  fileName: file, compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
}).outputText;
const url = 'https://checkout.example.invalid/pending-fixture';
function setup(opened = true) {
  const open = jest.fn(() => opened), toast = jest.fn();
  const mutateAsync = jest.fn(async () => ({ payment: { epsHostedPaymentUrl: url } }));
  const actions = runInNewContext(script, { invoiceId: 'inv', invoice: {}, remainingCents: 2500,
    window: { open }, toast, createEpsHostedSessionMutation: { mutateAsync }, refetch: jest.fn(), invoicePayments: { refetch: jest.fn() },
  });
  return { open, toast, mutateAsync, actions };
}

test('new checkout uses the DEV invoice/balance key and the returned hosted URL', async () => {
  const { actions, mutateAsync, open } = setup();
  await actions.openEpsHostedPayment();
  expect(mutateAsync.mock.calls).toEqual([[{ invoiceId: 'inv', amountCents: 2500, idempotencyKey: 'eps-hosted-inv-2500' }]]);
  expect(open).toHaveBeenCalledWith(url, '_blank', 'noopener,noreferrer');
});

test.each([true, false])('pending resume opens the stored URL even when popup success is %s, never creates a session', async opened => {
  const { actions, mutateAsync, open, toast } = setup(opened);
  await actions.resumeEpsHostedPayment({ id: 'pending', epsHostedPaymentUrl: url });
  expect(mutateAsync).not.toHaveBeenCalled();
  expect(open.mock.calls).toEqual([[url, '_blank', 'noopener,noreferrer']]);
  expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: opened ? 'default' : 'destructive' }));
});

test('a pending row without its URL cannot silently start a replacement', async () => {
  const { actions, mutateAsync, open, toast } = setup();
  await actions.resumeEpsHostedPayment({ id: 'pending', epsHostedPaymentUrl: ' ' });
  expect(open).not.toHaveBeenCalled();
  expect(mutateAsync).not.toHaveBeenCalled();
  expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' }));
});
