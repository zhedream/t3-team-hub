import assert from 'node:assert/strict';
import test from 'node:test';
// @ts-expect-error -- pure browser ES module under public/ has no .d.ts
import { esc, renderInlineMarkdown, renderMarkdown } from '../public/markdown.js';

test('esc escapes HTML special characters including single quotes', () => {
  assert.equal(esc(`<a href="x" title='y'>&</a>`), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
});

test('renders real model-policy Markdown with blockquote, GFM table, and ordered list', () => {
  const md = `# 全局模型选型与配额策略（Model Policy）

> 本策略为所有建队、扩员、换班、委派任务的统一选型依据；具体可用模型与参数键名在发起会话前仍须对照当前环境的 \`orchestrator_capabilities\` 核验一次。

## 1. 岗位与任务选型矩阵

| 场景 / 岗位 | 推荐 Provider | 模型 ID | 推荐选项（\`options\`） | 选型定位与配额原则 |
|---|---|---|---|---|
| **主力开发 / 前端 / UI 审美 / 经理 / PMO & 架构师** | \`antigravity\` | \`gemini-4-neon\` | \`thought_level: "xhigh"\` | Google One Ultra 充裕额度主力；前端审美、长文档组织、架构规划与中文协作首选 |
| **高风险架构 / 核心事务 / 复杂安全与并发终审（按需）** | \`antigravity\`（或 \`claudeAgent\`） | \`claude-opus-5-5\` | \`antigravity\`: \`thought_level: "high"\`；\`claudeAgent\`: \`effort: "high"\` 或 \`"xhigh"\` | 稀缺配额仅用于高风险变更 |

## 2. 异构审查与成本纪律

1. **避免同构盲区**：当主力开发采用 \`antigravity / gemini-4-neon\` 时，代码审查助理优先采用异构模型。
2. **保护 Claude 额度**：常规 PR/分支审查一律优先 \`claude-sonnet-5-5\`。
`;

  const html: string = renderMarkdown(md);
  assert.match(html, /<h1>全局模型选型与配额策略（Model Policy）<\/h1>/);
  assert.match(html, /<blockquote><p>本策略为所有建队.*<code>orchestrator_capabilities<\/code>.*<\/p><\/blockquote>/);
  assert.match(html, /<div class="md-table-wrap"><table class="md-table"><thead><tr>/);
  assert.match(html, /<th>推荐选项（<code>options<\/code>）<\/th>/);
  assert.match(html, /<td><strong>主力开发 \/ 前端 \/ UI 审美 \/ 经理 \/ PMO &amp; 架构师<\/strong><\/td>/);
  assert.match(html, /<td><code>thought_level: &quot;xhigh&quot;<\/code><\/td>/);
  assert.doesNotMatch(html, /\|---\|/);
  assert.match(html, /<ol><li><strong>避免同构盲区<\/strong>/);
  assert.match(html, /<li><strong>保护 Claude 额度<\/strong>/);
});

test('GFM table supports alignments, escaped pipes, pipes inside inline code, and ragged rows', () => {
  const md = `前导段落
| Left | Center | Right |
|:---|:---:|---:|
| \`'open' \\| 'acked'\` | \`a | b\` | x \\| y |
| only-one-cell |
| c1 | c2 | c3 | extra-truncated |
`;

  const html: string = renderMarkdown(md);
  assert.match(html, /<p>前导段落<\/p><div class="md-table-wrap">/);
  assert.match(html, /<th style="text-align:left">Left<\/th>/);
  assert.match(html, /<th style="text-align:center">Center<\/th>/);
  assert.match(html, /<th style="text-align:right">Right<\/th>/);
  assert.match(html, /<td style="text-align:left"><code>&#39;open&#39; | &#39;acked&#39;<\/code><\/td>/);
  assert.match(html, /<td style="text-align:center"><code>a | b<\/code><\/td>/);
  assert.match(html, /<td style="text-align:right">x | y<\/td>/);
  // Short row is padded to 3 cells
  assert.match(html, /<tr><td style="text-align:left">only-one-cell<\/td><td style="text-align:center"><\/td><td style="text-align:right"><\/td><\/tr>/);
  // Extra 4th cell is truncated per GFM spec
  assert.doesNotMatch(html, /extra-truncated/);
});

test('pipe line followed by horizontal rule is not misparsed as a table', () => {
  const md = `foo | bar\n---\nbaz`;
  const html: string = renderMarkdown(md);
  assert.doesNotMatch(html, /<table/);
  assert.match(html, /<p>foo | bar<\/p><hr \/><p>baz<\/p>/);
});

test('renders nested lists, custom ordered start, continuation lines, and task lists', () => {
  const md = `1. 第一项
  - 子项 A
    - 孙项 A1
  - 子项 B
2. 第二项
  续行说明 \`code\`

分隔段落

5. 从五开始

- [x] 已完成任务
- [ ] 待办任务
  - 子检查项
`;

  const html: string = renderMarkdown(md);
  assert.match(html, /<ol><li><p>第一项<\/p><ul><li><p>子项 A<\/p><ul><li>孙项 A1<\/li><\/ul><\/li><li>子项 B<\/li><\/ul><\/li>/);
  assert.match(html, /<li>第二项<br \/>续行说明 <code>code<\/code><\/li><\/ol><p>分隔段落<\/p>/);
  assert.match(html, /<ol start="5"><li>从五开始<\/li><\/ol>/);
  assert.match(html, /<ul class="md-task-list"><li class="md-task-item"><input type="checkbox" class="md-task-checkbox" disabled checked \/>已完成任务<\/li>/);
  assert.match(html, /<li class="md-task-item"><p><input type="checkbox" class="md-task-checkbox" disabled \/>待办任务<\/p><ul><li>子检查项<\/li><\/ul><\/li><\/ul>/);
});

test('renders fenced code blocks (backtick & tilde) without interpreting inner Markdown or HTML', () => {
  const md = [
    '```ts',
    'const x = "**not bold** <script>alert(1)</script>";',
    '| a | b |',
    '```',
    '',
    '~~~bash',
    'echo "hi" && ls',
    '~~~',
  ].join('\n');

  const html: string = renderMarkdown(md);
  assert.match(html, /<div class="md-code-lang">ts<\/div><pre><code class="language-ts">/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<strong>not bold<\/strong>/);
  assert.doesNotMatch(html, /<table/);
  assert.match(html, /<div class="md-code-lang">bash<\/div><pre><code class="language-bash">echo &quot;hi&quot; &amp;&amp; ls<\/code><\/pre>/);
});

test('protects inline code, snake_case identifiers, math asterisks, and supports links + hub URIs', () => {
  const html: string = renderInlineMarkdown(
    '标识符 thought_level 与 from_role_key，乘法 2 * 3 * 4，代码 `` `a **b**` ``，斜体 *重点*，删除线 ~~旧方案~~。',
  );
  assert.match(html, /thought_level 与 from_role_key/);
  assert.match(html, /2 \* 3 \* 4/);
  assert.match(html, /<code>`a \*\*b\*\*`<\/code>/);
  assert.match(html, /<em>重点<\/em>/);
  assert.match(html, /<del>旧方案<\/del>/);

  const linkHtml: string = renderInlineMarkdown(
    '详见 [维基](https://en.wikipedia.org/wiki/Foo_(bar)?a=1&b=2)、hub://doc/global/rules/common-rules，以及 hub://handoff/H-0228；占位符 hub://doc/... 不误转，会话 [经理](t3-thread://v2/env-1/t-1)。',
  );
  assert.match(linkHtml, /<a href="https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">维基<\/a>/);
  assert.match(linkHtml, /<a href="#" class="md-hub-link" data-open-doc-uri="hub:\/\/doc\/global\/rules\/common-rules">hub:\/\/doc\/global\/rules\/common-rules<\/a>，/);
  assert.match(linkHtml, /<a href="#" class="md-hub-link" data-open-handoff="H-0228">hub:\/\/handoff\/H-0228<\/a>；/);
  assert.match(linkHtml, /占位符 hub:\/\/doc\/\.\.\. 不误转/);
  assert.match(linkHtml, /<span class="md-thread-chip" data-copy="t3-thread:\/\/v2\/env-1\/t-1"/);
});

test('blocks XSS payloads in raw HTML, links, images, and handles adversarial repetition safely', () => {
  const xss = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<svg/onload=alert(1)>',
    '[click](javascript:alert(1))',
    '[click2](JaVaScRiPt:alert(1))',
    '[data](data:text/html,<script>alert(1)</script>)',
    '[vb](vbscript:msgbox(1))',
    '![bad](javascript:alert(1))',
    '![bad2](data:image/svg+xml,<svg onload=alert(1)>)',
    '![ok](/api/v1/assets/A-001/download?sig=abc)',
  ].join('\n\n');

  const html: string = renderMarkdown(xss);
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<svg/i);
  assert.doesNotMatch(html, /<a\b/i);
  assert.doesNotMatch(html, /<img[^>]*onerror/i);
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  // Only the safe asset image is rendered as <img>
  const imgMatches = html.match(/<img\b/g) || [];
  assert.equal(imgMatches.length, 1);
  assert.match(html, /<img class="md-img" src="\/api\/v1\/assets\/A-001\/download\?sig=abc" alt="ok"/);

  // Adversarial repetition does not blow stack or hang
  const start = Date.now();
  const nasty = '**'.repeat(400) + 'text' + '__'.repeat(400);
  const out: string = renderMarkdown(nasty);
  assert.ok(out.includes('text'));
  assert.ok(Date.now() - start < 1000, 'Adversarial input should finish in well under 1s');
});
