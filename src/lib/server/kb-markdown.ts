// src/lib/server/kb-markdown.ts
// Parses the Markdown that Sanity's Knowledge Base tools return. Pure: no network, no React.
// Entry format (observed on every entry): `# Title`, a one-line description (not shown), the content, then
// `## Sources` as `N. <policy title> — Dataset`. Everything else is kept exactly as written.
import type { PolicyBlock, PolicySpan } from "@/lib/stays";

export interface KbSectionParse {
  /** 0 is the intro (content before the first `##`); then 1, 2, … in order. */
  index: number;
  /** Absent on the intro. */
  heading?: string;
  /** What a card renders: the heading as `h3` (when there is one), then the content blocks. */
  blocks: PolicyBlock[];
  /** The content blocks' text, one entry per content block (the heading is not included), in order. */
  plain: string[];
  /** The section has a table row. Tables are never shown. */
  table: boolean;
}

export interface KbEntry {
  path: string;
  title: string;
  /** Policy titles from `## Sources`. */
  sources: string[];
  sections: KbSectionParse[];
}

// ------------------------------------------------------------------ the outline

/** `kb` + letters and digits, like `kbcnL3rGhI30`. */
const KB_ID = /\bkb[A-Za-z0-9]{6,}\b/;
const PATH = /^[a-z0-9][a-z0-9_\-/]*$/;

/**
 * The outline from `initial_context`: the knowledge base id and the entry paths. Entry paths are read from the
 * list items (a back-ticked token first, else the first word) when they look like a path. Unknown format: this
 * is tolerant on purpose, and returns what it can find.
 */
export function parseOutline(text: string): { kbId: string | null; paths: string[] } {
  const kbId = KB_ID.exec(text)?.[0] ?? null;
  const paths: string[] = [];
  for (const line of text.split("\n")) {
    const item = /^\s*(?:[-*+]|\d+\.)\s+(.*)$/.exec(line);
    if (!item) continue;
    const rest = item[1];
    const token =
      /`([^`]+)`/.exec(rest)?.[1] ??
      /^\[[^\]]*\]\(([^)\s]+)\)/.exec(rest)?.[1] ??
      /^([A-Za-z0-9_\-/]+)/.exec(rest)?.[1];
    const path = token?.trim().replace(/^\/+|\/+$/g, "");
    if (path && PATH.test(path) && !paths.includes(path)) paths.push(path);
  }
  return { kbId, paths };
}

// ------------------------------------------------------------------ an entry

/** `[1]`, `[1][2]`: removed, with one space before them. The card names its sources instead. */
const CITATIONS = / ?(?:\[\d+\])+/g;

/** `**x**` becomes a strong span; everything else stays as written. Citation markers are removed first. */
export function toSpans(text: string): { spans: PolicySpan[]; plain: string } {
  const clean = text.replace(CITATIONS, "");
  const spans: PolicySpan[] = [];
  let plain = "";
  let last = 0;
  const re = /\*\*(.+?)\*\*/g;
  for (const m of clean.matchAll(re)) {
    if (m.index > last) {
      const t = clean.slice(last, m.index);
      spans.push({ _type: "span", text: t });
      plain += t;
    }
    spans.push({ _type: "span", text: m[1], marks: ["strong"] });
    plain += m[1];
    last = m.index + m[0].length;
  }
  if (last < clean.length || spans.length === 0) {
    const t = clean.slice(last);
    spans.push({ _type: "span", text: t });
    plain += t;
  }
  return { spans, plain };
}

const block = (key: string, text: string, kind: "normal" | "h3" | "bullet"): { block: PolicyBlock; plain: string } => {
  const { spans, plain } = toSpans(text);
  const b: PolicyBlock = {
    _type: "block",
    _key: key,
    style: kind === "h3" ? "h3" : "normal",
    children: spans.map((s, i) => ({ ...s, _key: `${key}s${i}` })),
  };
  if (kind === "bullet") {
    b.listItem = "bullet";
    b.level = 1;
  }
  return { block: b, plain };
};

/**
 * Content lines -> blocks. Paragraphs are separated by blank lines; a line starting `- ` is a bullet block; a
 * paragraph whose first line is text and the rest bullets becomes one paragraph, then bullets. Text lines that
 * follow each other belong to one paragraph.
 */
function contentBlocks(lines: string[], keyPrefix: string): { blocks: PolicyBlock[]; plain: string[] } {
  const blocks: PolicyBlock[] = [];
  const plain: string[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length === 0) return;
    const r = block(`${keyPrefix}b${blocks.length}`, paragraph.join(" "), "normal");
    blocks.push(r.block);
    plain.push(r.plain);
    paragraph = [];
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (line === "") {
      flush();
    } else if (/^-\s+/.test(line)) {
      flush();
      const r = block(`${keyPrefix}b${blocks.length}`, line.replace(/^-\s+/, ""), "bullet");
      blocks.push(r.block);
      plain.push(r.plain);
    } else {
      paragraph.push(line);
    }
  }
  flush();
  return { blocks, plain };
}

/** `N. <policy title> — Dataset` -> the policy title. */
function sourceTitle(line: string): string | null {
  const m = /^\s*\d+\.\s+(.+?)\s+[—–]\s+.+$/.exec(line) ?? /^\s*\d+\.\s+(.+?)\s*$/.exec(line);
  return m ? m[1].trim() : null;
}

/** One entry's Markdown. Returns null when it has no `# Title`. */
export function parseEntry(path: string, markdown: string): KbEntry | null {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const titleAt = lines.findIndex((l) => /^#\s+\S/.test(l));
  if (titleAt === -1) return null;
  const title = lines[titleAt].replace(/^#\s+/, "").trim();

  // Split the rest at `##` headings. Before the first one is the intro (after the one-line description).
  const groups: { heading?: string; lines: string[] }[] = [{ lines: [] }];
  for (const l of lines.slice(titleAt + 1)) {
    const h = /^##\s+(.+?)\s*$/.exec(l);
    if (h && !l.startsWith("###")) groups.push({ heading: h[1], lines: [] });
    else groups[groups.length - 1].lines.push(l);
  }

  // The description: the first paragraph after the title, one line, not shown.
  const intro = groups[0].lines;
  let i = 0;
  while (i < intro.length && intro[i].trim() === "") i++;
  if (i < intro.length && !/^-\s+/.test(intro[i].trim()) && (intro[i + 1] ?? "").trim() === "") i++;
  else i = 0;
  groups[0].lines = intro.slice(i);

  const sources: string[] = [];
  const sections: KbSectionParse[] = [];
  for (const g of groups) {
    if (g.heading && /^sources$/i.test(g.heading)) {
      for (const l of g.lines) {
        const t = sourceTitle(l);
        if (t) sources.push(t);
      }
      continue;
    }
    const index = sections.length;
    const { blocks, plain } = contentBlocks(g.lines, `s${index}`);
    const table = g.lines.some((l) => l.includes("|"));
    const all = g.heading ? [block(`s${index}h`, g.heading, "h3").block, ...blocks] : blocks;
    // The intro of an entry with no content before its first heading has nothing to show: skip it.
    if (index === 0 && !g.heading && blocks.length === 0) {
      sections.push({ index, blocks: [], plain: [], table: false });
      continue;
    }
    sections.push({ index, heading: g.heading, blocks: all, plain, table });
  }
  return { path, title, sources, sections };
}
