// Server template comments belong to the markup, not to script strings or template expressions.
const JINJA_EXTENSIONS = ['j2', 'jinja', 'twig', 'njk', 'html', 'htm'];
export const BRACE_TEMPLATE_EXTENSIONS = [...JINJA_EXTENSIONS, 'liquid'];

function expressionEnd(text, start, end) {
  let quote = '';
  for (let i = start; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = '';
    } else if (text.startsWith(end, i)) {
      return i + end.length;
    } else if (c === '"' || c === "'") {
      quote = c;
    }
  }
  return -1;
}

function commentSpans(text, extension) {
  const liquid = extension === 'liquid';
  const tokens = /<!--|<(script|style)\b[^<>]*>|\{\{|\{%|(?<!\{)\{#/gi;
  const spans = [];
  // Without this, every tag that never closes would read the rest of the file again.
  const unclosed = new Set();
  let match;
  while ((match = tokens.exec(text)) !== null) {
    const start = match.index;
    const after = tokens.lastIndex;
    const token = match[0];
    if (token === '<!--') {
      const close = /--!?>/g;
      close.lastIndex = after;
      tokens.lastIndex = close.exec(text) ? close.lastIndex : text.length;
    } else if (match[1]) {
      const close = new RegExp(`</${match[1]}\\s*>`, 'gi');
      close.lastIndex = after;
      tokens.lastIndex = close.exec(text) ? close.lastIndex : text.length;
    } else if (token === '{{') {
      const end = expressionEnd(text, after, '}}');
      if (end === -1) break;
      spans.push({ start, end });
      tokens.lastIndex = end;
    } else if (token === '{#' && !liquid) {
      const close = text.indexOf('#}', after);
      if (close === -1) break;
      spans.push({ start, end: close + 2, contentStart: after + Number(text[after] === '-'), contentEnd: close - Number(text[close - 1] === '-') });
      tokens.lastIndex = close + 2;
    } else if (token === '{%') {
      const end = expressionEnd(text, after, '%}');
      if (end === -1) break;
      const tag = text.slice(after, end - 2).replace(/^-|-$/g, '').trim();
      tokens.lastIndex = end;
      if (tag === 'raw' || tag === 'verbatim' || (liquid && tag === 'comment')) {
        const close = new RegExp(`\\{%-?\\s*end${tag}\\s*-?%\\}`, 'g');
        close.lastIndex = end;
        const found = unclosed.has(tag) ? null : close.exec(text);
        if (found) {
          if (tag === 'comment') {
            spans.push({ start, end: close.lastIndex, contentStart: end, contentEnd: found.index });
          } else {
            spans.push({ start, end }, { start: found.index, end: close.lastIndex });
          }
          tokens.lastIndex = close.lastIndex;
        } else {
          unclosed.add(tag);
          spans.push({ start, end });
        }
      } else {
        spans.push({ start, end });
      }
    }
  }
  return spans;
}

// Do not carry an open delimiter across a missing diff line. For known whole-file input,
// unchanged lines supply the same context as the HTML reader.
export function readBraceTemplateComments(lines, extension) {
  const output = [];
  for (let start = 0; start < lines.length;) {
    let end = start + 1;
    while (end < lines.length && lines[end].number === lines[end - 1].number + 1) end += 1;
    const part = lines.slice(start, end);
    const text = part.map((line) => line.text).join('\n');
    const spans = commentSpans(text, extension);
    let offset = 0;
    let firstSpan = 0;
    for (const line of part) {
      const lineEnd = offset + line.text.length;
      while (firstSpan < spans.length && spans[firstSpan].end <= offset) firstSpan += 1;
      let masked = '';
      let mask = '';
      let at = offset;
      const comments = [];
      for (let s = firstSpan; s < spans.length && spans[s].start < lineEnd; s += 1) {
        const span = spans[s];
        const from = Math.max(offset, span.start);
        const to = Math.min(lineEnd, span.end);
        masked += text.slice(at, from) + ' '.repeat(to - from);
        mask += ' '.repeat(from - at);
        if (span.contentStart === undefined) {
          mask += ' '.repeat(to - from);
        } else {
          mask += text.slice(from, to);
          const contentStart = Math.max(from, span.contentStart);
          const contentEnd = Math.min(to, span.contentEnd);
          comments.push(contentStart < contentEnd ? text.slice(contentStart, contentEnd).trim() : '');
        }
        at = to;
      }
      masked += text.slice(at, lineEnd);
      mask += ' '.repeat(lineEnd - at);
      output.push({ line: { ...line, text: masked }, mask, comments });
      offset = lineEnd + 1;
    }
    start = end;
  }
  return output;
}
