/* ──────────────────────────────────────
   Stroke — HTML mailer helpers
   Used by the browser (window.Mailer) and by the backend (require), so the
   preview and the email that is sent are always built by the same code.
   ────────────────────────────────────── */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Mailer = factory();
})(typeof self !== 'undefined' ? self : this, () => {
  const WIDTH = 600;
  const GMAIL_CLIP_BYTES = 102 * 1024;

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /* ── Tags ── */

  const TAG = /\{\{\s*([^{}]+?)\s*\}\}/g;
  const tagKey = name => String(name).replace(/&amp;/g, '&').trim().toLowerCase();

  /**
   * Replace {{column}} with the row's value. Unknown tags are left as they are.
   * With html: true the values are escaped, so a "<" in a CSV cannot break the layout.
   */
  function fillTags(template, headers, row, { html = false } = {}) {
    const values = new Map();
    headers.forEach((header, i) => {
      const key = tagKey(header);
      if (!values.has(key)) values.set(key, String(row[i] ?? ''));
    });
    return String(template || '').replace(TAG, (tag, name) => {
      const value = values.get(tagKey(name));
      if (value === undefined) return tag;
      return html ? escapeHtml(value) : value;
    });
  }

  function unknownTags(template, headers) {
    const known = new Set(headers.map(tagKey));
    const found = [...String(template || '').matchAll(TAG)].map(m => m[1]);
    return [...new Set(found.filter(name => !known.has(tagKey(name))))];
  }

  /* ── Colours ── */

  function parseColour(colour) {
    const hex = String(colour).trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hex) {
      const full = hex[1].length === 3 ? hex[1].replace(/./g, c => c + c) : hex[1];
      return [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16));
    }
    const rgb = String(colour).match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
    return rgb ? rgb.slice(1, 4).map(Number) : null;
  }

  const lightness = ([r, g, b]) => (Math.max(r, g, b) + Math.min(r, g, b)) / 510;

  // Inverting HSL lightness keeps the hue: every channel moves by the same amount.
  function invertLightness(rgb) {
    const shift = 255 - Math.max(...rgb) - Math.min(...rgb);
    return rgb.map(channel => Math.round(Math.min(255, Math.max(0, channel + shift))));
  }

  /**
   * Roughly how a mail app recolours a colour in dark mode.
   * mode 'partial' darkens light backgrounds and lightens dark text (Gmail on Android, Outlook apps);
   * mode 'full' flips everything (Gmail on iPhone, Outlook on Windows).
   */
  function darkModeColour(colour, role, mode) {
    const rgb = parseColour(colour);
    if (!rgb) return colour;
    const light = lightness(rgb) > 0.5;
    const flips = mode === 'full' || (mode === 'partial' && (role === 'background' ? light : !light));
    const [r, g, b] = flips ? invertLightness(rgb) : rgb;
    return `rgb(${r}, ${g}, ${b})`;
  }

  function contrast(a, b) {
    const luminance = colour => {
      const [r, g, b2] = parseColour(colour).map(channel => {
        const c = channel / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b2;
    };
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  }

  /** The appearances in which this text would be hard to read (WCAG contrast below 4.5). */
  function unreadableIn(text, background) {
    if (!parseColour(text) || !parseColour(background)) return [];
    return ['light', 'partial', 'full'].filter(mode =>
      contrast(darkModeColour(text, 'text', mode), darkModeColour(background, 'background', mode)) < 4.5);
  }

  const SAFE_COLOURS = [
    { id: 'black', name: 'Black, pale yellow button', background: '#000000', text: '#FFFFFF', button: '#FFF0A8', buttonText: '#000000' },
    { id: 'white', name: 'White, black button', background: '#FFFFFF', text: '#111111', button: '#111111', buttonText: '#FFFFFF' },
    { id: 'cream', name: 'Cream, maroon button', background: '#FFF6E0', text: '#2B1608', button: '#4A140B', buttonText: '#FFFFFF' },
    { id: 'navy', name: 'Navy, pale blue button', background: '#0B1B3A', text: '#FFFFFF', button: '#D6E6FF', buttonText: '#0B1B3A' },
    { id: 'green', name: 'Dark green, pale mint button', background: '#0A2A1C', text: '#FFFFFF', button: '#D5F7E3', buttonText: '#0A2A1C' }
  ];

  /* ── Building the email ── */

  /** A link that is safe to put in an email, or '' when there is none. */
  function cleanLink(link) {
    const value = String(link || '').trim();
    if (!value) return '';
    if (/^(https?:|mailto:|tel:|\{\{)/i.test(value)) return value;
    if (/^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(value)) return `mailto:${value}`;
    if (/^\+?[\d\s()-]{7,}$/.test(value)) return `tel:${value.replace(/[^\d+]/g, '')}`;
    if (/^[a-z][a-z\d+.-]*:/i.test(value)) return '';
    return `https://${value}`;
  }

  const FONT = "font-family:'Helvetica Neue',Helvetica,Arial,sans-serif";
  const textLines = text => escapeHtml(text).replace(/\r?\n/g, '<br>');

  // display:block, zero line-height and zero padding are what remove the gaps between stacked pictures.
  function renderPicture(block) {
    const image = `<img src="${escapeHtml(block.url)}" alt="${escapeHtml(block.alt)}" width="${WIDTH}" border="0" style="display:block;width:100%;max-width:${WIDTH}px;height:auto;border:0;outline:none;text-decoration:none">`;
    const link = cleanLink(block.link);
    const content = link
      ? `<a href="${escapeHtml(link)}" target="_blank" style="display:block;text-decoration:none">${image}</a>`
      : image;
    return `<tr><td style="padding:0;font-size:0;line-height:0">${content}</td></tr>`;
  }

  function renderSection(block) {
    const { background, text, button, buttonText } = block.colours;
    const colour = `color:${escapeHtml(text)}`;
    const parts = [];
    if (block.heading) parts.push(`<p style="margin:0 0 12px;${FONT};font-size:22px;line-height:28px;font-weight:bold;${colour}">${textLines(block.heading)}</p>`);
    if (block.text) parts.push(`<p style="margin:0 0 20px;${FONT};font-size:16px;line-height:24px;${colour}">${textLines(block.text)}</p>`);
    const link = cleanLink(block.buttonLink);
    if (block.buttonLabel && link) {
      parts.push(
        `<table role="presentation" align="${block.align === 'left' ? 'left' : 'center'}" cellpadding="0" cellspacing="0" border="0" style="margin:0 ${block.align === 'left' ? '0' : 'auto'} 20px"><tr>` +
        `<td align="center" bgcolor="${escapeHtml(button)}" style="background-color:${escapeHtml(button)};border-radius:6px">` +
        `<a href="${escapeHtml(link)}" target="_blank" style="display:inline-block;padding:14px 28px;${FONT};font-size:16px;line-height:20px;font-weight:bold;color:${escapeHtml(buttonText)};text-decoration:none">${escapeHtml(block.buttonLabel)}</a>` +
        '</td></tr></table>' + (block.align === 'left' ? '<div style="clear:both;font-size:0;line-height:0">&nbsp;</div>' : '')
      );
    }
    if (block.footer) parts.push(`<p style="margin:0;${FONT};font-size:12px;line-height:18px;${colour}">${textLines(block.footer)}</p>`);
    const align = block.align === 'left' ? 'left' : 'center';
    return `<tr><td align="${align}" bgcolor="${escapeHtml(background)}" style="padding:28px 24px;text-align:${align};background-color:${escapeHtml(background)}">${parts.join('\n')}</td></tr>`;
  }

  /** The complete email for a list of picture and section blocks. */
  function renderMailer({ blocks, background }) {
    const page = escapeHtml(background || '#FFFFFF');
    const rows = blocks
      .filter(block => block.type === 'section' || block.url)
      .map(block => (block.type === 'section' ? renderSection(block) : renderPicture(block)))
      .join('\n');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
</head>
<body style="margin:0;padding:0;background-color:${page}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${page}" style="background-color:${page}">
<tr><td align="center" style="padding:0">
<!--[if mso]><table role="presentation" width="${WIDTH}" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:${WIDTH}px;border-collapse:collapse">
${rows}
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>`;
  }

  /** Put a signature at the end of the email. Its own white strip keeps it readable on any mailer colour. */
  function addSignature(html, signature) {
    if (!signature) return html;
    const block = `<div style="padding:20px 24px;background-color:#ffffff;color:#222222;${FONT};font-size:14px;line-height:20px">${signature}</div>`;
    const end = html.toLowerCase().lastIndexOf('</body>');
    return end === -1 ? html + block : html.slice(0, end) + block + html.slice(end);
  }

  /** Plain-text version for mail apps that do not show HTML. */
  function toPlainText(html) {
    return String(html || '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(head|style|script|title)\b[\s\S]*?<\/\1>/gi, '')
      .replace(/<img\b[^>]*?\balt="([^"]*)"[^>]*>/gi, '$1\n')
      .replace(/<a\b[^>]*?\bhref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => {
        const text = label.replace(/<[^>]+>/g, '').trim();
        return text && text !== href ? `${text} (${href})` : href;
      })
      .replace(/<br\s*\/?>|<\/(p|div|tr|h[1-6]|li)>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
      .replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  return {
    GMAIL_CLIP_BYTES, SAFE_COLOURS, escapeHtml, fillTags, unknownTags, parseColour,
    darkModeColour, unreadableIn, cleanLink, renderMailer, addSignature, toPlainText
  };
});
