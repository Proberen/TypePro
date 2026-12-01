import test from 'node:test';
import assert from 'node:assert/strict';
import {
  countVisibleWords,
  extractDocumentTitle,
  plainTextFromMarkdown,
  renameDocumentTitle,
} from './markdown-meta.ts';
import { searchWorkspaceDocuments } from './search.ts';

test('extractDocumentTitle skips YAML front matter and fenced code blocks', () => {
  const md = [
    '---',
    'title: "Front Matter Title"',
    'date: 2026-11-30',
    '---',
    '',
    '```python',
    '# -*- coding: utf-8 -*-',
    '# Fake heading inside code',
    'print("hello")',
    '```',
    '',
    '# **Real** <span style="color:red">Title</span>',
    '',
    'Body text.',
  ].join('\n');

  assert.equal(extractDocumentTitle(md, 'Fallback'), 'Real Title');
});

test('extractDocumentTitle falls back to front matter title or fallback', () => {
  const withFm = '---\ntitle: "Meta Title"\n---\n\nJust a paragraph.';
  assert.equal(extractDocumentTitle(withFm, 'Fallback'), 'Meta Title');

  const noTitle = 'Just a paragraph without heading.';
  assert.equal(extractDocumentTitle(noTitle, 'Untitled'), 'Untitled');
});

test('renameDocumentTitle updates real H1 and matching front matter without touching code blocks', () => {
  const md = [
    '---',
    'title: Old Title',
    '---',
    '',
    '```python',
    '# Old Title',
    '```',
    '',
    '# Old Title',
    '',
    'Keep body intact.',
  ].join('\n');

  const renamed = renameDocumentTitle(md, 'Old Title', 'New Title');
  assert.match(renamed, /^title: New Title$/m);
  assert.match(renamed, /^# New Title$/m);
  assert.match(renamed, /```python\n# Old Title\n```/);
  assert.match(renamed, /Keep body intact\./);
});

test('countVisibleWords strips inline styles, local images, and markdown syntax accurately', () => {
  const md = '<span style="font-family:Georgia;color:#a95662">你好</span> ![pic](../../assets/123456.png)';
  assert.equal(plainTextFromMarkdown(md), '你好');
  assert.equal(countVisibleWords(md), 2);
});

test('searchWorkspaceDocuments matches body-only keywords with context snippet and priority', () => {
  const notebooks = [
    {
      id: 'b1',
      name: '工作笔记',
      documents: [
        {
          id: 'd1',
          title: '会议纪要',
          markdown: '# 会议纪要\n\n今天讨论了关于 **TypePro** 编辑器底层架构的优化方案，特别是输入法兼容。',
          updatedAt: '2026-11-30T10:00:00Z',
        },
        {
          id: 'd2',
          title: '输入法兼容清单',
          markdown: '# 输入法兼容清单\n\n常规记录。',
          updatedAt: '2026-11-29T10:00:00Z',
        },
      ],
    },
  ];

  const hits = searchWorkspaceDocuments(notebooks, '输入法兼容');
  assert.equal(hits.length, 2);
  assert.equal(hits[0].doc.id, 'd2');
  assert.equal(hits[0].matchIn, 'title');
  assert.equal(hits[0].bodyTerm, undefined);
  assert.equal(hits[1].doc.id, 'd1');
  assert.equal(hits[1].matchIn, 'body');
  assert.match(hits[1].snippet, /输入法兼容/);
  assert.equal(hits[1].bodyTerm, '输入法兼容');
  const [multiTerm] = searchWorkspaceDocuments(notebooks, '兼容 TypePro');
  assert.equal(multiTerm.bodyTerm, 'typepro');
  assert.match(multiTerm.snippet, /TypePro/);
  const metadata = [{ ...notebooks[0], documents: [{ ...notebooks[0].documents[1], markdown: '常规记录。' }] }];
  const [metadataOnly] = searchWorkspaceDocuments(metadata, '工作 清单');
  assert.equal(metadataOnly.bodyTerm, undefined);
});

test('home search preserves underscores inside words and strips emphasis around them', () => {
  const document = { id: 'd1', title: '字段', markdown: '# _字段_\n\n检查 __foo_bar__ 和 alpha__beta。', updatedAt: '' };
  const notebooks = [{ id: 'b1', name: '手册', documents: [document] }];
  assert.equal(extractDocumentTitle(document.markdown, ''), '字段');
  assert.equal(plainTextFromMarkdown(document.markdown), '字段\n检查 foo_bar 和 alpha__beta。');
  const [hit] = searchWorkspaceDocuments(notebooks, 'FOO_BAR');
  assert.equal(hit.bodyTerm, 'foo_bar');
  assert.match(hit.snippet, /foo_bar/);
  assert.deepEqual(searchWorkspaceDocuments(notebooks, 'foobar'), []);
});
