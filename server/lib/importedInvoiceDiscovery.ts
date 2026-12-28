import { sql, type SQL } from 'drizzle-orm';
import { invoices, orders } from '@shared/schema';
import { importedHistoricalInvoiceSql } from './historicalArAuthoritySql';

const snapshotLines = sql`jsonb_array_elements(
  case when jsonb_typeof(${invoices.qbLineItemsSnapshot}) = 'array' then ${invoices.qbLineItemsSnapshot} else '[]'::jsonb end
) with ordinality as qb_line(value, position)`;
const salesLine = sql`coalesce(qb_line.value->>'DetailType', 'SalesItemLineDetail') = 'SalesItemLineDetail'`;

function nonblank(expression: SQL) {
  return sql`nullif(btrim(${expression}, E' \\t\\n\\r'), '')`;
}

function snapshotText(value: SQL) {
  return nonblank(sql`case when jsonb_typeof(${value}) = 'string' then ${value}#>>'{}' end`);
}

const lineDescription = sql`coalesce(
  ${snapshotText(sql`qb_line.value->'description'`)},
  ${snapshotText(sql`qb_line.value->'Description'`)}
)`;
const productDescription = sql`coalesce(
  ${snapshotText(sql`qb_line.value#>'{itemRef,name}'`)},
  ${snapshotText(sql`qb_line.value#>'{SalesItemLineDetail,ItemRef,name}'`)},
  ${snapshotText(sql`qb_line.value->'suggestedProductName'`)}
)`;

// The importer already retains its parsed first description line. Older rows
// still have the original description to fall back on.
const lineTitle = sql`coalesce(
  ${snapshotText(sql`qb_line.value#>'{parsedDetails,productName}'`)},
  ${nonblank(sql`split_part(${lineDescription}, E'\\n', 1)`)}
)`;

const genericAccountingText = '^(line items?|items?|services?|shipping( and handling)?|custom shipping quote|freight|sub ?total|total|tax|sales tax|discount|payments?|late fee|none|n/a|thank you|thank you for your business|please remit payment)[[:space:][:punct:]]*$';
function meaningful(expression: SQL) {
  return sql`length(${expression}) >= 2
    and ${expression} ~ '[[:alpha:]]'
    and ${expression} !~* ${genericAccountingText}`;
}

// PrivateNote was historically one input to the PO extractor. The resulting
// value remains in the source record, but is excluded from discovery.
export const importedInvoiceReferenceSql = sql<string | null>`case
  when ${importedHistoricalInvoiceSql} and lower(btrim(coalesce(${invoices.qbPoSource}, ''))) <> 'private_note'
  then ${nonblank(sql`${invoices.customerPoNumber}`)}
end`;

export const importedInvoiceJobDescriptionSql = sql<string | null>`case when ${importedHistoricalInvoiceSql} then (
  select candidate.title
  from ${snapshotLines}
  cross join lateral (values (0, ${lineTitle}), (1, ${productDescription})) as candidate(priority, title)
  where ${salesLine}
    and ${meaningful(sql`candidate.title`)}
    and lower(candidate.title) is distinct from lower(${importedInvoiceReferenceSql})
  order by candidate.priority, qb_line.position
  limit 1
) end`;

export const invoiceReferenceSql = sql<string | null>`case
  when ${importedHistoricalInvoiceSql} then ${importedInvoiceReferenceSql}
  else coalesce(${invoices.customerPoNumber}, ${orders.poNumber})
end`;

export const invoiceJobDescriptionSql = sql<string | null>`case
  when ${invoices.orderId} is null then ${importedInvoiceJobDescriptionSql}
  else ${orders.label}
end`;

export function importedInvoiceLinesMatch(pattern: string) {
  return sql`case when ${importedHistoricalInvoiceSql} then exists (
    select 1 from ${snapshotLines}
    where ${salesLine}
      and ((${lineDescription} ilike ${pattern} and ${meaningful(lineDescription)})
        or (${productDescription} ilike ${pattern} and ${meaningful(productDescription)}))
  ) else false end`;
}
