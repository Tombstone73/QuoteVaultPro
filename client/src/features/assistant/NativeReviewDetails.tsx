import type { NativeReviewPresentation } from '@shared/nativeReviewPresentation';

function Fields({rows}: {rows: NativeReviewPresentation['fields']}) {
  return <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-2">{rows.map(({label,value}, i) => <div key={i} className="min-w-0 break-words"><dt className="inline text-muted-foreground">{label}: </dt><dd className="inline whitespace-pre-wrap">{value}</dd></div>)}</dl>;
}

export function NativeReviewDetails({review}: {review: NativeReviewPresentation}) {
  return <div className="mt-3 space-y-3">
    <Fields rows={review.fields}/>
    {review.lines.length > 0 && <div><p className="font-semibold">{review.linesLabel ?? 'Purchase lines'} ({review.lines.length})</p><ol className="mt-1 divide-y rounded border px-2">{review.lines.map((line,i) => <li key={i} className="py-2"><p className="mb-1 font-medium">{i + 1}. {line.name}</p><Fields rows={line.fields}/></li>)}</ol></div>}
    {review.effects.length > 0 && <div><p className="font-semibold">Reviewed effects</p><ul className="mt-1 list-disc pl-4">{review.effects.map((effect,i) => <li key={i}>{effect}</li>)}</ul></div>}
    <details className="text-muted-foreground"><summary className="cursor-pointer">Technical details</summary><Fields rows={review.technical}/></details>
  </div>;
}
