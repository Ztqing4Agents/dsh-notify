/**
 * Snippet cleaning, truncation and the sessionQuery-backed readers.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { cleanMarkdown, lastAssistantText, readReplySnippet, readSessionTitle } from '../../lib/snippet.js';

describe('cleanMarkdown', () => {
  it('strips ATX heading markers', () => {
    assert.equal(cleanMarkdown('# Title\n## Second level\nplain'), 'Title Second level plain');
    assert.equal(cleanMarkdown('###   spaced heading'), 'spaced heading');
    assert.equal(cleanMarkdown('#not-a-heading'), '#not-a-heading');
  });

  it('strips bold and italic markers', () => {
    assert.equal(cleanMarkdown('**bold** and __also bold__'), 'bold and also bold');
    assert.equal(cleanMarkdown('an *italic* word'), 'an italic word');
  });

  it('strips inline code backticks and code fences', () => {
    assert.equal(cleanMarkdown('run `npm test` now'), 'run npm test now');
    assert.equal(cleanMarkdown('```js\nconst a = 1;\n```'), 'const a = 1;');
  });

  it('keeps link text and drops link targets; keeps image alt text', () => {
    assert.equal(cleanMarkdown('see [the docs](https://example.com/docs) for more'), 'see the docs for more');
    assert.equal(cleanMarkdown('![diagram](assets/a.png) shows flow'), 'diagram shows flow');
    assert.equal(cleanMarkdown('[**bold link**](https://x.y/z)'), 'bold link');
  });

  it('strips blockquote and list markers', () => {
    assert.equal(cleanMarkdown('> quoted line'), 'quoted line');
    assert.equal(cleanMarkdown('- first\n- second\n1. third'), 'first second third');
  });

  it('collapses whitespace and newlines into single spaces', () => {
    assert.equal(cleanMarkdown('  a \n\n\t b   c  '), 'a b c');
    assert.equal(cleanMarkdown('line1\r\nline2'), 'line1 line2');
  });

  it('truncates to 80 characters by default with an ellipsis', () => {
    const long = 'word '.repeat(40);
    const cleaned = cleanMarkdown(long);
    assert.equal(cleaned.length, 80);
    assert.ok(cleaned.endsWith('…'));
    assert.equal(cleaned.slice(0, 79), 'word '.repeat(15).concat('word').slice(0, 79));
  });

  it('keeps text of exactly 80 characters unchanged', () => {
    const exact = 'a'.repeat(80);
    assert.equal(cleanMarkdown(exact), exact);
    assert.equal(cleanMarkdown('b'.repeat(81)).length, 80);
  });

  it('honours a custom limit', () => {
    assert.equal(cleanMarkdown('abcdefghij', 5), 'abcd…');
    assert.equal(cleanMarkdown('abc', 5), 'abc');
  });

  it('is total on non-strings and empty input', () => {
    assert.equal(cleanMarkdown(''), '');
    assert.equal(cleanMarkdown(null), '');
    assert.equal(cleanMarkdown(undefined), '');
    assert.equal(cleanMarkdown(42), '');
  });

  it('cleans a realistic Markdown reply end to end', () => {
    const reply = '## 已完成\n\n已修复 **登录** 流程，详见 [`auth.ts`](src/auth.ts)。\n\n- 测试通过\n- `npm test` 全绿';
    assert.equal(cleanMarkdown(reply), '已完成 已修复 登录 流程，详见 auth.ts。 测试通过 npm test 全绿');
  });
});

describe('lastAssistantText', () => {
  it('returns the last assistant text block and ignores reasoning blocks', () => {
    const events = [
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
      { type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'secret reasoning' }, { type: 'text', text: 'first answer' }] }, stream: [] } },
      { type: 'assistant/message', data: { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'only reasoning' }, { type: 'text', text: 'final ' }, { type: 'text', text: 'answer' }] }, stream: [] } },
    ];
    assert.equal(lastAssistantText(events), 'final  answer');
  });

  it('returns empty string when there is no assistant text', () => {
    assert.equal(lastAssistantText([]), '');
    assert.equal(lastAssistantText(null), '');
    assert.equal(lastAssistantText([{ type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'x' }] } } }]), '');
  });
});

describe('sessionQuery readers', () => {
  it('readSessionTitle unwraps the SessionTitleSnapshot title', async () => {
    const query = { readTitle: async (id) => ({ title: `Title of ${id}`, messageSeqs: [], source: { kind: 'fallback' }, eventSeq: 3, updatedAt: 1 }) };
    assert.equal(await readSessionTitle(query, 's1'), 'Title of s1');
  });

  it('readSessionTitle degrades to empty string when the service is missing, returns undefined, or throws', async () => {
    assert.equal(await readSessionTitle(undefined, 's1'), '');
    assert.equal(await readSessionTitle({}, 's1'), '');
    assert.equal(await readSessionTitle({ readTitle: async () => undefined }, 's1'), '');
    assert.equal(await readSessionTitle({ readTitle: async () => { throw new Error('gone'); } }, 's1'), '');
  });

  it('readReplySnippet reads the surface snapshot, picks the last assistant text and cleans it', async () => {
    const query = {
      readSurface: async () => ({
        events: [
          { type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '## 标题\n\n**完成**了 `[链接](https://x.y)` 的修复' }] }, stream: [] } },
        ],
      }),
    };
    assert.equal(await readReplySnippet(query, 's1'), '标题 完成了 链接 的修复');
  });

  it('readReplySnippet degrades to empty string on failure or a missing service', async () => {
    assert.equal(await readReplySnippet(null, 's1'), '');
    assert.equal(await readReplySnippet({ readSurface: async () => ({ events: [] }) }, 's1'), '');
    assert.equal(await readReplySnippet({ readSurface: async () => { throw new Error('x'); } }, 's1'), '');
  });
});
