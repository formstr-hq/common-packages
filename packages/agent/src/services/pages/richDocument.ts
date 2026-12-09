/**
 * Rich document format — kind 33458 (`nostr-docs/NIP-multi-writer-documents.md`,
 * "Content — kind 33458").
 *
 * The durable body is ProseMirror JSON inside a versioned envelope:
 * `{ "format": "prosemirror-json", "version": 1, "doc": {...} }`. Large bodies
 * move to encrypted Blossom chunks and the envelope carries a `bodyManifest`
 * instead of `doc` (see `bodyStorage.ts`). Markdown is only an adapter: agents
 * read and write Markdown, and this module converts at the boundary.
 *
 * Pure and DOM-free. The envelope, plain-text and Markdown projections mirror
 * `nostr-docs/src/lib/documentFormat.ts` so both clients agree on titles,
 * search text and exports. `markdownToRichDocument` stands in for the app's
 * markdown-it + TipTap `generateJSON` import, emitting the same node shapes
 * (StarterKit names, plus the app's `encryptedFile`, `pageBreak`, `nostrForm`,
 * `ooxmlBlock`, `ooxmlImage` nodes).
 */

// ── Types ───────────────────────────────────────────────

export const RICH_DOCUMENT_FORMAT = "prosemirror-json";
export const RICH_DOCUMENT_VERSION = 1;

export interface PMMark {
  type: string;
  attrs?: Record<string, unknown>;
}

/** ProseMirror JSON node (the shape TipTap's `JSONContent` describes). */
export interface PMNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: PMNode[];
  marks?: PMMark[];
  text?: string;
}

/** A Blossom blob, AES-GCM encrypted; key and nonce live only in the envelope. */
export interface EncryptedBlobRef {
  src: string;
  decryptionKey: string;
  decryptionNonce: string;
  /** SHA-256 of the encrypted bytes, when known. */
  x?: string;
  mimeType?: string;
  size?: number;
  filename?: string;
}

export interface BodyChunkRef extends EncryptedBlobRef {
  /** Hash of the plaintext chunk, used to reuse unchanged chunks. */
  plainHash?: string;
  plainSize?: number;
}

export interface BodyManifest {
  version: 1;
  chunks: BodyChunkRef[];
  plaintextBytes: number;
}

/** Original imported DOCX package, inline (legacy/device-only) or on Blossom. */
export interface OoxmlSource {
  package?: string;
  packageRef?: EncryptedBlobRef;
}

export interface RichDocumentPayload {
  format: typeof RICH_DOCUMENT_FORMAT;
  version: number;
  /** Kept in the event even when the body is chunked, for lists and search. */
  title?: string;
  preview?: string;
  doc?: PMNode;
  bodyManifest?: BodyManifest;
  /** Secret of the document-scoped Blossom auth key (hex). */
  blossomKey?: string;
  ooxml?: OoxmlSource;
}

/** Storage state carried from one save of a rich body to the next. */
export interface RichStorageState {
  bodyManifest?: BodyManifest;
  blossomKey?: string;
  ooxml?: OoxmlSource;
}

export type ParsedDocumentContent =
  | {
      kind: "rich";
      doc?: PMNode;
      bodyManifest?: BodyManifest;
      blossomKey?: string;
      title?: string;
      preview?: string;
      ooxml?: OoxmlSource;
      raw: string;
    }
  | { kind: "markdown"; markdown: string; raw: string };

// ── Envelope ────────────────────────────────────────────

function ooxmlField(source?: OoxmlSource): { ooxml?: OoxmlSource } {
  if (!source || (!source.package && !source.packageRef)) return {};
  return {
    ooxml: {
      ...(source.package ? { package: source.package } : {}),
      ...(source.packageRef ? { packageRef: source.packageRef } : {}),
    },
  };
}

/** Serialize a doc into the inline (unchunked) kind-33458 payload. */
export function serializeRichDocument(doc: PMNode, ooxml?: OoxmlSource): string {
  const payload: RichDocumentPayload = {
    format: RICH_DOCUMENT_FORMAT,
    version: RICH_DOCUMENT_VERSION,
    doc,
    ...ooxmlField(ooxml),
  };
  return JSON.stringify(payload);
}

/** Serialize a payload whose body lives in chunked Blossom blobs. */
export function serializeRichDocumentManifest(options: {
  title: string;
  preview: string;
  bodyManifest: BodyManifest;
  ooxml?: OoxmlSource;
  blossomKey?: string;
}): string {
  const payload: RichDocumentPayload = {
    format: RICH_DOCUMENT_FORMAT,
    version: RICH_DOCUMENT_VERSION,
    title: options.title,
    preview: options.preview,
    bodyManifest: options.bodyManifest,
    ...(options.blossomKey ? { blossomKey: options.blossomKey } : {}),
    ...ooxmlField(options.ooxml),
  };
  return JSON.stringify(payload);
}

/**
 * Detect the stored format. A kind-33458 envelope (inline `doc` or chunked
 * `bodyManifest`) or a bare ProseMirror doc parses as rich; anything else is
 * legacy kind-33457 Markdown, which must stay readable forever.
 */
export function parseDocumentContent(raw: string): ParsedDocumentContent {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Partial<RichDocumentPayload> & Partial<PMNode>;
      const hasDoc =
        !!parsed.doc && typeof parsed.doc === "object" && typeof parsed.doc.type === "string";
      if (parsed.format === RICH_DOCUMENT_FORMAT && (hasDoc || parsed.bodyManifest)) {
        return {
          kind: "rich",
          ...(hasDoc ? { doc: parsed.doc } : {}),
          ...(parsed.bodyManifest ? { bodyManifest: parsed.bodyManifest } : {}),
          ...(parsed.blossomKey ? { blossomKey: parsed.blossomKey } : {}),
          ...(parsed.title ? { title: parsed.title } : {}),
          ...(parsed.preview ? { preview: parsed.preview } : {}),
          ...ooxmlField(parsed.ooxml),
          raw,
        };
      }
      if (typeof parsed.type === "string" && Array.isArray(parsed.content)) {
        return { kind: "rich", doc: parsed as PMNode, raw };
      }
    } catch {
      /* not JSON — legacy Markdown */
    }
  }
  return { kind: "markdown", markdown: raw, raw };
}

// ── Plain text / title (mirrors the app's documentFormat.ts) ──

const PLAIN_TEXT_BLOCKS = new Set([
  "paragraph",
  "heading",
  "listItem",
  "blockquote",
  "codeBlock",
  "tableRow",
  "tableCell",
  "tableHeader",
]);

function textFromNode(node: PMNode | undefined): string {
  if (!node) return "";
  if (node.type === "text") return node.text ?? "";
  if (node.type === "hardBreak" || node.type === "pageBreak") return "\n";
  // Headers/footers are page furniture: never the title or preview.
  if (node.type === "pageHeader" || node.type === "pageFooter") return "";
  const childText = (node.content ?? []).map(textFromNode).join("");
  return PLAIN_TEXT_BLOCKS.has(node.type) ? `${childText}\n` : childText;
}

/** Plain text projection used for titles, search and previews. */
export function richDocumentToPlainText(doc: PMNode): string {
  return textFromNode(doc)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Best-effort plain text for legacy Markdown. */
export function markdownToPlainText(markdown: string): string {
  return markdown
    .replace(/^\s*<!--pages-layout:[^>]*-->\s*/i, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^[>\-*+]\s+/gm, "")
    .replace(/[*_~`]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Plain text for either stored format (chunked bodies fall back to the preview). */
export function documentToPlainText(raw: string): string {
  const parsed = parseDocumentContent(raw);
  if (parsed.kind !== "rich") return markdownToPlainText(parsed.markdown);
  if (parsed.doc) return richDocumentToPlainText(parsed.doc);
  return (parsed.preview || parsed.title || "").trim();
}

/** First meaningful line, capped at 120 chars — the app's `documentTitle`. */
export function documentTitle(raw: string): string {
  const parsed = parseDocumentContent(raw);
  if (parsed.kind === "rich" && parsed.title) return parsed.title.trim().slice(0, 120);
  const firstLine = documentToPlainText(raw)
    .split("\n")
    .find((line) => line.trim());
  return (firstLine ?? "").trim().slice(0, 120);
}

/** Title + preview kept in a chunked envelope (the app's `titleAndPreview`). */
export function titleAndPreview(doc: PMNode): { title: string; preview: string } {
  const text = richDocumentToPlainText(doc);
  const firstLine = text.split("\n").find((line) => line.trim()) ?? "";
  return {
    title: firstLine.trim().slice(0, 120),
    preview: text.replace(/\s+/g, " ").trim().slice(0, 500),
  };
}

// ── Rich → Markdown (mirrors the app's export adapter) ──

function textStyleCss(attrs: Record<string, unknown> | undefined): string {
  const safe = (value: unknown) =>
    typeof value === "string" ? value.replace(/["<>;]/g, "").trim() : "";
  const declarations: string[] = [];
  const color = safe(attrs?.color);
  const fontFamily = safe(attrs?.fontFamily);
  const fontSize = safe(attrs?.fontSize);
  if (color) declarations.push(`color: ${color}`);
  if (fontFamily) declarations.push(`font-family: ${fontFamily}`);
  if (fontSize) declarations.push(`font-size: ${fontSize}`);
  return declarations.join("; ");
}

function inlineToMarkdown(node: PMNode): string {
  if (node.type === "text") {
    let text = node.text ?? "";
    for (const mark of node.marks ?? []) {
      switch (mark.type) {
        case "bold":
          text = `**${text}**`;
          break;
        case "italic":
          text = `*${text}*`;
          break;
        case "strike":
          text = `~~${text}~~`;
          break;
        case "code":
          text = `\`${text}\``;
          break;
        case "link":
          text = `[${text}](${String(mark.attrs?.href ?? "")})`;
          break;
        case "textStyle": {
          const css = textStyleCss(mark.attrs);
          if (css) text = `<span style="${css}">${text}</span>`;
          break;
        }
        default:
          break;
      }
    }
    return text;
  }
  if (node.type === "hardBreak") return "  \n";
  // Inline attachment. The app's exporter only writes block-level ones; writing
  // it here too keeps attachments alive through an agent's Markdown edit.
  if (node.type === "encryptedFile") return encryptedFileMarkdown(node);
  return (node.content ?? []).map(inlineToMarkdown).join("");
}

function encryptedFileMarkdown(node: PMNode): string {
  return `<encrypted-file data-src="${attr(node, "src")}" data-key="${attr(node, "decryptionKey")}" data-nonce="${attr(node, "decryptionNonce")}" data-mime="${attr(node, "mimeType")}" data-filename="${encodeURIComponent(attr(node, "filename"))}"></encrypted-file>`;
}

function attr(node: PMNode, name: string): string {
  const value = node.attrs?.[name];
  return value === undefined || value === null ? "" : String(value);
}

function blockToMarkdown(node: PMNode, depth = 0): string {
  switch (node.type) {
    case "doc":
      return (node.content ?? [])
        .map((child) => blockToMarkdown(child))
        .filter((block) => block !== "")
        .join("\n\n");
    case "pageHeader":
    case "pageFooter":
      return "";
    case "paragraph":
      return inlineToMarkdown(node);
    case "heading": {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level) || 1));
      return `${"#".repeat(level)} ${inlineToMarkdown(node)}`;
    }
    case "bulletList":
      return (node.content ?? [])
        .map((item) => {
          const body = (item.content ?? []).map((c) => blockToMarkdown(c, depth + 1)).join("\n");
          return `${"  ".repeat(depth)}- ${body.replace(/\n/g, `\n${"  ".repeat(depth)}  `)}`;
        })
        .join("\n");
    case "orderedList":
      return (node.content ?? [])
        .map((item, index) => {
          const body = (item.content ?? []).map((c) => blockToMarkdown(c, depth + 1)).join("\n");
          return `${"  ".repeat(depth)}${index + 1}. ${body.replace(/\n/g, `\n${"  ".repeat(depth)}   `)}`;
        })
        .join("\n");
    case "listItem":
      return (node.content ?? []).map((c) => blockToMarkdown(c, depth)).join("\n");
    case "blockquote":
      return (node.content ?? [])
        .map((c) => blockToMarkdown(c, depth))
        .join("\n")
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
    case "codeBlock":
      return `\`\`\`\n${(node.content ?? []).map((c) => c.text ?? "").join("")}\n\`\`\``;
    case "horizontalRule":
      return "---";
    case "pageBreak":
      return '<div data-page-break="true"></div>';
    case "ooxmlBlock": {
      const label = String(node.attrs?.label ?? "Word content").replace(/"/g, "&quot;");
      return `<div data-ooxml-block="true" data-label="${label}"></div>`;
    }
    case "ooxmlImage": {
      const src = attr(node, "src");
      if (!src) return "";
      if (src.startsWith("data:")) return `![${attr(node, "alt")}](${src})`;
      const width = node.attrs?.width != null ? ` data-width="${attr(node, "width")}"` : "";
      const height = node.attrs?.height != null ? ` data-height="${attr(node, "height")}"` : "";
      const filename = encodeURIComponent(
        String(node.attrs?.filename ?? node.attrs?.alt ?? "Word image"),
      );
      return `<encrypted-file data-ooxml-image="true" data-src="${src}" data-key="${attr(node, "decryptionKey")}" data-nonce="${attr(node, "decryptionNonce")}" data-mime="${String(node.attrs?.mimeType ?? "image/png")}" data-filename="${filename}"${width}${height}></encrypted-file>`;
    }
    case "table": {
      const rows = (node.content ?? []).map((row) =>
        (row.content ?? []).map((cell) =>
          (cell.content ?? [])
            .map((c) => blockToMarkdown(c, depth))
            .join(" ")
            .replace(/\n/g, " ")
            .trim(),
        ),
      );
      if (rows.length === 0) return "";
      const width = Math.max(...rows.map((row) => row.length));
      const line = (cells: string[]) =>
        `| ${Array.from({ length: width }, (_, i) => cells[i] ?? "").join(" | ")} |`;
      return [
        line(rows[0]),
        line(Array.from({ length: width }, () => "---")),
        ...rows.slice(1).map(line),
      ].join("\n");
    }
    case "encryptedFile":
      return encryptedFileMarkdown(node);
    case "nostrForm":
      return `<nostr-form data-naddr="${attr(node, "naddr")}" data-nkeys="${attr(node, "nkeys")}"></nostr-form>`;
    default:
      return (node.content ?? [])
        .map((c) => blockToMarkdown(c, depth))
        .filter((block) => block !== "")
        .join("\n\n");
  }
}

/** Best-effort Markdown projection of a rich doc (the app's export adapter). */
export function richDocumentToMarkdown(doc: PMNode): string {
  return blockToMarkdown(doc).replace(/\n{3,}/g, "\n\n").trim();
}

/** Markdown projection for either stored format. */
export function documentToMarkdown(raw: string): string {
  const parsed = parseDocumentContent(raw);
  if (parsed.kind !== "rich") return parsed.markdown;
  if (parsed.doc) return richDocumentToMarkdown(parsed.doc);
  return parsed.preview || parsed.title || "";
}

// ── Markdown → Rich ─────────────────────────────────────

/**
 * Nodes Markdown cannot express (header/footer bands, a Word block's raw XML, a
 * page break's section setup) are carried over from the previous version of
 * the document, so an agent rewriting a page through Markdown does not strip
 * them. Bands are re-attached at the top of the document (their `section`
 * attr, not their position, decides where they render).
 */
class PreviousNodes {
  private readonly bands: PMNode[] = [];
  private readonly ooxmlBlocks = new Map<string, PMNode[]>();
  private readonly bySrc = new Map<string, PMNode>();
  private readonly pageBreaks: PMNode[] = [];

  constructor(doc?: PMNode) {
    if (doc) this.collect(doc);
  }

  private collect(node: PMNode): void {
    switch (node.type) {
      case "pageHeader":
      case "pageFooter":
        this.bands.push(node);
        return;
      case "ooxmlBlock": {
        const label = String(node.attrs?.label ?? "Word content");
        const queue = this.ooxmlBlocks.get(label) ?? [];
        queue.push(node);
        this.ooxmlBlocks.set(label, queue);
        return;
      }
      case "ooxmlImage":
      case "encryptedFile": {
        const src = node.attrs?.src;
        if (typeof src === "string" && src) this.bySrc.set(`${node.type}:${src}`, node);
        return;
      }
      case "pageBreak":
        this.pageBreaks.push(node);
        return;
    }
    for (const child of node.content ?? []) this.collect(child);
  }

  takeBands(): PMNode[] {
    return this.bands.splice(0);
  }

  ooxmlBlock(label: string): PMNode | undefined {
    return this.ooxmlBlocks.get(label)?.shift();
  }

  withSrc(type: string, src: string): PMNode | undefined {
    return this.bySrc.get(`${type}:${src}`);
  }

  pageBreak(): PMNode | undefined {
    return this.pageBreaks.shift();
  }
}

export interface MarkdownToRichOptions {
  /** The document's current rich body; nodes Markdown can't express are kept. */
  previous?: PMNode;
}

/** Convert Markdown into the canonical rich model (kind 33458 `doc`). */
export function markdownToRichDocument(markdown: string, options: MarkdownToRichOptions = {}): PMNode {
  const previous = new PreviousNodes(options.previous);
  const lines = markdown
    .replace(/^\s*<!--pages-layout:[^>]*-->\s*/i, "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  const blocks = parseBlocks(lines, previous);
  const content = [...previous.takeBands(), ...blocks];
  return { type: "doc", content: content.length > 0 ? content : [{ type: "paragraph" }] };
}

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+-]*)[^`]*$/;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}> ?/;
const BULLET = /^( *)([-*+])( +|$)(.*)$/;
const ORDERED = /^( *)(\d{1,9})([.)])( +|$)(.*)$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const HTML_BLOCK = /^\s*<(encrypted-file|nostr-form|div)\b([^>]*)>(?:\s*<\/\1>)?\s*$/;

const isBlank = (line: string) => line.trim() === "";

function htmlAttrs(source: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of source.matchAll(/([\w-]+)\s*=\s*"([^"]*)"/g)) out[m[1]] = m[2];
  return out;
}

function decodeEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** The app's own HTML embeds (what `richDocumentToMarkdown` writes) back to nodes. */
function htmlBlockToNode(line: string, previous: PreviousNodes): PMNode | null {
  const m = line.match(HTML_BLOCK);
  if (!m) return null;
  const tag = m[1];
  const a = htmlAttrs(m[2]);

  if (tag === "div" && a["data-page-break"] !== undefined) {
    return previous.pageBreak() ?? { type: "pageBreak" };
  }
  if (tag === "div" && a["data-ooxml-block"] !== undefined) {
    const label = decodeEntities(a["data-label"] ?? "Word content");
    return previous.ooxmlBlock(label) ?? { type: "ooxmlBlock", attrs: { label } };
  }
  if (tag === "nostr-form") {
    return { type: "nostrForm", attrs: { naddr: a["data-naddr"] ?? "", nkeys: a["data-nkeys"] ?? "" } };
  }
  if (tag === "encrypted-file") {
    const node = encryptedFileNode(a, previous);
    // `encryptedFile` is an inline node in the editor schema; Word images are blocks.
    return node.type === "encryptedFile" ? { type: "paragraph", content: [node] } : node;
  }
  return null;
}

function encryptedFileNode(a: Record<string, string>, previous?: PreviousNodes): PMNode {
  const type = a["data-ooxml-image"] !== undefined ? "ooxmlImage" : "encryptedFile";
  const src = a["data-src"] ?? "";
  const kept = src ? previous?.withSrc(type, src) : undefined;
  if (kept) return kept;
  const attrs: Record<string, unknown> = {
    src,
    decryptionKey: a["data-key"] ?? "",
    decryptionNonce: a["data-nonce"] ?? "",
    mimeType: a["data-mime"] ?? "",
    filename: safeDecodeURIComponent(a["data-filename"] ?? ""),
  };
  if (a["data-width"]) attrs.width = Number(a["data-width"]);
  if (a["data-height"]) attrs.height = Number(a["data-height"]);
  return { type, attrs };
}

function startsBlock(line: string): boolean {
  return (
    FENCE.test(line) ||
    ATX.test(line) ||
    HR.test(line) ||
    QUOTE.test(line) ||
    HTML_BLOCK.test(line) ||
    /^ {0,3}[-*+] +\S/.test(line) ||
    /^ {0,3}\d{1,9}[.)] +\S/.test(line)
  );
}

function splitRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < row.length; i++) {
    if (row[i] === "\\" && row[i + 1] === "|") {
      current += "|";
      i++;
    } else if (row[i] === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += row[i];
    }
  }
  cells.push(current.trim());
  return cells;
}

function paragraph(text: string, previous?: PreviousNodes): PMNode {
  const content = parseInline(text, [], previous);
  return content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" };
}

interface ListMatch {
  ordered: boolean;
  indent: number;
  /** Column where the item's content starts. */
  contentIndent: number;
  start: number;
  first: string;
}

function matchListItem(line: string): ListMatch | null {
  const b = line.match(BULLET);
  if (b) {
    const spaces = b[3].length === 0 || b[3].length > 4 ? 1 : b[3].length;
    return {
      ordered: false,
      indent: b[1].length,
      contentIndent: b[1].length + 1 + spaces,
      start: 1,
      first: b[4],
    };
  }
  const o = line.match(ORDERED);
  if (o) {
    const spaces = o[4].length === 0 || o[4].length > 4 ? 1 : o[4].length;
    return {
      ordered: true,
      indent: o[1].length,
      contentIndent: o[1].length + o[2].length + 1 + spaces,
      start: Number(o[2]),
      first: o[5],
    };
  }
  return null;
}

function leadingSpaces(line: string): number {
  return line.length - line.replace(/^ +/, "").length;
}

function parseList(lines: string[], i: number, previous: PreviousNodes): { node: PMNode; next: number } {
  const head = matchListItem(lines[i])!;
  const items: PMNode[] = [];

  while (i < lines.length) {
    const item = matchListItem(lines[i]);
    if (!item || item.ordered !== head.ordered || item.indent >= head.contentIndent) break;
    // A thematic break like `- - -` or `***` is not a list item.
    if (HR.test(lines[i])) break;

    const body: string[] = [item.first];
    i++;
    while (i < lines.length) {
      const line = lines[i];
      if (isBlank(line)) {
        // A blank line stays in the item only if indented content follows.
        let j = i;
        while (j < lines.length && isBlank(lines[j])) j++;
        if (j < lines.length && leadingSpaces(lines[j]) >= item.contentIndent) {
          for (; i < j; i++) body.push("");
          continue;
        }
        break;
      }
      if (leadingSpaces(line) >= item.contentIndent) {
        body.push(line.slice(item.contentIndent));
        i++;
        continue;
      }
      // Lazy continuation of the item's paragraph.
      if (!startsBlock(line) && !isBlank(body[body.length - 1] ?? "")) {
        body.push(line.trim());
        i++;
        continue;
      }
      break;
    }

    const children = parseBlocks(body, previous);
    items.push({ type: "listItem", content: children.length > 0 ? children : [{ type: "paragraph" }] });

    // Blank lines between items keep the list going when another item follows.
    let j = i;
    while (j < lines.length && isBlank(lines[j])) j++;
    const nextItem = j < lines.length ? matchListItem(lines[j]) : null;
    if (nextItem && nextItem.ordered === head.ordered && nextItem.indent < head.contentIndent && !HR.test(lines[j])) {
      i = j;
    }
  }

  const node: PMNode = head.ordered
    ? { type: "orderedList", attrs: { start: head.start }, content: items }
    : { type: "bulletList", content: items };
  return { node, next: i };
}

function parseBlocks(lines: string[], previous: PreviousNodes): PMNode[] {
  const blocks: PMNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      i++;
      continue;
    }

    const fence = line.match(FENCE);
    if (fence) {
      const marker = fence[1];
      const body: string[] = [];
      i++;
      while (i < lines.length && !new RegExp(`^ {0,3}${marker[0]}{${marker.length},}\\s*$`).test(lines[i])) {
        body.push(lines[i]);
        i++;
      }
      i++; // closing fence (or end of input)
      const text = body.join("\n");
      blocks.push({
        type: "codeBlock",
        attrs: { language: fence[2] || null },
        ...(text ? { content: [{ type: "text", text }] } : {}),
      });
      continue;
    }

    const html = htmlBlockToNode(line, previous);
    if (html) {
      blocks.push(html);
      i++;
      continue;
    }

    if (HR.test(line)) {
      blocks.push({ type: "horizontalRule" });
      i++;
      continue;
    }

    const heading = line.match(ATX);
    if (heading) {
      const content = parseInline(heading[2] ?? "", [], previous);
      blocks.push({
        type: "heading",
        attrs: { level: heading[1].length },
        ...(content.length > 0 ? { content } : {}),
      });
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && !isBlank(lines[i])) {
        if (QUOTE.test(lines[i])) quoted.push(lines[i].replace(QUOTE, ""));
        else if (!startsBlock(lines[i])) quoted.push(lines[i]); // lazy continuation
        else break;
        i++;
      }
      const children = parseBlocks(quoted, previous);
      blocks.push({ type: "blockquote", content: children.length > 0 ? children : [{ type: "paragraph" }] });
      continue;
    }

    if (matchListItem(line) && !isBlank(matchListItem(line)!.first)) {
      const { node, next } = parseList(lines, i, previous);
      blocks.push(node);
      i = next;
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && TABLE_SEPARATOR.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      const header = splitRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && !isBlank(lines[i]) && lines[i].includes("|")) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      const row = (cells: string[], cellType: string): PMNode => ({
        type: "tableRow",
        content: Array.from({ length: header.length }, (_, c) => ({
          type: cellType,
          content: [paragraph(cells[c] ?? "", previous)],
        })),
      });
      blocks.push({
        type: "table",
        content: [row(header, "tableHeader"), ...rows.map((r) => row(r, "tableCell"))],
      });
      continue;
    }

    // Paragraph, possibly a setext heading.
    const para: string[] = [line.trim()];
    i++;
    let setext = 0;
    while (i < lines.length && !isBlank(lines[i])) {
      if (/^ {0,3}=+\s*$/.test(lines[i])) {
        setext = 1;
        i++;
        break;
      }
      if (/^ {0,3}-+\s*$/.test(lines[i])) {
        setext = 2;
        i++;
        break;
      }
      if (startsBlock(lines[i])) break;
      para.push(lines[i].replace(/^ +/, ""));
      i++;
    }
    const text = para.join("\n");
    if (setext) {
      const content = parseInline(text, [], previous);
      blocks.push({ type: "heading", attrs: { level: setext }, ...(content.length > 0 ? { content } : {}) });
    } else {
      blocks.push(paragraph(text, previous));
    }
  }
  return blocks;
}

// ── Inline ──────────────────────────────────────────────

const ESCAPABLE = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

function cssToTextStyle(css: string): Record<string, string> | null {
  const attrs: Record<string, string> = {};
  for (const declaration of css.split(";")) {
    const [rawName, ...rest] = declaration.split(":");
    const name = rawName?.trim().toLowerCase();
    const value = rest.join(":").trim();
    if (!name || !value) continue;
    if (name === "color") attrs.color = value;
    else if (name === "font-family") attrs.fontFamily = value;
    else if (name === "font-size") attrs.fontSize = value;
  }
  return Object.keys(attrs).length > 0 ? attrs : null;
}

/** Index of the `]` closing the `[` at `open`, honouring nesting and escapes. */
function closingBracket(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "\\") {
      i++;
      continue;
    }
    if (src[i] === "`") {
      const run = src.slice(i).match(/^`+/)![0];
      const close = src.indexOf(run, i + run.length);
      if (close !== -1) i = close + run.length - 1;
      continue;
    }
    if (src[i] === "[") depth++;
    else if (src[i] === "]" && --depth === 0) return i;
  }
  return -1;
}

/** Parse `(dest "title")` at `open`; returns the href and the index after `)`. */
function linkDestination(src: string, open: number): { href: string; end: number } | null {
  if (src[open] !== "(") return null;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "\\") {
      i++;
      continue;
    }
    if (src[i] === "(") depth++;
    else if (src[i] === ")" && --depth === 0) {
      let inner = src.slice(open + 1, i).trim();
      inner = inner.replace(/\s+("[^"]*"|'[^']*'|\([^)]*\))$/, "");
      if (inner.startsWith("<") && inner.endsWith(">")) inner = inner.slice(1, -1);
      return { href: inner.replace(/\\(.)/g, "$1"), end: i + 1 };
    }
  }
  return null;
}

/** Index of a closing emphasis delimiter for `delim` opened just before `from`. */
function closingDelimiter(src: string, from: number, delim: string): number {
  const ch = delim[0];
  for (let i = from; i < src.length; i++) {
    if (src[i] === "\\") {
      i++;
      continue;
    }
    if (src[i] === "`") {
      const run = src.slice(i).match(/^`+/)![0];
      const close = src.indexOf(run, i + run.length);
      if (close !== -1) i = close + run.length - 1;
      continue;
    }
    if (!src.startsWith(delim, i)) continue;
    // Use the end of a longer run (`***` closing `**` leaves the inner `*`).
    let runEnd = i;
    while (src[runEnd] === ch) runEnd++;
    const at = runEnd - delim.length;
    if (at <= from || /\s/.test(src[at - 1])) {
      i = runEnd - 1;
      continue;
    }
    // Intraword `_` does not close emphasis.
    if (ch === "_" && /[\p{L}\p{N}]/u.test(src[runEnd] ?? "")) {
      i = runEnd - 1;
      continue;
    }
    return at;
  }
  return -1;
}

function sameMarks(a: PMMark[] | undefined, b: PMMark[] | undefined): boolean {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

function withMark(marks: PMMark[], mark: PMMark): PMMark[] {
  return [...marks.filter((m) => m.type !== mark.type), mark];
}

/**
 * Inline Markdown → text nodes with marks (bold, italic, strike, code, link,
 * textStyle, underline), hard breaks and inline attachments.
 */
export function parseInline(src: string, marks: PMMark[] = [], previous?: PreviousNodes): PMNode[] {
  const out: PMNode[] = [];
  let buffer = "";

  const flush = () => {
    if (!buffer) return;
    const last = out[out.length - 1];
    if (last?.type === "text" && sameMarks(last.marks, marks)) last.text += buffer;
    else out.push({ type: "text", text: buffer, ...(marks.length > 0 ? { marks } : {}) });
    buffer = "";
  };
  const pushNodes = (nodes: PMNode[]) => {
    flush();
    for (const node of nodes) {
      const last = out[out.length - 1];
      if (node.type === "text" && last?.type === "text" && sameMarks(last.marks, node.marks)) {
        last.text = (last.text ?? "") + (node.text ?? "");
      } else {
        out.push(node);
      }
    }
  };

  let i = 0;
  while (i < src.length) {
    const c = src[i];

    if (c === "\\") {
      if (src[i + 1] === "\n") {
        pushNodes([{ type: "hardBreak" }]);
        i += 2;
        continue;
      }
      if (ESCAPABLE.test(src[i + 1] ?? "")) {
        buffer += src[i + 1];
        i += 2;
        continue;
      }
    }

    if (c === "\n") {
      const hard = / {2,}$/.test(buffer);
      buffer = buffer.replace(/ +$/, "");
      if (hard) pushNodes([{ type: "hardBreak" }]);
      else buffer += " ";
      i++;
      while (src[i] === " ") i++;
      continue;
    }

    if (c === "`") {
      const run = src.slice(i).match(/^`+/)![0];
      const close = src.indexOf(run, i + run.length);
      if (close !== -1 && src[close + run.length] !== "`") {
        let code = src.slice(i + run.length, close).replace(/\n/g, " ");
        if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ")) code = code.slice(1, -1);
        // Code excludes other marks in the editor schema; keep only a link.
        const link = marks.find((m) => m.type === "link");
        pushNodes([{ type: "text", text: code, marks: [...(link ? [link] : []), { type: "code" }] }]);
        i = close + run.length;
        continue;
      }
      buffer += run;
      i += run.length;
      continue;
    }

    if (c === "[" || (c === "!" && src[i + 1] === "[")) {
      const open = c === "!" ? i + 1 : i;
      const close = closingBracket(src, open);
      const dest = close !== -1 ? linkDestination(src, close + 1) : null;
      if (dest) {
        const label = src.slice(open + 1, close);
        // Images have no node in the document schema; keep them as a link.
        const nodes = parseInline(label || dest.href, withMark(marks, { type: "link", attrs: { href: dest.href } }), previous);
        pushNodes(nodes);
        i = dest.end;
        continue;
      }
    }

    if (c === "<") {
      const auto = src.slice(i).match(/^<((?:https?|mailto|page):[^\s<>]+)>/i);
      if (auto) {
        pushNodes([{ type: "text", text: auto[1], marks: withMark(marks, { type: "link", attrs: { href: auto[1] } }) }]);
        i += auto[0].length;
        continue;
      }
      const file = src.slice(i).match(/^<encrypted-file\b([^>]*)>\s*<\/encrypted-file>/i);
      if (file && !/data-ooxml-image/.test(file[1])) {
        pushNodes([encryptedFileNode(htmlAttrs(file[1]), previous)]);
        i += file[0].length;
        continue;
      }
      const br = src.slice(i).match(/^<br\s*\/?>/i);
      if (br) {
        pushNodes([{ type: "hardBreak" }]);
        i += br[0].length;
        continue;
      }
      const span = src.slice(i).match(/^<span\s+style\s*=\s*"([^"]*)"\s*>/i);
      const close = span ? matchingClose(src, i + span[0].length, "span") : -1;
      if (span && close !== -1) {
        const style = cssToTextStyle(decodeEntities(span[1]));
        const inner = src.slice(i + span[0].length, close);
        pushNodes(parseInline(inner, style ? withMark(marks, { type: "textStyle", attrs: style }) : marks, previous));
        i = close + "</span>".length;
        continue;
      }
      const u = src.slice(i).match(/^<u>/i);
      const uClose = u ? matchingClose(src, i + 3, "u") : -1;
      if (u && uClose !== -1) {
        pushNodes(parseInline(src.slice(i + 3, uClose), withMark(marks, { type: "underline" }), previous));
        i = uClose + "</u>".length;
        continue;
      }
    }

    if (c === "*" || c === "_" || c === "~") {
      const run = src.slice(i).match(c === "~" ? /^~+/ : c === "*" ? /^\*+/ : /^_+/)![0];
      const leftFlanking = !/\s/.test(src[i + run.length] ?? " ");
      const intraword = c === "_" && /[\p{L}\p{N}]/u.test(src[i - 1] ?? "");
      if (leftFlanking && !intraword) {
        const candidates: Array<[string, string]> =
          c === "~"
            ? run.length >= 2
              ? [["~~", "strike"]]
              : []
            : run.length >= 2
              ? [
                  [c + c, "bold"],
                  [c, "italic"],
                ]
              : [[c, "italic"]];
        let matched = false;
        for (const [delim, markType] of candidates) {
          const end = closingDelimiter(src, i + delim.length, delim);
          if (end === -1) continue;
          pushNodes(parseInline(src.slice(i + delim.length, end), withMark(marks, { type: markType }), previous));
          i = end + delim.length;
          matched = true;
          break;
        }
        if (matched) continue;
      }
      buffer += run;
      i += run.length;
      continue;
    }

    buffer += c;
    i++;
  }
  flush();

  // Trim leading/trailing whitespace of the run (Markdown ignores it).
  if (marks.length === 0 && out.length > 0) {
    const first = out[0];
    if (first.type === "text") first.text = (first.text ?? "").replace(/^\s+/, "");
    const last = out[out.length - 1];
    if (last.type === "text") last.text = (last.text ?? "").replace(/\s+$/, "");
    return out.filter((n) => n.type !== "text" || (n.text ?? "") !== "");
  }
  return out;
}

/** Index of the `</tag>` that closes a `<tag …>` whose body starts at `from`. */
function matchingClose(src: string, from: number, tag: string): number {
  const open = new RegExp(`<${tag}\\b[^>]*>`, "gi");
  const close = new RegExp(`</${tag}>`, "gi");
  let depth = 1;
  let i = from;
  while (i < src.length) {
    open.lastIndex = i;
    close.lastIndex = i;
    const o = open.exec(src);
    const c = close.exec(src);
    if (!c) return -1;
    if (o && o.index < c.index) {
      depth++;
      i = o.index + o[0].length;
      continue;
    }
    if (--depth === 0) return c.index;
    i = c.index + c[0].length;
  }
  return -1;
}
