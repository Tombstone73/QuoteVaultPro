import { purchaseChargeAmount, purchaseLineTotal, purchaseQuantity, purchaseTotals, purchaseUnitCost } from './purchaseOrderWorkflow';

// Read-only projections of an already authorized, saved review. Never use a
// presentation model to reconstruct command arguments or decide authority.
type RecordValue = Record<string, unknown>;
const record = (v: unknown): RecordValue | undefined => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as RecordValue : undefined;
const text = (v: unknown) => typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
const humanize = (s: string) => s.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[._]+/g, ' ').replace(/^./, c => c.toUpperCase());
const opaque = /\b(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[0-9a-f]{32,})\b/i;
const readable = (v: unknown) => { const s = text(v); return !opaque.test(s) && !/^[{[]|https?:\/\/|\b[a-z_]+\.[a-z_]+\b/i.test(s) ? s : ''; };
const row = (label: string, value: string) => ({label, value});
type Field = ReturnType<typeof row>;
export interface NativeReviewPresentation {
  linesLabel?: string; title: string; fields: Field[]; lines: {name: string; fields: Field[]}[]; effects: string[];
  technical: Field[]; summary: string;
  unlinkedLines: {index:number; name:string; vendorSku:string|null}[];
}

export function presentNativeReview(operation: string, snapshot: unknown): NativeReviewPresentation | null {
  const saved = record(snapshot), preview = record(saved?.preview), details = record(preview?.details), input = record(saved?.input);
  if (!input || !details || !operation) return null;
  const fields: Field[] = [], lines: NativeReviewPresentation['lines'] = [];
  const unlinkedLines: NativeReviewPresentation['unlinkedLines'] = [];
  const technical = [row('Operation', operation)];
  const revision = text(saved?.revision);
  // Some older revisions serialize rows rather than storing a digest.
  if (/^[\w:-]{1,128}$/.test(revision)) technical.push(row('Reviewed revision', revision));
  const effects = Array.isArray(saved?.effects) ? saved.effects.flatMap(e => {
    if (typeof e !== 'string') return [];
    if (/^[a-z][\w]*\.[a-z][\w.]*$/.test(e)) return [humanize(e)];
    if (!readable(e)) technical.push(row('Saved effect', e));
    return [readable(e) || 'See the saved effect in technical details.'];
  }) : [];
  let title = readable(preview?.summary) || humanize(operation);
  let summary = title.replace(/[.!?]$/, '');
  if (['products.edit_live_configuration','products.edit_draft_configuration'].includes(operation) && Array.isArray(details.pricingChecks)) {
    const publish = operation === 'products.edit_live_configuration';
    const product = text(details.productName);
    const updateDraft = details.updatesSavedDraft === true;
    title = publish ? 'Save and publish changes to ' + product : updateDraft ? 'Update unpublished product configuration' : 'Save unpublished product configuration';
    fields.push(row('Product', product),row('Calculator checks',text(details.pricingChecks.length)));
    if (details.sourceDraftVersion) fields.push(row('Starting configuration', 'Saved draft'));
    const base = record(record(input.candidate)?.base);
    if (details.minimumChargeCents != null) fields.push(row('Minimum charge',amount(Number(details.minimumChargeCents)/100)));
    else if (base?.minimumChargeCents === null) fields.push(row('Minimum charge', 'Cleared'));
    for (const [key, label, unit] of [
      ['perSqftCents', 'Base rate per sq ft', ' / sq ft'],
      ['perPieceCents', 'Base rate per piece', ' / piece'],
    ] as const) {
      const rate = base?.[key];
      if (typeof rate === 'number') fields.push(row(label, amount(rate / 100) + unit));
      else if (rate === null) fields.push(row(label, 'Cleared'));
    }
    const matrix=record(details.matrix);
    if (matrix) fields.push(row('Pricing matrix',text(matrix.rows)+' cells'));
    const formula=record(details.formula);
    if (formula) fields.push(row('Manual formula',text(formula.expression)));
    for (const change of Array.isArray(details.changes)?details.changes:[]) {
      const item=record(change);
      if (item) fields.push(row(text(item.field),text(item.after)));
    }
    for (const warning of Array.isArray(details.warnings) ? details.warnings : []) {
      const message = text(record(warning)?.message);
      if (message) fields.push(row('Publish warning', message));
    }
    for (const raw of details.pricingChecks) {
      const item=record(raw);
      if (!item) continue;
      const inputs=Object.entries(record(item.selections)??{}).map(([key,value])=>humanize(key)+': '+(value===null?'blank':Array.isArray(value)?value.join(', '):text(value)||String(value)));
      const size=item.width!=null&&item.height!=null ? text(item.width)+' × '+text(item.height)+' in · ' : '';
      lines.push({name:text(item.label),fields:[
        row('Configuration',size+'Qty '+text(item.quantity)+(inputs.length?' · '+inputs.join(', '):'')),
        row('Calculator unit price',amount(Math.round(Number(item.totalCents)/Number(item.quantity))/100)),
        row('Calculator total',amount(Number(item.totalCents)/100)),
      ]});
    }
    return {title,fields,lines,linesLabel:'Verified pricing checks',technical,unlinkedLines,
      effects:publish ? ['Publish this configuration for new pricing. Existing drafts and saved order and quote prices stay as they are.']
        : [updateDraft ? 'Update the selected draft. The active product stays as it is. Publication requires a separate approval.'
          : 'Save a separate draft. The active product stays as it is. Publication requires a separate approval.'],
      summary:(publish ? title : title+' for '+product)+'. PH checked '+text(lines.length)+' prices.'};
  }
  if (operation === 'quotes.editor_form' && Array.isArray(details.headings) && details.headings.length) {
    for (const item of details.headings) {
      const line = record(item);
      if (!line) return null;
      lines.push({name: 'Quote line ' + text(line.position), fields: [
        row('Current heading', text(line.current)), row('Proposed heading', text(line.proposed)),
      ]});
    }
    const count = lines.length;
    title = 'Rename ' + count + (count === 1 ? ' line' : ' lines');
    const total = typeof details.currentTotal === 'string' && /^\d+(?:\.\d+)?$/.test(details.currentTotal)
      ? Number(details.currentTotal).toLocaleString('en-US', {style:'currency', currency:'USD'}) : amount(details.currentTotal);
    fields.push(row('Quote', '#' + text(details.quoteNumber)), row('Affected lines', count + ' of ' + text(details.lineCount)),
      row('Quote total', total));
    return {title, fields, lines, linesLabel: 'Proposed headings', technical, unlinkedLines,
      effects: ['Save the displayed headings together and record the quote edit.'],
      summary: title + ' on quote #' + text(details.quoteNumber) + '. Quote total ' + total + '.'};
  }
  const singleLineChanges = record(input.changes);
  if (operation === 'quotes.line_update' && singleLineChanges && Object.keys(singleLineChanges).length === 1 && typeof singleLineChanges.productName === 'string') {
    title = 'Update product name on 1 quote line';
    fields.push(row('Current product name', text(record(details.before)?.productName)), row('Proposed product name', singleLineChanges.productName));
    return {title, fields, lines, technical, unlinkedLines, effects,
      summary: title + '. The editable pencil heading is a separate field.'};
  }
  if (operation === 'orders.createLine') {
    const price = record(details.price), dims = record(details.physicalDimensions), financials = record(details.currentFinancials);
    const order = text(financials?.number), product = text(details.productName);
    const total = amount(Number(price?.effectiveTotalCents) / 100);
    title = 'Add order line' + (order ? ' to #' + order : '');
    fields.push(row('Product', product), row('Quantity', text(details.quantity)), row('Extended price', total));
    if (details.description && text(details.description) !== product) fields.push(row('Line', text(details.description)));
    if (Number(dims?.widthIn) > 0 && Number(dims?.heightIn) > 0) {
      fields.push(row('Finished size', text(dims?.widthIn) + ' × ' + text(dims?.heightIn) + ' in'));
    }
    if (price?.hasPriceOverride) fields.push(row('Pricing', details.sourceLineItemId ? 'Saved manual override' : 'Manual override'));
    for (const [key, entry] of Object.entries(record(details.selectedOptions) ?? {}).slice(0, 12)) {
      const chosen = record(entry);
      const label = readable(chosen?.label) || readable(chosen?.value);
      if (label) fields.push(row(humanize(key), label.slice(0, 120)));
    }
    return {title, fields, lines, technical, unlinkedLines, effects,
      summary: 'Ready to add one line for ' + product + ' at ' + total + (order ? ' to order #' + order : '') + '.'};
  }
  if (operation === 'orders.createConfigured') {
    const header=record(details.header), customer=text(record(details.customer)?.name) || 'Selected customer or contact';
    const po=text(header?.poNumber);
    title='Create order for '+customer+(po?' · PO '+po:'');
    fields.push(row('Customer',customer));
    if(po) fields.push(row('Customer PO',po));
    if(details.printedTotalCents!=null) fields.push(row('Printed PO total',amount(Number(details.printedTotalCents)/100)));
    fields.push(row('Order total',amount(details.total)));
    if(!header?.shippingMethod && record(details.customer)?.id) fields.push(row('Shipping method','PH customer snapshot default: ship'));
    if(!header?.shippingMode && record(details.customer)?.id) fields.push(row('Shipping mode','PH customer snapshot default: single shipment'));
    if(header?.shippingMethod) fields.push(row('Shipping method',text(header.shippingMethod)));
    if(header?.shippingMode) fields.push(row('Shipping mode',text(header.shippingMode).replaceAll('_',' ')));
    for(const raw of Array.isArray(details.lines)?details.lines:[]) {
      const line=record(raw); if(!line) continue;
      const dims=record(line.dimensions), source=record(record(line.comparison)?.source);
      const facts=[row('Quantity',text(line.quantity)),row('Extended price',amount(Number(line.totalCents)/100))];
      if(dims?.widthIn && dims.heightIn) facts.push(row('Finished size',text(dims.widthIn)+' × '+text(dims.heightIn)+' in'));
      if(source?.width && source.height) facts.push(row('Printed PO size',text(source.width)+' × '+text(source.height)+' in'));
      for (const rawFile of Array.isArray(line.files) ? line.files : []) {
        const file = record(rawFile);
        const name = text(file?.name);
        if (name) facts.push(row(file?.role === 'reference' ? 'Reference' : 'Artwork', name));
      }
      const description = text(line.description), product = text(line.name);
      if (description && description !== product) facts.unshift(row('Line description', description));
      lines.push({name:product,fields:facts});
    }
    return {title,fields,lines,linesLabel:'Order lines',technical,effects,unlinkedLines,summary:'Prepared for review: '+title+' · '+amount(details.total)+'. '+text(preview?.summary)};
  }
  if (operation === 'materials.create' && details.action === 'return_existing') {
    effects.splice(0, effects.length, 'Return the existing material. Its stock, costs and product links stay as saved.');
    fields.push(row('Existing material', text(details.name)), row('Material ID', text(details.materialId)));
  } else if (operation === 'materials.create' && details.action === 'create' && record(details.fields)) {
    const material = record(details.fields)!;
    const unit = (value: unknown) => value === 'square_foot' ? 'sq ft' : text(value).replaceAll('_', ' ') || 'unit not supplied';
    const purchase = unit(material.vendorCostUnit), inventory = unit(material.inventoryUnit);
    const quantity = (value: unknown, suffix: string) => text(value) ? text(value) + ' ' + suffix : 'Not supplied';
    const links = record(details.links);
    const ids = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
    fields.push(row('Material name', text(material.name)), row('Internal SKU', text(material.sku)),
      row('Preferred vendor name', text(material.preferredVendorName) || 'Not supplied'),
      row('Preferred vendor ID', text(material.preferredVendorId) || 'No preferred vendor selected'),
      row('Vendor SKU', text(material.vendorSku) || 'Not supplied'), row('Form', unit(material.materialForm)));
    if (material.category) fields.push(row('Category', text(material.category)));
    if (typeof material.isActive === 'boolean') fields.push(row('Status', material.isActive ? 'Active' : 'Inactive'));
    if (material.consumptionUnit) fields.push(row('Consumption unit', unit(material.consumptionUnit)));
    if (material.minStockAlert != null) fields.push(row('Reorder point', quantity(material.minStockAlert, inventory)));
    if (material.vendorId) fields.push(row('Legacy vendor ID', text(material.vendorId)));
    for (const [key,label,suffix] of [['width','Width','in'],['height','Height','in'],['rollLengthFt','Roll length','ft'],['thickness','Thickness',unit(material.thicknessUnit)]]) {
      if (material[key] != null) fields.push(row(label, quantity(material[key], suffix)));
    }
    fields.push(row('Purchase unit', purchase), row('Inventory unit', inventory),
      row('Conversion', quantity(material.inventoryUnitsPerPurchaseUnit, inventory + ' per ' + purchase)),
      row('Purchase cost', amount(material.vendorCostPerUnit) + ' per ' + purchase),
      row('Inventory cost', amount(material.costPerUnit) + ' per ' + inventory),
      row('Opening stock', quantity(material.stockQuantity ?? 0, inventory)),
      row('Source URL', text(material.vendorProductUrl) || 'Not supplied'));
    if (material.costPerRoll != null) fields.push(row('Roll cost', amount(material.costPerRoll) + ' per roll'));
    if (material.vendorNotes) fields.push(row('Vendor notes', text(material.vendorNotes)));
    const linked = ids(links?.linkedProductIds), ignored = ids(links?.ignoredProductIds);
    fields.push(row('Product links', !links ? 'Unavailable in this review' : linked.length ? linked.join(', ') : 'None'));
    if (ignored.length) fields.push(row('Ineligible product selections', ignored.join(', ')));
    effects.splice(0, effects.length, 'Create the material with the displayed opening stock. Receiving a purchase is separate.',
      !links ? 'Product link details are unavailable in this review.' : linked.length ? 'Link the explicitly selected eligible products listed above.' : 'No product links will be added.');
  } else if (operation === 'purchase_orders.create') {
    const body = record(input.body), vendor = readable(record(details.vendor)?.name);
    const materials = Array.isArray(details.materials) ? details.materials.map(record) : [];
    title = 'Create draft purchase order';
    fields.push(row('Vendor', vendor || 'Not supplied'));
    if (body?.issueDate) fields.push(row('Effective PO date', text(body.issueDate)));
    if (body?.notes) fields.push(row('Vendor reference / notes', readable(body.notes) || 'See technical details'));
    const savedLines = Array.isArray(body?.lineItems) ? body.lineItems : [];
    const calculated: {lineTotal:string}[] = [];
    for (let index=0; index<savedLines.length; index++) {
      const item=savedLines[index];
      const line = record(item); if (!line) continue;
      if (!line.materialId) unlinkedLines.push({index,name:readable(line.description) || `Purchase line ${index+1}`,vendorSku:text(line.vendorSku) || null});
      const material = materials.find(m => m?.id === line.materialId);
      const qty = purchaseQuantity.safeParse(line.quantityOrdered), cost = purchaseUnitCost.safeParse(line.unitCost);
      const extension = qty.success && cost.success ? purchaseLineTotal(qty.data,cost.data) : null;
      if (extension != null) calculated.push({lineTotal:String(extension)});
      lines.push({name:readable(line.description) || 'Purchase line',fields:[
        row('Catalog material', line.materialId ? readable(material?.name) || 'Matched catalog material' : 'Free text'),
        ...(line.vendorSku ? [row('Vendor SKU',text(line.vendorSku))] : []),
        row('Ordered', `${text(line.quantityOrdered) || 'Not supplied'} ${text(material?.unit) || 'units'}`),
        row('Unit cost',amount(line.unitCost)),row('Merchandise line total',amount(extension)),
      ]});
    }
    const subtotal = calculated.length === savedLines.length && calculated.length ? purchaseTotals(calculated).subtotal : null;
    fields.push(row('Merchandise subtotal',amount(subtotal)),row('Shipping',amount(body?.shippingTotal)));
    fields.push(row('Tax',body?.taxTotal === undefined ? 'Not supplied · editable on the draft' : amount(body.taxTotal)));
    effects.splice(0,effects.length,'Create a tracking draft purchase order','No stock received or payment recorded','Original vendor PDF is not linked by this action');
    summary = `Create a draft purchase order${vendor ? ` for ${vendor}` : ''}${body?.notes ? ` (${readable(body.notes)})` : ''}. Merchandise subtotal: ${amount(subtotal)}; shipping: ${amount(body?.shippingTotal)}; tax: ${body?.taxTotal === undefined ? 'not supplied' : amount(body.taxTotal)}`;
  } else if (operation === 'purchase_orders.issue') {
    const po = record(details.purchaseOrder);
    title = po?.id === input.purchaseOrderId && readable(po?.number) ? `Issue ${readable(po?.number)}` : 'Issue purchase order';
    summary = title;
    effects.splice(0, effects.length, 'Mark the draft as issued', 'Archive the issued PO as a PDF', 'No vendor email will be sent');
  } else if (operation === 'purchase_orders.receive') {
    const body = record(input.body), requested = Array.isArray(body?.items) ? body.items.map(record) : [];
    const existing = Array.isArray(details.lines) ? details.lines.map(record) : [];
    title = 'Record PO receipt';
    fields.push(row('Purchase order',readable(record(details.purchaseOrder)?.number) || 'Selected purchase order'));
    for (const item of requested) {
      if (!item) continue;
      const line = existing.find(v => v?.id === item.lineItemId);
      lines.push({name:readable(line?.description) || 'Purchase line',fields:[
        row('Receiving',`${text(item.quantityToReceive)} ${text(line?.purchaseUnit) || 'purchase units'}`),
        row('Effective received date',text(item.receivedDate)?.slice(0,10) || 'Date of entry'),
      ]});
    }
    effects.splice(0,effects.length,'Record this receipt and add its material to on-hand stock once');
    summary = `Record ${lines.length} purchase ${lines.length === 1 ? 'line' : 'lines'} as received`;
  } else if (operation === 'purchase_orders.correct_receipt_date') {
    const body = record(input.body), prior = record(details.receiptDateCorrection);
    title = 'Correct effective receipt date';
    fields.push(row('Purchase order',readable(record(details.purchaseOrder)?.number) || 'Selected purchase order'),
      row('Effective received date',`${text(prior?.receivedDate).slice(0,10)} → ${text(body?.receivedDate).slice(0,10)}`));
    effects.splice(0,effects.length,'Correct the recorded receipt date without changing on-hand stock');
    summary = title;
  } else if (operation === 'purchase_orders.edit' && record(input.body)?.issueDate
    && Object.keys(record(input.body)!).every(key=>['expectedVersion','revisionReason','issueDate'].includes(key))) {
    const body = record(input.body), po = record(details.purchaseOrder);
    title = 'Update purchase order';
    fields.push(row('Purchase order',readable(po?.number) || 'Selected purchase order'),
      row('Effective PO date',`${text(po?.issueDate).slice(0,10)} → ${text(body?.issueDate).slice(0,10)}`));
    summary = title;
  } else if (['purchase_orders.apply_vendor_document', 'purchase_orders.review_vendor_document', 'purchase_orders.separate_vendor_draft'].includes(operation)) {
    const target = record(input.target), draft = record(target?.data), vendor = readable(record(details.vendor)?.name);
    const duplicate = record(details.identity)?.status === 'duplicate';
    title = duplicate ? 'Use the existing document link' : target?.kind === 'draft' ? 'Create a draft purchase order' : 'Attach a vendor document';
    const separate = operation === 'purchase_orders.separate_vendor_draft';
    if (separate) title = 'Create a separate draft purchase order';
    fields.push(row('Vendor', vendor || 'Not supplied'), row('Target', duplicate ? 'Previously linked purchase order' : separate ? 'New draft, separate from existing orders' : target?.kind === 'draft' ? 'New tracking draft' : readable(record(details.existing)?.number) || 'Existing purchase order'));
    if (target?.kind === 'draft' && draft?.issueDate) fields.push(row('Effective PO date',text(draft.issueDate)));
    const candidates = record(details.separateDraft)?.candidates;
    if (separate && Array.isArray(candidates)) {
      const matches = candidates.map(candidate => {
        const po = record(candidate);
        return [readable(po?.number), text(po?.reason)].filter(Boolean).join(' - ');
      });
      fields.push(row('Existing purchase orders', matches.filter(Boolean).join('; ') || 'Numbers unavailable'));
    }
    const filename = text(record(details.source)?.fileName);
    const document = filename && !opaque.test(filename) && !/[\\/]/.test(filename) ? filename : '';
    if (document) fields.push(row('Original document', document));
    if (input.documentType) fields.push(row('Document type', humanize(text(input.documentType))));
    if (input.invoiceRef != null) fields.push(row('Vendor reference', readable(input.invoiceRef) || 'See original document'));
    if (input.documentDate) fields.push(row('Document date', text(input.documentDate)));
    summary = `${title}${vendor ? ` for ${vendor}` : ''}${document ? ` from ${document}` : ''}${input.invoiceRef && readable(input.invoiceRef) ? ` (reference ${readable(input.invoiceRef)})` : ''}`;
    if (!duplicate && draft) {
      const materials = Array.isArray(details.materials) ? details.materials.map(record) : [];
      const accounting = record(details.accounting);
      const savedLines = Array.isArray(accounting?.lines) ? accounting.lines : Array.isArray(draft.lineItems) ? draft.lineItems : [];
      const calculated: {lineTotal:string}[] = [];
      let freeTextCount = 0;
      for (let index=0; index<savedLines.length; index++) {
        const item=savedLines[index];
        const line = record(item); if (!line) continue;
        if (!line.materialId) {
          freeTextCount++;
          unlinkedLines.push({index,name:readable(line.description) || `Purchase line ${index+1}`,vendorSku:text(line.vendorSku) || null});
        }
        let extension = line.lineTotal;
        if (!accounting) {
          const qty = purchaseQuantity.safeParse(line.quantityOrdered), cost = purchaseUnitCost.safeParse(line.unitCost);
          if (qty.success && cost.success) {
            extension = purchaseLineTotal(qty.data,cost.data);
            calculated.push({lineTotal: String(extension)});
          }
        }
        const material = line.materialId ? materials.find(m => m?.id === line.materialId) : undefined;
        const unit = text(line.purchaseUnit ?? material?.purchaseUnit);
        lines.push({name: readable(line.description) || 'Purchase line', fields: [
          row('Catalog match', line.materialId ? `Matched: ${readable(line.materialName ?? material?.name) || 'catalog material'}` : 'Free text'),
          ...(line.materialSku ? [row('Material SKU', text(line.materialSku))] : []),
          ...(line.vendorSku ? [row('Vendor SKU', text(line.vendorSku))] : []),
          row('Quantity', [text(line.quantityOrdered) || 'Not supplied', unit || '(unit not supplied)'].join(' ')),
          row('Unit cost', amount(line.unitCost)), row(accounting ? 'Line total' : 'Calculated line total', amount(extension)),
          ...(line.notes ? [row('Notes', text(line.notes))] : []),
          ...(material?.conversion != null ? [row('Pack conversion', `${text(material.conversion)} ${text(material.inventoryUnit) || 'inventory units'} per ${unit || 'purchase unit'}`)] : []),
        ]});
      }
      if (draft.notes) fields.push(row('Purchase order notes', text(draft.notes)));
      const shipping = accounting ? accounting.shippingTotal : draft.shippingTotal, tax = accounting ? accounting.taxTotal : draft.taxTotal;
      const provisional = accounting?.expectedTaxProvisional ?? draft.expectedTaxProvisional;
      const charges = accounting?.otherCharges ?? draft.otherCharges;
      const subtotal = accounting?.subtotal ?? (!accounting && calculated.length && calculated.length === savedLines.length ? purchaseTotals(calculated).subtotal : null);
      let total = accounting?.grandTotal;
      if (!accounting && subtotal != null) {
        const t = purchaseChargeAmount.safeParse(tax), s = purchaseChargeAmount.safeParse(shipping);
        const extras = (Array.isArray(charges) ? charges : []).map(c => purchaseChargeAmount.safeParse(record(c)?.amount));
        if (t.success && s.success && (charges === undefined || Array.isArray(charges)) && extras.every(x => x.success)) {
          total = purchaseTotals(calculated, t.data, s.data, extras.flatMap(x => x.success ? [{amount:x.data}] : [])).grandTotal;
        }
      }
      fields.push(row(accounting ? 'Subtotal' : 'Calculated merchandise subtotal', amount(subtotal)), row('Shipping', amount(shipping)), row(provisional ? 'Expected tax (provisional)' : 'Tax', amount(tax)));
      const extraFields = Array.isArray(charges) ? charges.map(charge => row(readable(record(charge)?.description) || 'Other charge', amount(record(charge)?.amount))) : [];
      fields.push(...extraFields);
      fields.push(row(!accounting && total != null ? 'Calculated PO total' : 'PO total', amount(total)));
      if (lines.length) summary += `, with ${lines.length} ${lines.length === 1 ? 'line' : 'lines'} (${lines.length-freeTextCount} matched, ${freeTextCount} free-text)`;
      const extras = extraFields.slice(0,2).map(f => `${f.label}: ${f.value}`);
      if (extraFields.length > 2) extras.push(`${extraFields.length - 2} more charges in the review`);
      summary += `. Merchandise subtotal: ${amount(subtotal)}${!accounting && subtotal != null ? ' (calculated from reviewed lines)' : ''}. ${provisional ? 'Provisional tax' : 'Tax'}: ${amount(tax)}; shipping: ${amount(shipping)}; ${extras.length ? extras.join('; ') + '; ' : ''}PO total: ${amount(total)}`;
    }
    const reviewed = Array.isArray(saved?.effects) ? saved.effects : [];
    const scoped = reviewed.flatMap((e, index) => {
      if (e === 'vendor_document.attach_original') return [duplicate ? 'Use the original already linked to the purchase order' : 'Attach the original vendor document'];
      if (e === 'purchase_order.create_only_if_draft_target') return !duplicate && target?.kind === 'draft' ? ['Create a tracking draft purchase order'] : [];
      return typeof e === 'string' ? [effects[index]] : [];
    });
    if (text(preview?.summary).includes('No issue, receipt or payment.')) scoped.push('No purchase order will be issued, no stock received and no payment recorded.');
    effects.splice(0, effects.length, ...scoped);
  } else {
    // Only recognized scalar business fields become review prose. In particular
    // do not recurse through a writer's input, internal receipts or audit data.
    const before = record(details.before), changes = record(details.changes) ?? record(details.after);
    for (const key of ['orderNumber','number','name','title','audience','description','quantity','amount','type','before','after','from','to','reason','notes','status']) {
      if (changes && Object.hasOwn(changes, key)) {
        const from = readable(before?.[key]), to = changes[key] === null ? 'Cleared' : readable(changes[key]);
        if (to) fields.push(row(humanize(key), from ? `${from} → ${to}` : to));
        continue;
      }
      const value = readable(details[key] ?? input[key]);
      if (value) fields.push(row(humanize(key), ['from','to','status'].includes(key) ? value.replaceAll('_',' ') : value));
    }
    if (operation === 'purchase_orders.edit' && record(input.body)?.issueDate) fields.push(row('Effective PO date',
      `${text(record(details.purchaseOrder)?.issueDate).slice(0,10)} → ${text(record(input.body)?.issueDate).slice(0,10)}`));
    const prior = fields.find(r => ['Before','From'].includes(r.label)), next = fields.find(r => ['After','To'].includes(r.label));
    const change = prior && next ? `${prior.value} → ${next.value}` : fields.find(r => r.value.includes(' → '))?.value;
    if (change && change.length < 180) summary += `. Reviewed change: ${change}`;
    else {
      const facts = fields.filter(f => ['After','To','Quantity','Amount','Title','Description','Reason','Status'].includes(f.label) && f.value.length < 180).slice(0,2);
      if (facts.length) summary += `. ${facts.map(f => `${f.label}: ${f.value}`).join('; ')}`;
    }
  }
  // Display exact approved scalar inputs with their original paths. Unknown
  // objects may contain credentials, files or private handles; never dump them.
  function inspectInput(obj: RecordValue, path: string[]) {
    for (const [key, value] of Object.entries(obj)) {
      const next = [...path, key];
      if (/^(body|target|data|changes|after|lineItems|items|otherCharges|reviewedMaterials|landedCostAllocation)$/.test(key)) {
        if (Array.isArray(value)) value.forEach((v,i) => {const child = record(v); if (child && path.length < 12) inspectInput(child,[...next,String(i+1)]);});
        else { const child = record(value); if (child && path.length < 12) inspectInput(child,next); }
      } else if (/^(?:id|sourceId|vendorId|materialId|customerId|orderId|quoteId|reportId|productId|purchaseOrderId|receiptEventId|lineItemId|relatedOrderId|expectedVersion|targetState|kind|type|invoiceRef|documentType|documentDate|issueDate|receivedDate|expectedDate|taxTotal|shippingTotal|expectedTaxProvisional|separateDraftConfirmed|description|vendorSku|quantityOrdered|quantityToReceive|unitCost|amount|quantity|allocatable|method|includeFreight|manualLandedAmount|minimum|conversion|purchaseUnit|inventoryUnit|preferredVendorId|paymentTerms|paymentMethod|title|audience|before|after|from|to|status|reason|notes|name)$/.test(key)) {
        const scalar = value === null ? 'null' : ['boolean','number','string'].includes(typeof value) ? String(value) : null;
        if (scalar !== null && scalar.length <= 2000 && !/^[{[]|https?:\/\/|\bBearer\s+/i.test(scalar)) technical.push(row(`Input / ${next.join(' / ')}`,scalar));
      }
    }
  }
  inspectInput(input, []);
  if (operation === 'purchase_orders.create') return {title,fields,lines,technical,effects,unlinkedLines,
    summary:`Prepared for review: ${summary}. Selecting GO creates a draft PO only; receiving stock and recording payment are separate actions. The original vendor PDF is not linked by this action.`};
  const sentence = summary.replace(/[.!?]$/, '');
  const excluded = effects.find(e => e.startsWith('No purchase order will be issued'));
  const included = effects.filter(e => e !== excluded && !e.startsWith('See the saved effect')).slice(0,2).map(e => e.replace(/[.!?]$/, ''));
  const outcome = included.length ? `Selecting GO would ${included.map(e => e.charAt(0).toLowerCase()+e.slice(1)).join(' and ')}.` : 'Review the saved effects before selecting GO.';
  return {title, fields, lines, technical, effects, unlinkedLines, summary: `Prepared for review: ${sentence.charAt(0).toLowerCase()}${sentence.slice(1)}. ${outcome}${excluded ? ' ' + excluded : ''}`};
}

function amount(value: unknown) {
  const s = text(value); if (!/^\d+(?:\.\d+)?$/.test(s)) return 'Not supplied';
  const [whole, fraction = ''] = s.split('.');
  return `$${whole}.${fraction.replace(/0+$/, '').padEnd(2, '0')}`;
}

/** Call only after persistence or authorized history projection; not a verifier. */
export function summarizeSavedNativeProposal(plan: unknown): string | null {
  const p = record(plan);
  if (p?.action !== 'native.reviewed_operation' || !/^[a-f0-9]{64}$/.test(text(p.proposalFingerprint))) return null;
  return presentNativeReview(text(p.operation), p.snapshot)?.summary ?? null;
}
