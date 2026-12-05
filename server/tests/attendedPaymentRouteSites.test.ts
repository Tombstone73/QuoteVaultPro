import {readFileSync} from 'node:fs';
import ts from 'typescript';
import {expect,test} from '@jest/globals';

// Inspect callback bodies, not registry transport metadata or file-wide string matches.
function callbackCalls(file:string,path:string){
  const ast=ts.createSourceFile(file,readFileSync(file,'utf8'),ts.ScriptTarget.Latest,true);
  let calls:string[]|undefined;
  function visit(node:ts.Node){if(ts.isCallExpression(node)&&node.arguments[0]&&ts.isStringLiteral(node.arguments[0])&&node.arguments[0].text===path){const cb=node.arguments[node.arguments.length-1];if(ts.isArrowFunction(cb)||ts.isFunctionExpression(cb)){calls=[];function scan(n:ts.Node){if(ts.isCallExpression(n))calls!.push(n.expression.getText(ast));ts.forEachChild(n,scan);}scan(cb.body);}}ts.forEachChild(node,visit);}visit(ast);return calls;
}
test.each([
 ['groupedStripePayments','create-intent','initiateFullBalanceStripePayment'],['groupedStripePayments','confirm','confirmGroupedStripePayment'],['groupedStripePayments','status','readGroupedStripePayment'],['groupedStripePayments','validate','validateGroupedStripePayment'],['groupedStripePayments','recover','recoverStripeInvoiceClaims'],
 ['mvpInvoicing','/api/invoices/:id/payments/stripe/create-intent','startStaffInvoiceAttempt'],['mvpInvoicing','/api/invoices/:id/payments/stripe/confirm','invoiceReceiptObservation'],['mvpInvoicing','/api/invoices/:id/payments/stripe/confirm','observation.save'],['mvpInvoicing','/api/invoices/:id/payments/stripe/validate','lockAndValidateStripeInvoices'],
 ['paymentProvider','/api/payments/eps/hosted-session','createHostedSession'],['paymentProvider','/api/payments/eps/record-hosted-result','recordHostedResult'],
])('original %s %s callback calls %s',(file,path,service)=>expect(callbackCalls(`server/routes/${file}.routes.ts`,path)).toContain(service));
