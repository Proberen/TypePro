import test from 'node:test';
import assert from 'node:assert/strict';
import {
  countVisibleWords,
  extractDocumentTitle,
  plainTextFromMarkdown,
  renameDocumentTitle,
} from './markdown-meta.ts';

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

test('plainTextFromMarkdown preserves underscores inside words and strips emphasis around them', () => {
  const md = '# _字段_\n\n检查 __foo_bar__ 和 alpha__beta。';
  assert.equal(extractDocumentTitle(md, ''), '字段');
  assert.equal(plainTextFromMarkdown(md), '字段\n检查 foo_bar 和 alpha__beta。');
});
