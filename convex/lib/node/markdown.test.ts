// @vitest-environment node
import { describe, expect, test } from "vitest";
import { htmlToMarkdown, markdownToHtml, sanitizeHtml } from "./markdown";

describe("sanitizeHtml", () => {
  test("removes scripts, handlers and unsafe URLs", () => {
    const out = sanitizeHtml(
      `<p onclick="x()">Hi<script>alert(1)</script></p><a href="javascript:alert(1)">x</a><img src="data:image/png;base64,AA" onerror="y()"><iframe src="https://e.com"></iframe>`,
    );
    expect(out).not.toMatch(/script|onclick|onerror|javascript:|iframe|data:/);
    expect(out).toContain("<p>Hi</p>");
  });

  test("keeps allowed structure and adds noopener to new-tab links", () => {
    const out = sanitizeHtml(`<h2 id="a" data-pid="p1">T</h2><a href="https://x.com" target="_blank">x</a><table><tr><td colspan="2">c</td></tr></table>`);
    expect(out).toContain(`<h2 id="a" data-pid="p1">T</h2>`);
    expect(out).toMatch(/rel="noopener noreferrer"/);
    expect(out).toContain(`colspan="2"`);
  });
});

describe("markdown conversion", () => {
  test("html → markdown drops chrome and keeps headings, lists and links", () => {
    const md = htmlToMarkdown(
      `<nav><script>x</script></nav><h1>Title</h1><p>Text with <a href="https://e.com">link</a>.</p><ul><li>One</li><li>Two</li></ul><svg><path/></svg>`,
    );
    expect(md).toContain("# Title");
    expect(md).toContain("[link](https://e.com)");
    expect(md).toMatch(/^- +One$/m);
    expect(md).not.toMatch(/script|svg|path/);
  });

  test("markdown → html", () => {
    expect(markdownToHtml("## Hi\n\n- a\n- b")).toMatch(/<h2>Hi<\/h2>[\s\S]*<li>a<\/li>/);
  });
});
