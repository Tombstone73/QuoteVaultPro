import { useState, type FormEvent } from 'react';
import { analyticsGroupingValues, analyticsRankingMetricValues } from '@shared/aiReportingContracts';
import { Button } from '@/components/ui/button';
import { apiRequest } from '@/lib/queryClient';

type Result = { confidence: 'none' | 'ambiguous'; alternatives: {id: string; displayName: string}[] } | {
  confidence: 'exact'; customer: { displayName: string }; timezone: string; from: string; to: string; matchingCount: number;
} & ({view: 'posted_sales'; totalPostedRevenueCents: number; currency: string; rows: {label: string; quantity: number; revenueCents: number}[]} |
  {view: 'uninvoiced_orders'; totalUninvoicedOrderValueCents: number; rows: {orderId: string; orderNumber: string; invoiceState: string; orderTotalCents: number}[]});

export function CustomerHistory() {
  const [view, setView] = useState('posted_sales');
  const [customer, setCustomer] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [result, setResult] = useState<Result>();
  async function run(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fields = Object.fromEntries(new FormData(e.currentTarget));
    setBusy(true); setError(false); setResult(undefined);
    try {
      const res = await apiRequest('POST', '/api/reports/customer-history', {...fields, limit: Number(fields.limit)});
      setResult((await res.json()).data);
    } catch { setError(true); } finally { setBusy(false); }
  }
  return <section className="mt-4 rounded-xl border bg-card p-5"><h2 className="font-semibold">Customer history</h2>
    <p className="mt-1 text-sm text-muted-foreground">Compare posted native invoice lines or review orders without a posted invoice. Order value is not revenue.</p>
    <form onSubmit={run} className="my-4 flex flex-wrap items-end gap-3 [&_input]:block [&_select]:block [&_input]:border [&_select]:border">
      <label>Company or contact<input required maxLength={240} name="customer" value={customer} onChange={e => setCustomer(e.target.value)}/></label>
      <label>Report<select name="view" value={view} onChange={e => setView(e.target.value)}><option value="posted_sales">Posted sales</option><option value="uninvoiced_orders">Uninvoiced orders</option></select></label>
      <label>From<input required name="from" type="date"/></label><label>Through<input required name="to" type="date"/></label>
      {view === 'posted_sales' && <><label>Group by<select name="grouping">{analyticsGroupingValues.map(g => <option key={g} value={g}>{g.replaceAll('_',' ')}</option>)}</select></label>
        <label>Rank by<select name="ranking">{analyticsRankingMetricValues.map(r => <option key={r} value={r}>{r.replaceAll('_',' ')}</option>)}</select></label>
        <label>Invoice currency<input required name="currency" pattern="[A-Z]{3}" maxLength={3} defaultValue="USD"/></label></>}
      <label>Rows<input required type="number" name="limit" min={1} max={25} defaultValue={10}/></label><Button disabled={busy}>{busy ? 'Loading...' : 'Run report'}</Button>
    </form>
    {error && <p role="alert">The report could not be loaded.</p>}
    {result && (result.confidence !== 'exact' ? <div>{result.confidence === 'none' ? 'No matching customer.' : 'Choose a company and run the report again.'}
      {result.alternatives.map(c => <Button key={c.id} variant="outline" onClick={() => setCustomer(c.id)}>{c.displayName}</Button>)}</div> : <div>
      <h3 className="font-medium">{result.customer.displayName}: {result.from} to {result.to} ({result.timezone})</h3>
      <p>Showing {result.rows.length} of {result.matchingCount}. {result.view === 'posted_sales' ? `Total posted revenue: ${(result.totalPostedRevenueCents / 100).toFixed(2)} ${result.currency}` : `Total uninvoiced order value: ${(result.totalUninvoicedOrderValueCents / 100).toFixed(2)}`}.</p>
      <ul className="mt-2 divide-y">{result.view === 'posted_sales' ? result.rows.map((r,i) => <li key={i}>{r.label}: {r.quantity} units, {(r.revenueCents / 100).toFixed(2)} {result.currency}</li>) : result.rows.map(r => <li key={r.orderId}><a href={`/orders/${r.orderId}`}>{r.orderNumber}</a>: {r.invoiceState.replaceAll('_',' ')}, {(r.orderTotalCents / 100).toFixed(2)}</li>)}</ul>
    </div>)}
  </section>;
}
