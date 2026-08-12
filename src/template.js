'use strict';

/**
 * Placeholder rendering. Deliberately tiny and non-evaluating — a template is
 * text with {{token}} holes, nothing more. No expression evaluation means a
 * pasted spreadsheet value can never become executable.
 */

const PLACEHOLDERS = ['name', 'first_name', 'last_name', 'client', 'email'];

/** Values available to a template for one recipient. */
function fieldsFor(recipient) {
  const name = String(recipient.name || '').trim();
  const parts = name.split(/\s+/).filter(Boolean);
  return {
    name,
    first_name: parts[0] || '',
    last_name: parts.length > 1 ? parts[parts.length - 1] : '',
    client: String(recipient.client || '').trim(),
    email: String(recipient.email || '').trim(),
  };
}

/**
 * Replaces {{token}} (any inner spacing, case-insensitive) with the matching
 * field. Unknown tokens are left untouched so a typo is visible in the preview
 * rather than silently becoming an empty string.
 */
function render(template, recipient) {
  const fields = fieldsFor(recipient);
  return String(template).replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (match, token) => {
    const key = token.toLowerCase();
    return Object.prototype.hasOwnProperty.call(fields, key) ? fields[key] : match;
  });
}

/** Tokens used in a template that we do not know how to fill. */
function unknownTokens(template) {
  const found = new Set();
  for (const m of String(template).matchAll(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi)) {
    const key = m[1].toLowerCase();
    if (!PLACEHOLDERS.includes(key)) found.add(m[1]);
  }
  return [...found];
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Wraps a plain-text body in minimal, mail-client-safe HTML. Bare URLs become
 * links; blank lines become paragraphs. Inline styles only — every stylesheet
 * and <style> block gets stripped by one mail client or another.
 */
function textToHtml(text) {
  const paragraphs = String(text)
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((block) =>
      escapeHtml(block.trim())
        .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" style="color:#2563eb">$1</a>')
        .replace(/\n/g, '<br>')
    )
    .filter(Boolean)
    .map((html) => `<p style="margin:0 0 16px">${html}</p>`)
    .join('');

  return (
    '<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;' +
    'font-size:15px;line-height:1.6;color:#1f2937;max-width:640px">' +
    paragraphs +
    '</div>'
  );
}

/** Cheap HTML -> text fallback for the multipart alternative. */
function htmlToText(html) {
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Builds the final subject / html / text for one recipient.
 * Always sends both parts so text-only clients are not left with markup.
 */
function buildMessage({ subject, body, isHtml }, recipient) {
  const renderedSubject = render(subject, recipient).replace(/[\r\n]+/g, ' ').trim();
  const renderedBody = render(body, recipient);
  return {
    subject: renderedSubject,
    html: isHtml ? renderedBody : textToHtml(renderedBody),
    text: isHtml ? htmlToText(renderedBody) : renderedBody,
  };
}

/**
 * Picks the content for one message. In individual mode the message carries its
 * own subject/body; in template mode those are null and the campaign's are used.
 * Both modes converge here, so everything downstream stays mode-agnostic.
 */
function resolveContent(campaign, message) {
  const hasOwn = Boolean(message && message.subject && message.body);
  return {
    subject: hasOwn ? message.subject : campaign.subject,
    body: hasOwn ? message.body : campaign.body,
    isHtml:
      message && message.is_html !== null && message.is_html !== undefined
        ? Boolean(message.is_html)
        : Boolean(campaign.is_html),
  };
}

module.exports = {
  render,
  buildMessage,
  resolveContent,
  unknownTokens,
  escapeHtml,
  textToHtml,
  PLACEHOLDERS,
};
