import type { AssistantExtractedFile } from '../assistantAttachmentExtraction';

/** Inspect a bounded range of already-released text. A PDF marker is not
 * evidence of page contents, and machine text says nothing about layout. */
export function inspectDocumentText(extracted: AssistantExtractedFile, input: { pages?: number[]; startCharacter?: number; charLimit?: number }) {
  const pdf = extracted.mimeType === 'application/pdf';
  let source = extracted.text;
  let evidenceRanges = [{ start: 0, end: source.length }];
  if (pdf) {
    const markers = Array.from(source.matchAll(/^\[PDF page (\d+)\]/gm));
    const mapped = markers.length === extracted.pageCount && markers[0]?.index === 0 && markers.every((m, i) => Number(m[1]) === i + 1);
    if (input.pages?.some(p => extracted.pageCount !== null && p > extracted.pageCount)) throw new Error('Requested page is outside this PDF.');
    if (input.pages && !mapped) source = '';
    if (mapped) {
      const blocks = markers.map((m, i) => ({ labelLength: m[0].length, text: source.slice(m.index!, markers[i + 1]?.index) }));
      const selected = input.pages ? input.pages.map(p => blocks[p - 1]!) : blocks;
      source = selected.map(block => block.text).join(input.pages ? '\n' : '');
      let offset = 0;
      evidenceRanges = selected.map(block => {
        const range = { start: offset + block.labelLength, end: offset + block.text.length };
        offset = range.end + (input.pages ? 1 : 0);
        return range;
      });
    }
  }
  const start = Math.min(input.startCharacter ?? 0, source.length);
  const end = Math.min(start + (input.charLimit ?? 24_000), source.length);
  const meaningful = evidenceRanges.some(r => /[^\s\u0000-\u001F\u007F-\u009F\u200B-\u200F]/.test(source.slice(Math.max(start, r.start), Math.min(end, r.end))));
  const complete = meaningful && extracted.mimeType === 'text/plain' && start === 0 && end === source.length;
  const warnings = extracted.warnings.filter(w => !pdf || !w.startsWith('Pages ') || !w.includes('need visual reading'));
  const sparsePages = extracted.scannedPageNumbers.filter(p => !input.pages || input.pages.includes(p));
  if (sparsePages.length) warnings.push(`Pages ${sparsePages.join(', ')} have little or no extracted text.`);
  const notice = [pdf ? 'Visual inspection was not performed. Only machine-readable text is available; images and layout were not checked.' : 'Only extracted text was inspected.',
    ...(!meaningful && (start > 0 || end < source.length) ? ['No readable content in this range; inspect a different character range.'] : []),
    ...(!meaningful || sparsePages.length ? ['For missing content, provide searchable text, an OCR copy, or a transcription.'] : [])].join(' ');
  return { text: meaningful ? source.slice(start, end) : '', ...(input.pages ? { requestedPages: input.pages } : {}), visualInspectionPerformed: false, notice,
    coverage: complete ? 'complete' : meaningful ? 'partial' : 'unavailable', complete, warnings, startCharacter: start, endCharacter: end, totalCharacters: source.length, omittedBefore: start, omittedAfter: source.length - end };
}
