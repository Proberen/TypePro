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

test('renaming a Setext H1 survives the next edit and leaves later headings alone', () => {
  const md = '旧标题\n===\n\n正文\n\n# 旧标题\n';
  const renamed = renameDocumentTitle(md, '旧标题', '新标题');
  assert.equal(renamed, '新标题\n===\n\n正文\n\n# 旧标题\n');
  assert.equal(extractDocumentTitle(renamed + '\n继续写', '新标题'), '新标题');
});

test('Setext rename preserves CRLF, fences, underline and matching front matter', () => {
  const document = title => [
    '---', 'title: ' + title, '...', '',
    '~~~~md', 'Old', '===', '~~~', '# Old', '~~~~', '',
    '  ' + title, '  ====  ', '', 'Body.', '',
  ].join('\r\n');
  const renamed = renameDocumentTitle(document('Old'), 'Old', 'New $&');
  assert.equal(renamed, document('New $&'));
  assert.equal(extractDocumentTitle(renamed, ''), 'New $&');
});

test('Setext detection skips indented code and list items but accepts inline emphasis', () => {
  for (const line of ['    code', '\tcode', '> Quote', '- List', '+ List', '* List', '1. List', '2) List', '---']) {
    const prefix = line + '\n===\n\n';
    const md = prefix + '**Old**\n===\n';
    assert.equal(extractDocumentTitle(md, ''), 'Old', line);
    assert.equal(renameDocumentTitle(md, 'Old', 'New'), prefix + 'New\n===\n', line);
  }
});

test('a different first H1 protects a later matching heading during rename', () => {
  const md = '---\ntitle: Metadata\n---\nActual\n===\n\n# Old';
  assert.equal(renameDocumentTitle(md, 'Old', 'New'), md);
  assert.equal(renameDocumentTitle(md, 'Actual', 'New'), md.replace('Actual', 'New'));
  assert.equal(renameDocumentTitle(md, 'Actual', '  '), md);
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

test('document titles, renamed headings and visible text preserve identifiers and code', () => {
  const md = '# __field_name__ 和 `a_b * c`';
  const title = 'field_name 和 a_b * c';
  assert.equal(extractDocumentTitle(md, ''), title);
  assert.equal(plainTextFromMarkdown(md), title);
  const next = renameDocumentTitle(md, title, 'API_V2');
  assert.equal(next, '# API_V2');
  assert.equal(extractDocumentTitle(next, ''), 'API_V2');
  assert.equal(extractDocumentTitle('alpha__beta\n===', ''), 'alpha__beta');
  assert.equal(extractDocumentTitle('# `[示例](note.md)`', ''), '[示例](note.md)');
  assert.equal(extractDocumentTitle('# [示例](note.md)', ''), '示例');
  assert.equal(plainTextFromMarkdown('正文 `[示例](note.md)`'), '正文 [示例](note.md)');
});
