"use node";

import { gfm } from "@joplin/turndown-plugin-gfm";
import { marked } from "marked";
import sanitize from "sanitize-html";
import TurndownService from "turndown";

/**
 * HTML ⇄ Markdown and the HTML sanitiser used before anything is shown in the portal or sent to a
 * client CMS (architecture §19.4). Node runtime only: import from "use node" action files.
 */

const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
  bulletListMarker: "-",
  emDelimiter: "*",
});
// GFM: tables stay Markdown tables (price lists, opening hours), plus strikethrough and task lists.
turndown.use(gfm);
turndown.remove(["script", "style", "noscript", "iframe", "form", "button"]);
turndown.addRule("dropSvg", { filter: (node) => node.nodeName.toLowerCase() === "svg", replacement: () => "" });

export function htmlToMarkdown(html: string): string {
  return turndown
    .turndown(html)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function markdownToHtml(markdown: string): string {
  return marked.parse(markdown, { async: false, gfm: true }) as string;
}

const SANITIZE_OPTIONS: sanitize.IOptions = {
  allowedTags: [
    "h1", "h2", "h3", "h4", "h5", "h6", "p", "br", "hr", "blockquote", "pre", "code",
    "ul", "ol", "li", "strong", "em", "b", "i", "u", "s", "sup", "sub", "a", "img",
    "figure", "figcaption", "table", "thead", "tbody", "tfoot", "tr", "th", "td",
    "span", "div", "section", "nav", "details", "summary",
  ],
  allowedAttributes: {
    a: ["href", "title", "rel", "target"],
    img: ["src", "srcset", "sizes", "alt", "title", "width", "height", "loading"],
    th: ["colspan", "rowspan", "scope"],
    td: ["colspan", "rowspan"],
    "*": ["id", "data-pid"],
  },
  allowedSchemes: ["http", "https", "mailto", "tel"],
  allowedSchemesByTag: { img: ["http", "https"] },
  allowProtocolRelative: false,
  transformTags: {
    a: (tagName, attribs) => {
      const attrs = { ...attribs };
      if (attrs.target === "_blank") {
        const rel = new Set((attrs.rel ?? "").split(/\s+/).filter(Boolean));
        rel.add("noopener");
        rel.add("noreferrer");
        attrs.rel = [...rel].join(" ");
      }
      return { tagName, attribs: attrs };
    },
  },
};

/** Strip scripts, event handlers, unsafe URLs and unknown tags. */
export function sanitizeHtml(html: string): string {
  return sanitize(html, SANITIZE_OPTIONS);
}
