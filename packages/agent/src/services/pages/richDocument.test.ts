import { describe, expect, it } from "vitest";

import {
  documentTitle,
  documentToMarkdown,
  markdownToRichDocument,
  parseDocumentContent,
  richDocumentToMarkdown,
  serializeRichDocument,
  serializeRichDocumentManifest,
  type PMNode,
} from "./richDocument";

const doc = (...content: PMNode[]): PMNode => ({ type: "doc", content });
const p = (...content: PMNode[]): PMNode => ({ type: "paragraph", content });
const t = (text: string, ...marks: string[]): PMNode =>
  marks.length > 0 ? { type: "text", text, marks: marks.map((type) => ({ type })) } : { type: "text", text };

describe("envelope", () => {
  it("serializes the versioned prosemirror-json envelope and parses it back", () => {
    const body = doc(p(t("hi")));
    const raw = serializeRichDocument(body);
    expect(JSON.parse(raw)).toEqual({ format: "prosemirror-json", version: 1, doc: body });
    const parsed = parseDocumentContent(raw);
    expect(parsed.kind).toBe("rich");
    expect(parsed.kind === "rich" && parsed.doc).toEqual(body);
  });

  it("parses a chunked manifest envelope with its title and preview", () => {
    const raw = serializeRichDocumentManifest({
      title: "Big",
      preview: "Big doc",
      bodyManifest: { version: 1, chunks: [], plaintextBytes: 0 },
      blossomKey: "ab".repeat(32),
    });
    const parsed = parseDocumentContent(raw);
    expect(parsed).toMatchObject({ kind: "rich", title: "Big", blossomKey: "ab".repeat(32) });
    expect(documentTitle(raw)).toBe("Big");
    expect(documentToMarkdown(raw)).toBe("Big doc");
  });

  it("treats anything else — including JSON that is not a document — as legacy Markdown", () => {
    expect(parseDocumentContent("# Title\n\nbody").kind).toBe("markdown");
    expect(parseDocumentContent('{"format":"other"}').kind).toBe("markdown");
    expect(documentTitle("# Title\n\nbody")).toBe("Title");
  });

  it("derives the title from the first line, skipping header/footer bands", () => {
    const raw = serializeRichDocument(
      doc({ type: "pageHeader", content: [p(t("ACME Inc"))] }, { type: "heading", attrs: { level: 1 }, content: [t("Report")] }),
    );
    expect(documentTitle(raw)).toBe("Report");
  });
});

describe("markdownToRichDocument", () => {
  it("emits StarterKit node shapes with inline marks", () => {
    const out = markdownToRichDocument(
      "# Title\n\nSome **bold**, *it*, ~~gone~~, `x()` and [a link](https://a.b).\nsoft  \nhard",
    );
    expect(out.content?.[0]).toEqual({ type: "heading", attrs: { level: 1 }, content: [t("Title")] });
    expect(out.content?.[1]).toEqual(
      p(
        t("Some "),
        t("bold", "bold"),
        t(", "),
        t("it", "italic"),
        t(", "),
        t("gone", "strike"),
        t(", "),
        t("x()", "code"),
        t(" and "),
        { type: "text", text: "a link", marks: [{ type: "link", attrs: { href: "https://a.b" } }] },
        t(". soft"),
        { type: "hardBreak" },
        t("hard"),
      ),
    );
  });

  it("parses nested lists, ordered start, quotes, code, rules and tables", () => {
    const out = markdownToRichDocument(
      "- a\n  - b\n\n3. three\n4. four\n\n> quoted\n\n```ts\nconst x = 1;\n```\n\n---\n\n| A | B |\n| --- | --- |\n| 1 | 2 |",
    );
    const [bullets, ordered, quote, code, rule, table] = out.content ?? [];
    expect(bullets).toEqual({
      type: "bulletList",
      content: [
        {
          type: "listItem",
          content: [p(t("a")), { type: "bulletList", content: [{ type: "listItem", content: [p(t("b"))] }] }],
        },
      ],
    });
    expect(ordered).toMatchObject({ type: "orderedList", attrs: { start: 3 } });
    expect(ordered.content).toHaveLength(2);
    expect(quote).toEqual({ type: "blockquote", content: [p(t("quoted"))] });
    expect(code).toEqual({ type: "codeBlock", attrs: { language: "ts" }, content: [t("const x = 1;")] });
    expect(rule).toEqual({ type: "horizontalRule" });
    expect(table.content?.[0].content?.[0]).toEqual({ type: "tableHeader", content: [p(t("A"))] });
    expect(table.content?.[1].content?.[1]).toEqual({ type: "tableCell", content: [p(t("2"))] });
  });

  it("reads coloured spans as textStyle marks", () => {
    const out = markdownToRichDocument('<span style="color: #c00; font-size: 14pt">red</span> text');
    expect(out.content?.[0]).toEqual(
      p({ type: "text", text: "red", marks: [{ type: "textStyle", attrs: { color: "#c00", fontSize: "14pt" } }] }, t(" text")),
    );
  });

  it("does not treat intraword underscores or lone asterisks as emphasis", () => {
    const out = markdownToRichDocument("snake_case_name and 2 * 3");
    expect(out.content?.[0]).toEqual(p(t("snake_case_name and 2 * 3")));
  });

  it("round-trips the app's embeds (attachments, page breaks, forms)", () => {
    const file = (src: string): PMNode => ({
      type: "encryptedFile",
      attrs: { src, decryptionKey: "k", decryptionNonce: "n", mimeType: "image/png", filename: "a b.png" },
    });
    const original = doc(
      p(t("Intro")),
      // Attachments are inline nodes: alone in a paragraph, or mid-sentence.
      p(file("https://b/x")),
      p(t("See "), file("https://b/y"), t(" here")),
      { type: "pageBreak" },
      { type: "nostrForm", attrs: { naddr: "naddr1x", nkeys: "nkeys1y" } },
    );
    expect(markdownToRichDocument(richDocumentToMarkdown(original))).toEqual(original);
  });

  it("keeps what Markdown can't carry from the previous version", () => {
    const header = { type: "pageHeader", attrs: { section: 0, variant: "default" }, content: [p(t("ACME"))] };
    const ooxml = { type: "ooxmlBlock", attrs: { label: "Chart", xml: "<w:drawing/>" } };
    const pageBreak = { type: "pageBreak", attrs: { section: { orientation: "landscape" } } };
    const image = {
      type: "ooxmlImage",
      attrs: { src: "https://b/img", decryptionKey: "k", decryptionNonce: "n", mimeType: "image/png", drawingXml: "<wp:anchor/>" },
    };
    const previous = doc(header, p(t("Body")), ooxml, pageBreak, image);

    const edited = richDocumentToMarkdown(previous).replace("Body", "Edited body");
    const out = markdownToRichDocument(edited, { previous });

    expect(out.content).toEqual([header, p(t("Edited body")), ooxml, pageBreak, image]);
  });

  it("round-trips its own Markdown projection", () => {
    const md = "# Plan\n\nShip **rich** docs.\n\n- one\n- two\n\n1. first\n2. second\n\n> note\n\n| A | B |\n| --- | --- |\n| 1 | 2 |";
    expect(richDocumentToMarkdown(markdownToRichDocument(md))).toBe(md);
  });
});
