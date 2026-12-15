import assert from "node:assert/strict";
import test from "node:test";
import { exportSelection, headingForFragment } from "./navigation.ts";
import { searchRequest } from "./useDocumentSearch.ts";
import { extractHeadings, parseMarkdown } from "../editor/markdown.ts";

test("Enter opens the latest search only, even when the previous response arrives last", async () => {
  const opened = [], shown = [];
  function submit() {
    const { promise, resolve } = Promise.withResolvers();
    const request = searchRequest(() => promise, r => shown.push(r.hits[0].id), 80);
    request.submit(([hit]) => opened.push(hit.id));
    return { resolve, request };
  }
  const before = submit();
  before.request.dispose();
  const after = submit();
  after.resolve({ results: [{ id: "新文档" }] });
  before.resolve({ results: [{ id: "旧文档" }] });
  await Promise.resolve();
  assert.deepEqual(opened, ["新文档"]);
  assert.deepEqual(shown, opened);
});

test("blur cancels navigation and repeated Enter does not duplicate the search", async () => {
  let calls = 0, shown;
  const request = searchRequest(async () => {
    calls++;
    return { results: [{ id: "A" }] };
  }, r => { shown = r; }, 80);
  request.submit(assert.fail);
  request.submit(assert.fail);
  request.cancelSubmit();
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(shown.hits[0].id, "A");
});

test("a failed lookup reports the error instead of opening another document", async () => {
  let result;
  const request = searchRequest(async () => { throw new Error("离线"); }, r => { result = r; }, 80);
  request.submit(assert.fail);
  await Promise.resolve();
  assert.deepEqual(result, { pending: false, hits: [], error: "离线" });
});

test("changing export scope discards the old document and switches to ZIP", () => {
  assert.deepEqual(exportSelection("document", "md", "B", "2"), {
    name: "export_markdown", args: { notebookId: "B", documentId: "2" },
  });
  assert.deepEqual(exportSelection("book", "md", "B", "2"), {
    name: "export_bundle", args: { notebookId: "B", documentId: null },
  });
  assert.deepEqual(exportSelection("all", "md", "B", "2"), {
    name: "export_bundle", args: { notebookId: null, documentId: null },
  });
  assert.throws(() => exportSelection("document", "zip", "B"), /文档/);
  assert.throws(() => exportSelection("book", "zip"), /笔记/);
});

test("Markdown anchors reach Chinese, repeated and formatted headings and skip code blocks", () => {
  const md = "# 目录\n\n[跳转](#第二节)\n\n```\n# 第二节\n```\n\n## **第二节**\n\n## API 调用！\n\n## API 调用！";
  const doc = parseMarkdown(md);
  const headings = extractHeadings(doc);
  const find = url => headingForFragment(url, headings);
  const href = doc.child(1).firstChild.marks[0].attrs.href;
  assert.equal(find(href), "heading-1");
  assert.equal(find("#API-调用"), "heading-2");
  assert.equal(find("#api-调用-1"), "heading-3");
  assert.equal(find("#heading-0"), "heading-0");
  for (const url of ["#", "#%E0%A4", "else.md#第二节", "#其他"]) assert.equal(find(url), undefined);
});
