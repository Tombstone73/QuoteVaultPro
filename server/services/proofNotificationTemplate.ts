/**
 * Normalize an email subject to ASCII-safe punctuation so mail clients render it correctly.
 * Replaces common non-ASCII typographic characters that cause UTF-8/Latin-1 mojibake.
 * Must be applied to every outbound subject just before transport — do not mutate stored templates.
 */
export function sanitizeEmailSubject(subject: string): string {
  return subject
    .replace(/[\u2013\u2014]/g, " - ")  // en dash, em dash → spaced hyphen
    .replace(/[\u2018\u2019]/g, "'")     // smart single quotes → straight apostrophe
    .replace(/[\u201C\u201D]/g, '"')     // smart double quotes → straight double quote
    .replace(/ {2,}/g, " ")             // collapse multiple spaces
    .trim();
}

/** Build the built-in default proof notification subject (ASCII-safe). */
export function buildDefaultProofEmailSubject(versionNumber: number): string {
  return `Proof Ready for Review - Version ${versionNumber}`;
}

export function buildProofEmailHtml(args: {
  proofLink: string;
  versionNumber: number;
  sentToName: string | null;
  customerMessage: string | null;
  fromName: string;
}): string {
  const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!));
  const greeting = args.sentToName ? `Hi ${escapeHtml(args.sentToName)},` : "Hi,";
  const customBody = args.customerMessage
    ? `<p style="margin:0 0 16px 0;">${escapeHtml(args.customerMessage).replace(/\n/g, "<br>")}</p>`
    : "";

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="font-family:Arial,sans-serif;line-height:1.6;color:#333;max-width:600px;margin:0 auto;padding:20px;">
  <p style="margin:0 0 16px 0;">${greeting}</p>
  <p style="margin:0 0 16px 0;">A proof is ready for your review (Version ${args.versionNumber}). Please click the button below to view and respond.</p>
  ${customBody}
  <div style="text-align:center;margin:32px 0;">
    <a href="${args.proofLink}"
       style="display:inline-block;background-color:#2563eb;color:#fff;text-decoration:none;padding:14px 28px;border-radius:6px;font-size:16px;font-weight:600;">
      Review Proof
    </a>
  </div>
  <p style="margin:0 0 8px 0;font-size:13px;color:#666;">
    If the button doesn't work, copy and paste this link into your browser:
  </p>
  <p style="margin:0 0 24px 0;font-size:13px;word-break:break-all;">
    <a href="${args.proofLink}" style="color:#2563eb;">${args.proofLink}</a>
  </p>
  <hr style="border:none;border-top:1px solid #eee;margin:24px 0;">
  <p style="margin:0;font-size:12px;color:#999;">
    This link expires in 30 days. If you have questions, reply to this email or contact your account manager.
  </p>
</body>
</html>`;
}
