// Zero-dependency, offline-friendly, XSS-safe GFM Markdown renderer
// Shared by Web UI (ES module in browser) and Node.js unit tests.

const MAX_INLINE_DEPTH = 8;
const MAX_BLOCK_DEPTH = 16;
const ESCAPABLE_PUNCT = /^([\\`*_{}\[\]()#+\-.!|>~&])/;
const WORD_CHAR = /[A-Za-z0-9_]/;

export function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderMarkdown(md) {
  const normalized = String(md ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '');
  const lines = normalized.split('\n');
  const html = renderBlocks(lines, 0);
  return `<div class="md-view">${html}</div>`;
}

export function renderInlineMarkdown(text) {
  const normalized = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '');
  return renderInline(normalized, 0, false);
}

// ==================== BLOCK PARSER ====================

function renderBlocks(lines, depth) {
  if (depth > MAX_BLOCK_DEPTH) {
    return `<p>${esc(lines.join('\n')).replace(/\n/g, '<br />')}</p>`;
  }

  let html = '';
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 1. Blank line
    if (/^[ \t]*$/.test(line)) {
      i += 1;
      continue;
    }

    // 2. Fenced code block (``` or ~~~)
    const fence = matchFenceOpen(line);
    if (fence) {
      const codeLines = [];
      i += 1;
      while (i < lines.length && !isFenceClose(lines[i], fence.char, fence.len)) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // consume closing fence
      html += renderCodeBlock(fence.lang, codeLines.join('\n'));
      continue;
    }

    // 3. ATX Heading (# .. ######)
    const heading = matchHeading(line);
    if (heading) {
      html += `<h${heading.level}>${renderInline(heading.text, 0, false)}</h${heading.level}>`;
      i += 1;
      continue;
    }

    // 4. Horizontal rule (---, ***, ___)
    if (isHorizontalRule(line)) {
      html += '<hr />';
      i += 1;
      continue;
    }

    // 5. GFM Table (header row + delimiter row)
    if (i + 1 < lines.length) {
      const tableHeader = tryParseTableHeader(lines[i], lines[i + 1]);
      if (tableHeader) {
        const bodyRows = [];
        i += 2;
        while (i < lines.length) {
          const rowLine = lines[i];
          if (/^[ \t]*$/.test(rowLine)) break;
          if (
            !rowLine.trimStart().startsWith('|') &&
            (matchFenceOpen(rowLine) ||
              matchHeading(rowLine) ||
              isHorizontalRule(rowLine) ||
              matchBlockquote(rowLine) !== null ||
              matchListItem(rowLine) !== null)
          ) {
            break;
          }
          if (!rowLine.includes('|')) break;
          bodyRows.push(splitTableRow(rowLine));
          i += 1;
        }
        html += renderTable(tableHeader.headers, tableHeader.alignments, bodyRows);
        continue;
      }
    }

    // 6. Blockquote (> ...)
    if (matchBlockquote(line) !== null) {
      const quoteLines = [];
      while (i < lines.length) {
        const stripped = matchBlockquote(lines[i]);
        if (stripped !== null) {
          quoteLines.push(stripped);
          i += 1;
          continue;
        }
        break;
      }
      html += `<blockquote>${renderBlocks(quoteLines, depth + 1)}</blockquote>`;
      continue;
    }

    // 7. List (unordered / ordered + nested + GFM task lists)
    const firstItem = matchListItem(line);
    if (firstItem && firstItem.indent <= 3) {
      const parsed = parseList(lines, i, firstItem.indent, firstItem.kind, depth);
      html += parsed.html;
      i = parsed.nextIndex;
      continue;
    }

    // 8. Paragraph
    const paraLines = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (/^[ \t]*$/.test(cur)) break;
      if (paraLines.length > 0) {
        if (
          matchFenceOpen(cur) ||
          matchHeading(cur) ||
          isHorizontalRule(cur) ||
          matchBlockquote(cur) !== null
        ) {
          break;
        }
        const maybeList = matchListItem(cur);
        if (maybeList && maybeList.indent <= 3) break;
        if (i + 1 < lines.length && tryParseTableHeader(cur, lines[i + 1])) break;
      }
      paraLines.push(cur.trim());
      i += 1;
    }
    if (paraLines.length > 0) {
      html += `<p>${paraLines.map((l) => renderInline(l, 0, false)).join('<br />')}</p>`;
    }
  }

  return html;
}

function matchFenceOpen(line) {
  const m = /^[ ]{0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
  if (!m) return null;
  const marker = m[1];
  const info = (m[2] || '').trim();
  // CommonMark: backtick fence info string cannot contain backticks
  if (marker[0] === '`' && info.includes('`')) return null;
  const lang = info ? info.split(/\s+/)[0] : '';
  return { char: marker[0], len: marker.length, lang };
}

function isFenceClose(line, char, minLen) {
  const m = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!m) return false;
  return m[1][0] === char && m[1].length >= minLen;
}

function renderCodeBlock(lang, code) {
  const safeLangClass = lang ? lang.replace(/[^A-Za-z0-9_+-]/g, '') : '';
  const langHeader = lang ? `<div class="md-code-lang">${esc(lang)}</div>` : '';
  const clsAttr = safeLangClass ? ` class="language-${esc(safeLangClass)}"` : '';
  return `<div class="md-code-block">${langHeader}<pre><code${clsAttr}>${esc(code)}</code></pre></div>`;
}

function matchHeading(line) {
  const m = /^[ ]{0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
  if (!m) return null;
  const level = m[1].length;
  const raw = (m[2] || '').replace(/[ \t]+#+[ \t]*$/, '').trim();
  return { level, text: raw };
}

function isHorizontalRule(line) {
  return /^[ ]{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);
}

function matchBlockquote(line) {
  const m = /^[ ]{0,3}> ?(.*)$/.exec(line);
  return m ? m[1] : null;
}

function matchListItem(line) {
  const ul = /^([ \t]*)([-*+])[ \t]+(.*)$/.exec(line);
  if (ul) {
    return {
      kind: 'ul',
      indent: countLeadingSpaces(ul[1]),
      markerLen: ul[2].length + 1,
      start: 1,
      content: ul[3],
    };
  }
  const ol = /^([ \t]*)(\d{1,9})([.)])[ \t]+(.*)$/.exec(line);
  if (ol) {
    return {
      kind: 'ol',
      indent: countLeadingSpaces(ol[1]),
      markerLen: ol[2].length + ol[3].length + 1,
      start: Number(ol[2]),
      content: ol[4],
    };
  }
  return null;
}

function parseList(lines, startIndex, baseIndent, kind, depth) {
  const items = [];
  let i = startIndex;
  let firstStart = 1;
  let hasTaskItems = false;

  while (i < lines.length) {
    const item = matchListItem(lines[i]);
    if (!item || item.kind !== kind || item.indent !== baseIndent) break;
    if (items.length === 0) firstStart = item.start;

    // Store continuation entries as { raw, indented } so we dedent consistently
    const rawContLines = [];
    const minChildIndent = baseIndent + 2;
    i += 1;

    while (i < lines.length) {
      const cur = lines[i];

      // Blank line: keep inside this item only if followed by a more-indented continuation
      if (/^[ \t]*$/.test(cur)) {
        let look = i + 1;
        while (look < lines.length && /^[ \t]*$/.test(lines[look])) look += 1;
        if (look >= lines.length) {
          i = look;
          break;
        }
        const nextLine = lines[look];
        const nextIndent = countLeadingSpaces(nextLine);
        if (nextIndent >= minChildIndent) {
          rawContLines.push({ raw: '', indented: false });
          i += 1;
          continue;
        }
        // If next non-blank line is another sibling item at same indent, advance past blanks
        const nextSibling = matchListItem(nextLine);
        if (nextSibling && nextSibling.kind === kind && nextSibling.indent === baseIndent) {
          i = look;
        }
        break;
      }

      const curIndent = countLeadingSpaces(cur);
      const curListItem = matchListItem(cur);

      // Next sibling or outer-level list item ends current item
      if (curListItem && curListItem.indent <= baseIndent) break;

      // Indented continuation (sub-list, nested code block, indented line)
      if (curIndent >= minChildIndent) {
        rawContLines.push({ raw: cur, indented: true, indent: curIndent });
        i += 1;
        continue;
      }

      // Stop on block boundaries at outer level
      if (
        matchFenceOpen(cur) ||
        matchHeading(cur) ||
        isHorizontalRule(cur) ||
        matchBlockquote(cur) !== null
      ) {
        break;
      }
      if (i + 1 < lines.length && tryParseTableHeader(cur, lines[i + 1])) break;

      // Lazy continuation line belonging to same item
      rawContLines.push({ raw: cur.trim(), indented: false });
      i += 1;
    }

    // Compute exact relative dedent across indented continuation lines (preserves 2/3/4-space nested lists)
    let childDedent = Infinity;
    for (const entry of rawContLines) {
      if (entry.indented && entry.indent < childDedent) {
        childDedent = entry.indent;
      }
    }
    const dedentBy = Number.isFinite(childDedent) ? childDedent : minChildIndent;

    const itemLines = [item.content];
    for (const entry of rawContLines) {
      itemLines.push(entry.indented ? dedentLine(entry.raw, dedentBy) : entry.raw);
    }

    // Trim trailing empty lines inside item
    while (itemLines.length > 1 && /^[ \t]*$/.test(itemLines[itemLines.length - 1])) {
      itemLines.pop();
    }

    // Check GFM task list item: [ ] or [x] / [X]
    let taskChecked = null;
    const taskMatch = /^\[([ xX])\][ \t]+(.*)$/.exec(itemLines[0]);
    if (taskMatch) {
      hasTaskItems = true;
      taskChecked = taskMatch[1].toLowerCase() === 'x';
      itemLines[0] = taskMatch[2];
    }

    items.push({ itemLines, taskChecked });
  }

  const tag = kind === 'ol' ? 'ol' : 'ul';
  const attrs = [];
  if (kind === 'ol' && firstStart !== 1) attrs.push(`start="${firstStart}"`);
  if (hasTaskItems) attrs.push('class="md-task-list"');
  const openTag = attrs.length > 0 ? `<${tag} ${attrs.join(' ')}>` : `<${tag}>`;

  const renderedItems = items
    .map(({ itemLines, taskChecked }) => {
      const checkbox =
        taskChecked === null
          ? ''
          : `<input type="checkbox" class="md-task-checkbox" disabled${taskChecked ? ' checked' : ''} />`;
      const liAttr = taskChecked === null ? '' : ' class="md-task-item"';

      // Simple tight item without sub-blocks
      if (!itemHasNestedBlocks(itemLines)) {
        const body = itemLines.map((l) => renderInline(l, 0, false)).join('<br />');
        return `<li${liAttr}>${checkbox}${body}</li>`;
      }

      // Complex item with nested lists / code blocks / quotes / tables
      const innerHtml = renderBlocks(itemLines, depth + 1);
      if (checkbox) {
        // Place checkbox inside first paragraph if present
        if (innerHtml.startsWith('<p>')) {
          return `<li${liAttr}><p>${checkbox}${innerHtml.slice(3)}</li>`;
        }
        return `<li${liAttr}>${checkbox}${innerHtml}</li>`;
      }
      return `<li${liAttr}>${innerHtml}</li>`;
    })
    .join('');

  return { html: `${openTag}${renderedItems}</${tag}>`, nextIndex: i };
}

function itemHasNestedBlocks(itemLines) {
  if (itemLines.length <= 1) return false;
  for (let idx = 1; idx < itemLines.length; idx += 1) {
    const l = itemLines[idx];
    if (
      /^[ \t]*$/.test(l) ||
      matchFenceOpen(l) ||
      matchHeading(l) ||
      isHorizontalRule(l) ||
      matchBlockquote(l) !== null ||
      matchListItem(l) !== null
    ) {
      return true;
    }
    if (idx + 1 < itemLines.length && tryParseTableHeader(l, itemLines[idx + 1])) {
      return true;
    }
  }
  return false;
}

function countLeadingSpaces(line) {
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === ' ') count += 1;
    else if (line[i] === '\t') count += 2;
    else break;
  }
  return count;
}

function dedentLine(line, maxSpaces) {
  let removed = 0;
  let idx = 0;
  while (idx < line.length && removed < maxSpaces) {
    if (line[idx] === ' ') {
      removed += 1;
      idx += 1;
    } else if (line[idx] === '\t') {
      removed += 2;
      idx += 1;
    } else {
      break;
    }
  }
  return line.slice(idx);
}

// ==================== GFM TABLE PARSER ====================

function tryParseTableHeader(headerLine, delimLine) {
  if (!headerLine || !delimLine) return null;
  if (!headerLine.includes('|') || !delimLine.includes('|')) return null;

  const headers = splitTableRow(headerLine);
  const delims = splitTableRow(delimLine);
  if (headers.length === 0 || delims.length === 0) return null;
  if (headers.length !== delims.length) return null;

  const alignments = [];
  for (const cell of delims) {
    const m = /^(:?)-{1,}(:?)$/.exec(cell);
    if (!m) return null;
    const left = m[1] === ':';
    const right = m[2] === ':';
    if (left && right) alignments.push('center');
    else if (right) alignments.push('right');
    else if (left) alignments.push('left');
    else alignments.push(null);
  }

  return { headers, alignments };
}

function splitTableRow(line) {
  const trimmed = line.trim();
  if (!trimmed) return [];

  const pipePositions = [];
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i];

    // Escaped character: skip next char so \| does not split column
    if (ch === '\\' && i + 1 < trimmed.length) {
      i += 2;
      continue;
    }

    // Backtick code span: protect pipes inside inline code (e.g. `'open' | 'acked'`)
    if (ch === '`') {
      const tickCount = countRun(trimmed, i, '`');
      const closeIdx = findClosingBackticks(trimmed, i + tickCount, tickCount);
      if (closeIdx !== -1) {
        i = closeIdx + tickCount;
        continue;
      }
      i += tickCount;
      continue;
    }

    if (ch === '|') {
      pipePositions.push(i);
    }
    i += 1;
  }

  let start = 0;
  let end = trimmed.length;
  let splitStartIdx = 0;
  let splitEndIdx = pipePositions.length;

  if (splitEndIdx > splitStartIdx && pipePositions[splitStartIdx] === 0) {
    start = 1;
    splitStartIdx += 1;
  }
  if (splitEndIdx > splitStartIdx && pipePositions[splitEndIdx - 1] === trimmed.length - 1) {
    end = trimmed.length - 1;
    splitEndIdx -= 1;
  }

  const cells = [];
  let cursor = start;
  for (let p = splitStartIdx; p < splitEndIdx; p += 1) {
    const pos = pipePositions[p];
    cells.push(normalizeTableCell(trimmed.slice(cursor, pos).trim()));
    cursor = pos + 1;
  }
  cells.push(normalizeTableCell(trimmed.slice(cursor, end).trim()));
  return cells;
}

// Per GFM spec: `\|` inside backtick code spans in table cells unescapes to `|`
function normalizeTableCell(cell) {
  if (!cell.includes('\\|') || !cell.includes('`')) return cell;
  let out = '';
  let i = 0;
  while (i < cell.length) {
    if (cell[i] === '`') {
      const tickCount = countRun(cell, i, '`');
      const closeIdx = findClosingBackticks(cell, i + tickCount, tickCount);
      if (closeIdx !== -1) {
        const openTicks = cell.slice(i, i + tickCount);
        const inner = cell.slice(i + tickCount, closeIdx).replace(/\\\|/g, '|');
        out += openTicks + inner + openTicks;
        i = closeIdx + tickCount;
        continue;
      }
      out += cell.slice(i, i + tickCount);
      i += tickCount;
      continue;
    }
    out += cell[i];
    i += 1;
  }
  return out;
}

function renderTable(headers, alignments, bodyRows) {
  const colCount = headers.length;
  const alignAttr = (idx) => (alignments[idx] ? ` style="text-align:${alignments[idx]}"` : '');

  const thead = `<thead><tr>${headers
    .map((h, idx) => `<th${alignAttr(idx)}>${renderInline(h, 0, false)}</th>`)
    .join('')}</tr></thead>`;

  const tbody =
    bodyRows.length === 0
      ? ''
      : `<tbody>${bodyRows
          .map((row) => {
            const cells = [];
            for (let c = 0; c < colCount; c += 1) {
              const val = c < row.length ? row[c] : '';
              cells.push(`<td${alignAttr(c)}>${renderInline(val, 0, false)}</td>`);
            }
            return `<tr>${cells.join('')}</tr>`;
          })
          .join('')}</tbody>`;

  return `<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`;
}

// ==================== INLINE PARSER ====================

function renderInline(text, depth, inLink) {
  if (!text) return '';
  if (depth > MAX_INLINE_DEPTH) return esc(text);

  let out = '';
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i];

    // 1. Backslash escape
    if (ch === '\\' && i + 1 < len && ESCAPABLE_PUNCT.test(text[i + 1])) {
      out += esc(text[i + 1]);
      i += 2;
      continue;
    }

    // 2. Inline code span (`...` or ``...``) — ALWAYS before emphasis/links
    if (ch === '`') {
      const tickCount = countRun(text, i, '`');
      const closeIdx = findClosingBackticks(text, i + tickCount, tickCount);
      if (closeIdx !== -1) {
        let code = text.slice(i + tickCount, closeIdx);
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code)) {
          code = code.slice(1, -1);
        }
        out += `<code>${esc(code)}</code>`;
        i = closeIdx + tickCount;
        continue;
      }
      out += esc('`'.repeat(tickCount));
      i += tickCount;
      continue;
    }

    // 3. Image ![alt](url)
    if (ch === '!' && i + 1 < len && text[i + 1] === '[') {
      const parsed = tryParseLinkLike(text, i + 1);
      if (parsed) {
        const rendered = renderSafeImage(parsed.label, parsed.url, parsed.title);
        out += rendered ?? esc(text.slice(i, parsed.endIndex));
        i = parsed.endIndex;
        continue;
      }
    }

    // 4. Link [label](url)
    if (ch === '[' && !inLink) {
      const parsed = tryParseLinkLike(text, i);
      if (parsed) {
        const rendered = renderSafeLink(parsed.label, parsed.url, parsed.title, depth + 1);
        out += rendered ?? esc(text.slice(i, parsed.endIndex));
        i = parsed.endIndex;
        continue;
      }
    }

    // 5. Bare autolinks (hub://doc/..., hub://handoff/H-xxxx, https://..., http://...)
    if (!inLink && (ch === 'h' || ch === 'H') && (i === 0 || !WORD_CHAR.test(text[i - 1]))) {
      const auto = tryParseAutolink(text, i);
      if (auto) {
        out += auto.html;
        i = auto.endIndex;
        continue;
      }
    }

    // 6. Bold + Italic (***...***)
    if (ch === '*' && text.startsWith('***', i) && i + 3 < len && !/\s/.test(text[i + 3])) {
      const closeIdx = findClosingDelim(text, i + 3, '***', false);
      if (closeIdx !== -1) {
        out += `<strong><em>${renderInline(text.slice(i + 3, closeIdx), depth + 1, inLink)}</em></strong>`;
        i = closeIdx + 3;
        continue;
      }
    }

    // 7. Bold (**...**)
    if (ch === '*' && text.startsWith('**', i) && i + 2 < len && !/\s/.test(text[i + 2])) {
      const closeIdx = findClosingDelim(text, i + 2, '**', false);
      if (closeIdx !== -1) {
        out += `<strong>${renderInline(text.slice(i + 2, closeIdx), depth + 1, inLink)}</strong>`;
        i = closeIdx + 2;
        continue;
      }
    }

    // 8. Bold (__...__) with word-boundary protection (never breaks foo__bar)
    if (
      ch === '_' &&
      text.startsWith('__', i) &&
      (i === 0 || !WORD_CHAR.test(text[i - 1])) &&
      i + 2 < len &&
      !/\s/.test(text[i + 2])
    ) {
      const closeIdx = findClosingDelim(text, i + 2, '__', true);
      if (closeIdx !== -1) {
        out += `<strong>${renderInline(text.slice(i + 2, closeIdx), depth + 1, inLink)}</strong>`;
        i = closeIdx + 2;
        continue;
      }
    }

    // 9. Strikethrough (~~...~~)
    if (ch === '~' && text.startsWith('~~', i) && i + 2 < len && !/\s/.test(text[i + 2])) {
      const closeIdx = findClosingDelim(text, i + 2, '~~', false);
      if (closeIdx !== -1) {
        out += `<del>${renderInline(text.slice(i + 2, closeIdx), depth + 1, inLink)}</del>`;
        i = closeIdx + 2;
        continue;
      }
    }

    // 10. Italic (*...*)
    if (ch === '*' && text[i + 1] !== '*' && i + 1 < len && !/\s/.test(text[i + 1])) {
      const closeIdx = findClosingSingle(text, i + 1, '*', false);
      if (closeIdx !== -1) {
        out += `<em>${renderInline(text.slice(i + 1, closeIdx), depth + 1, inLink)}</em>`;
        i = closeIdx + 1;
        continue;
      }
    }

    // 11. Italic (_..._) with word-boundary protection (never breaks snake_case)
    if (
      ch === '_' &&
      text[i + 1] !== '_' &&
      (i === 0 || !WORD_CHAR.test(text[i - 1])) &&
      i + 1 < len &&
      !/\s/.test(text[i + 1])
    ) {
      const closeIdx = findClosingSingle(text, i + 1, '_', true);
      if (closeIdx !== -1) {
        out += `<em>${renderInline(text.slice(i + 1, closeIdx), depth + 1, inLink)}</em>`;
        i = closeIdx + 1;
        continue;
      }
    }

    out += esc(ch);
    i += 1;
  }

  return out;
}

function countRun(str, start, ch) {
  let n = 0;
  while (start + n < str.length && str[start + n] === ch) n += 1;
  return n;
}

function findClosingBackticks(str, fromIndex, tickCount) {
  let i = fromIndex;
  while (i < str.length) {
    if (str[i] === '`') {
      const run = countRun(str, i, '`');
      if (run === tickCount) return i;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

function findClosingDelim(text, fromIndex, delim, requireWordBoundaryAfter) {
  const dLen = delim.length;
  let i = fromIndex;
  while (i <= text.length - dLen) {
    if (text[i] === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === '`') {
      const run = countRun(text, i, '`');
      const closeTicks = findClosingBackticks(text, i + run, run);
      if (closeTicks !== -1) {
        i = closeTicks + run;
        continue;
      }
      i += run;
      continue;
    }
    if (text.startsWith(delim, i)) {
      const prev = text[i - 1];
      const next = text[i + dLen];
      const okPrev = prev !== undefined && !/\s/.test(prev);
      const okNext = !requireWordBoundaryAfter || next === undefined || !WORD_CHAR.test(next);
      if (okPrev && okNext && i > fromIndex) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function findClosingSingle(text, fromIndex, ch, requireWordBoundaryAfter) {
  let i = fromIndex;
  while (i < text.length) {
    if (text[i] === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === '`') {
      const run = countRun(text, i, '`');
      const closeTicks = findClosingBackticks(text, i + run, run);
      if (closeTicks !== -1) {
        i = closeTicks + run;
        continue;
      }
      i += run;
      continue;
    }
    if (text[i] === ch) {
      // Skip double/triple runs so `*foo **bar** baz*` finds the outer single `*`
      if (text[i + 1] === ch) {
        const run = countRun(text, i, ch);
        i += run;
        continue;
      }
      const prev = text[i - 1];
      const next = text[i + 1];
      const okPrev = prev !== undefined && !/\s/.test(prev);
      const okNext = !requireWordBoundaryAfter || next === undefined || !WORD_CHAR.test(next);
      if (okPrev && okNext && i > fromIndex) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function tryParseLinkLike(text, openBracketIndex) {
  // Scan matching ']' while respecting escapes, backticks, and nested [...]
  let i = openBracketIndex + 1;
  let bracketDepth = 1;
  while (i < text.length && bracketDepth > 0) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      const run = countRun(text, i, '`');
      const closeTicks = findClosingBackticks(text, i + run, run);
      if (closeTicks !== -1) {
        i = closeTicks + run;
        continue;
      }
      i += run;
      continue;
    }
    if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth -= 1;
    if (bracketDepth === 0) break;
    i += 1;
  }
  if (bracketDepth !== 0) return null;
  const closeBracketIndex = i;
  if (text[closeBracketIndex + 1] !== '(') return null;

  // Scan matching ')' with balanced parens and optional quoted title
  let j = closeBracketIndex + 2;
  let parenDepth = 1;
  let quote = null;
  while (j < text.length && parenDepth > 0) {
    const ch = text[j];
    if (ch === '\\' && j + 1 < text.length) {
      j += 2;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      j += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      j += 1;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth -= 1;
    if (parenDepth === 0) break;
    j += 1;
  }
  if (parenDepth !== 0) return null;

  const label = text.slice(openBracketIndex + 1, closeBracketIndex);
  const rawDest = text.slice(closeBracketIndex + 2, j).trim();
  if (!rawDest) return null;

  let url = rawDest;
  let title = '';

  if (rawDest.startsWith('<')) {
    const gt = rawDest.indexOf('>');
    if (gt === -1) return null;
    url = rawDest.slice(1, gt).trim();
    const rest = rawDest.slice(gt + 1).trim();
    const tm = /^(?:"([^"]*)"|'([^']*)')$/.exec(rest);
    if (tm) title = tm[1] ?? tm[2] ?? '';
  } else {
    const tm = /^(\S+)(?:[ \t]+(?:"([^"]*)"|'([^']*)'))?$/.exec(rawDest);
    if (!tm) return null;
    url = tm[1];
    title = tm[2] ?? tm[3] ?? '';
  }

  return { label, url, title, endIndex: j + 1 };
}

function hasControlChars(s) {
  return /[\x00-\x1f\x7f]/.test(s);
}

function renderSafeLink(label, rawUrl, title, depth) {
  const url = String(rawUrl || '').trim();
  if (!url || hasControlChars(url)) return null;

  const inner = renderInline(label, depth, true);
  const titleAttr = title ? ` title="${esc(title)}"` : '';

  if (/^https?:\/\/[^\s]+$/i.test(url) || /^mailto:[^\s]+$/i.test(url)) {
    return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer"${titleAttr}>${inner}</a>`;
  }

  if (/^hub:\/\/doc\/[A-Za-z0-9._:/-]+$/.test(url)) {
    return `<a href="#" class="md-hub-link" data-open-doc-uri="${esc(url)}"${titleAttr}>${inner}</a>`;
  }

  const handoffMatch = /^hub:\/\/handoff\/(H-\d+)$/i.exec(url);
  if (handoffMatch) {
    return `<a href="#" class="md-hub-link" data-open-handoff="${esc(handoffMatch[1].toUpperCase())}"${titleAttr}>${inner}</a>`;
  }

  if (/^t3-thread:\/\/[^\s]+$/.test(url)) {
    return `<span class="md-thread-chip" data-copy="${esc(url)}" title="点击复制会话链接：${esc(url)}">${inner}</span>`;
  }

  // Disallow javascript:, data:, vbscript:, file:, etc.
  return null;
}

function renderSafeImage(alt, rawUrl, title) {
  const url = String(rawUrl || '').trim();
  if (!url || hasControlChars(url)) return null;
  if (!/^https?:\/\/[^\s]+$/i.test(url) && !/^\/api\/v1\/assets\/[^\s]+$/.test(url)) {
    return null;
  }
  const titleAttr = title ? ` title="${esc(title)}"` : '';
  return `<img class="md-img" src="${esc(url)}" alt="${esc(alt)}" loading="lazy" referrerpolicy="no-referrer"${titleAttr} />`;
}

function tryParseAutolink(text, startIndex) {
  const slice = text.slice(startIndex);

  // hub://handoff/H-0228
  const hm = /^hub:\/\/handoff\/(H-\d+)/i.exec(slice);
  if (hm) {
    const uri = hm[0];
    const id = hm[1].toUpperCase();
    return {
      html: `<a href="#" class="md-hub-link" data-open-handoff="${esc(id)}">${esc(uri)}</a>`,
      endIndex: startIndex + uri.length,
    };
  }

  // hub://doc/...
  const dm = /^hub:\/\/doc\/[A-Za-z0-9._:/-]+/.exec(slice);
  if (dm) {
    let uri = dm[0];
    while (/[.,;:!?]$/.test(uri)) uri = uri.slice(0, -1);
    if (uri.length > 'hub://doc/'.length) {
      return {
        html: `<a href="#" class="md-hub-link" data-open-doc-uri="${esc(uri)}">${esc(uri)}</a>`,
        endIndex: startIndex + uri.length,
      };
    }
  }

  // http:// or https://
  const um = /^https?:\/\/[\x21-\x7e]+/i.exec(slice);
  if (um) {
    let url = um[0].replace(/[<>"'`].*$/, '');
    url = trimAutolinkTrailing(url);
    if (/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(url)) {
      return {
        html: `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`,
        endIndex: startIndex + url.length,
      };
    }
  }

  return null;
}

function trimAutolinkTrailing(url) {
  let out = url;
  while (out.length > 0) {
    const last = out[out.length - 1];
    if (/[.,;:!?]/.test(last)) {
      out = out.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const opens = (out.match(/\(/g) || []).length;
      const closes = (out.match(/\)/g) || []).length;
      if (closes > opens) {
        out = out.slice(0, -1);
        continue;
      }
    }
    if (last === ']') {
      const opens = (out.match(/\[/g) || []).length;
      const closes = (out.match(/\]/g) || []).length;
      if (closes > opens) {
        out = out.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return out;
}
