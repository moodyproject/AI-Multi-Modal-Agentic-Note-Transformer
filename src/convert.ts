// src/convert.ts
import { getPageMeta, listAllChildren } from "./notion";
import type {
  BlockObjectResponse,
  PageObjectResponse,
  RichTextItemResponse,
} from "@notionhq/client/build/src/api-endpoints";

/** ===== Internal types ===== */
export type BlockType =
  | "heading_1"
  | "heading_2"
  | "heading_3"
  | "paragraph"
  | "list_item"
  | "todo"
  | "quote"
  | "callout"
  | "code"
  | "image"
  | "equation"
  | "divider"
  | "toggle"
  | "child_page";

export interface Block {
  id: string;
  type: BlockType;
  text?: string;
  children?: Block[];
  listKind?: "bullet" | "numbered";
  checked?: boolean;
  language?: string;
  src?: string;
  links?: string[];
}

export interface NoteDoc {
  id: string;
  title: string;
  created: string;
  updated: string;
  url: string;
  blocks: Block[];
}

/** Chunk with source mapping */
export interface Chunk {
  id: string;                 // stable chunk id
  text: string;               // markdown
  tokenEstimate: number;
  blockIds: string[];         // unique Notion block IDs contributing content
}

/** ===== Helpers ===== */
const textOf = (arr: RichTextItemResponse[] = []): string =>
  arr.map((r) => r.plain_text).join("");

const linksOf = (arr: RichTextItemResponse[] = []): string[] =>
  arr.map((r) => r.href).filter((u): u is string => Boolean(u));

function isPageObjectResponse(p: any): p is PageObjectResponse {
  return p && typeof p === "object" && "object" in p && "id" in p;
}

function titleFromPage(page: PageObjectResponse): string {
  const props = page.properties ?? {};
  const direct = (props as any).title;
  if (direct?.type === "title") {
    return (direct.title as RichTextItemResponse[]).map((t) => t.plain_text).join("") || "Untitled";
  }
  for (const key of Object.keys(props)) {
    const prop: any = (props as any)[key];
    if (prop?.type === "title") {
      return (prop.title as RichTextItemResponse[]).map((t) => t.plain_text).join("") || "Untitled";
    }
  }
  return "Untitled";
}

/** ===== Notion → NoteDoc ===== */
async function notionBlockToBlock(b: BlockObjectResponse): Promise<Block | null> {
  const node: Block = { id: b.id, type: "paragraph" };

  switch (b.type) {
    case "heading_1": {
      node.type = "heading_1";
      const d = b.heading_1;
      node.text = textOf(d.rich_text);
      node.links = linksOf(d.rich_text);
      break;
    }
    case "heading_2": {
      node.type = "heading_2";
      const d = b.heading_2;
      node.text = textOf(d.rich_text);
      node.links = linksOf(d.rich_text);
      break;
    }
    case "heading_3": {
      node.type = "heading_3";
      const d = b.heading_3;
      node.text = textOf(d.rich_text);
      node.links = linksOf(d.rich_text);
      break;
    }
    case "paragraph": {
      node.type = "paragraph";
      const d = b.paragraph;
      node.text = textOf(d.rich_text);
      node.links = linksOf(d.rich_text);
      break;
    }
    case "quote": {
      node.type = "quote";
      const d = b.quote;
      node.text = textOf(d.rich_text);
      node.links = linksOf(d.rich_text);
      break;
    }
    case "callout": {
      node.type = "callout";
      const d = b.callout;
      node.text = textOf(d.rich_text);
      node.links = linksOf(d.rich_text);
      break;
    }
    case "bulleted_list_item": {
      const d = b.bulleted_list_item;
      node.type = "list_item";
      node.listKind = "bullet";
      node.text = textOf(d.rich_text);
      node.links = linksOf(d.rich_text);
      break;
    }
    case "numbered_list_item": {
      const d = b.numbered_list_item;
      node.type = "list_item";
      node.listKind = "numbered";
      node.text = textOf(d.rich_text);
      node.links = linksOf(d.rich_text);
      break;
    }
    case "to_do": {
      const d = b.to_do;
      node.type = "todo";
      node.text = textOf(d.rich_text);
      node.links = linksOf(d.rich_text);
      node.checked = Boolean(d.checked);
      break;
    }
    case "toggle": {
      node.type = "toggle";
      const d = b.toggle;
      node.text = textOf(d.rich_text);
      node.links = linksOf(d.rich_text);
      break;
    }
    case "code": {
      node.type = "code";
      const d = b.code;
      node.text = textOf(d.rich_text);
      node.language = d.language || "plain";
      break;
    }
    case "equation": {
      node.type = "equation";
      node.text = b.equation.expression;
      break;
    }
    case "divider": {
      node.type = "divider";
      break;
    }
    case "image": {
      node.type = "image";
      const d = b.image;
      node.src = d.type === "external" ? d.external.url : d.file.url;
      break;
    }
    case "child_page": {
      node.type = "child_page";
      node.text = b.child_page.title || "Untitled";
      break;
    }
    default:
      return null;
  }

  if (b.has_children) {
    const kids = await listAllChildren(b.id);
    const childNodes: Block[] = [];
    for (const k of kids) {
      const child = await notionBlockToBlock(k);
      if (child) childNodes.push(child);
    }
    if (childNodes.length) node.children = childNodes;
  }

  if (node.links && node.links.length === 0) delete node.links;
  return node;
}

/**
 * Convert a Notion page into a structured NoteDoc with all blocks and metadata
 * Fetches the page content, converts all blocks to our internal format, and builds the complete document
 * @param pageId - The Notion page ID to convert
 * @returns Complete NoteDoc with metadata and block content
 * @throws Error if the page can't be fetched or has unexpected structure
 */
export async function pageToNoteDoc(pageId: string): Promise<NoteDoc> {
  const page = await getPageMeta(pageId);
  if (!isPageObjectResponse(page)) {
    throw new Error("Unexpected Notion page shape");
  }

  const top = await listAllChildren(pageId);
  const blocks: Block[] = [];

  for (const b of top) {
    const blk = await notionBlockToBlock(b);
    if (blk) blocks.push(blk);
  }

  return {
    id: page.id,
    title: titleFromPage(page),
    created: page.created_time,
    updated: page.last_edited_time,
    url: page.url,
    blocks,
  };
}

/** ===== NoteDoc → Markdown (with source mapping) =====
 * We render to markdown lines paired with their source Notion block IDs.
 * This lets us chunk later and keep per-chunk block provenance.
 */
export interface MdSegment {
  blockId: string;
  text: string; // one or more lines of markdown for this block
  isNaturalBreak: boolean; // true for headings or top-level bullet list items
}

/**
 * Convert a single Block to markdown text with proper formatting
 * Handles all block types including nested content with indentation
 * @param node - The block to convert to markdown
 * @param depth - Indentation level for nested blocks (default: 0)
 * @returns Markdown representation of the block
 */
export function blockToMarkdown(node: Block, depth = 0): string {
  const indent = "  ".repeat(depth);
  switch (node.type) {
    case "heading_1":
      return `# ${node.text ?? ""}\n`;
    case "heading_2":
      return `## ${node.text ?? ""}\n`;
    case "heading_3":
      return `### ${node.text ?? ""}\n`;
    case "paragraph":
      return `${node.text ?? ""}\n`;
    case "quote":
      return `> ${node.text ?? ""}\n`;
    case "callout":
      return `> ${node.text ?? ""}\n`;
    case "list_item": {
      const bullet = node.listKind === "numbered" ? "1." : "-";
      return `${indent}${bullet} ${node.text ?? ""}\n`;
    }
    case "todo":
      return `${indent}- [${node.checked ? "x" : " "}] ${node.text ?? ""}\n`;
    case "toggle":
      return `${indent}- ${node.text ?? ""}\n`;
    case "code":
      return `\`\`\`${node.language || ""}\n${node.text ?? ""}\n\`\`\`\n`;
    case "equation":
      return `$$${node.text ?? ""}$$\n`;
    case "divider":
      return `\n---\n`;
    case "image":
      return node.src ? `![](${node.src})\n` : "";
    case "child_page":
      return `#### ${node.text ?? "Untitled"}\n`;
    default:
      return "";
  }
}

/**
 * Convert a complete NoteDoc to markdown segments with source tracking
 * Each segment preserves the original block ID for traceability
 * Useful for chunking while maintaining source provenance
 * @param doc - The NoteDoc to convert
 * @returns Array of markdown segments with block IDs and break indicators
 */
export function noteDocToMarkdownSegments(doc: NoteDoc): MdSegment[] {
  const segs: MdSegment[] = [];

  const emit = (blockId: string, text: string, isBreak = false) => {
    if (text.trim().length) segs.push({ blockId, text, isNaturalBreak: isBreak });
  };

  const walk = (node: Block, depth = 0) => {
    const text = blockToMarkdown(node, depth);
    const isHeading = node.type === "heading_1" || node.type === "heading_2" || node.type === "heading_3";
    const isTopLevelBullet = depth === 0 && node.type === "list_item" && node.listKind !== "numbered";
    const isBreak = depth === 0 && (isHeading || isTopLevelBullet);
    emit(node.id, text, isBreak);

    if (node.children?.length) {
      for (const c of node.children) {
        // Increase depth for nested lists/toggles; otherwise same depth
        const nextDepth =
          node.type === "list_item" || node.type === "toggle" ? depth + 1 : depth;
        walk(c, nextDepth);
      }
    }
  };

  for (const n of doc.blocks) walk(n, 0);
  return segs;
}

/** ===== Chunking =====
 * Token estimate heuristic: ~chars / 4 (OpenAI/GPT-ish).
 * Target chunk size ~900 tokens, soft range 800–1000.
 * We prefer to break at headings or bullet-list boundaries when possible.
 */
const estimateTokens = (s: string): number => Math.max(1, Math.round(s.length / 4));

/**
 * Configuration options for chunking markdown segments
 */
export interface ChunkOptions {
  /** Target chunk size in tokens (default: 900) */
  targetTokens?: number;
  /** Minimum tokens before considering a break (default: 800) */
  minTokens?: number;
  /** Hard maximum tokens per chunk (default: 1000) */
  maxTokens?: number;
}

/**
 * Split markdown segments into optimally-sized chunks for AI processing
 * Intelligently breaks at natural boundaries like headings while respecting token limits
 * Each chunk tracks which source blocks contributed to it
 * @param segs - Array of markdown segments with source tracking
 * @param opts - Chunking configuration options
 * @returns Array of chunks ready for AI processing
 */
export function segmentsToChunks(
  segs: MdSegment[],
  opts: ChunkOptions = {}
): Chunk[] {
  const target = opts.targetTokens ?? 900;
  const minT = opts.minTokens ?? 800;
  const maxT = opts.maxTokens ?? 1000;

  const chunks: Chunk[] = [];
  let buf = "";
  let bufTokens = 0;
  let blockSet = new Set<string>();
  let seq = 1;

  const flush = () => {
    if (!buf.trim()) return;
    chunks.push({
      id: `chunk_${String(seq++).padStart(3, "0")}`,
      text: buf.trim() + "\n",
      tokenEstimate: estimateTokens(buf),
      blockIds: Array.from(blockSet),
    });
    buf = "";
    bufTokens = 0;
    blockSet = new Set();
  };

  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (!s) continue;
    const segTokens = estimateTokens(s.text);

    const would = bufTokens + segTokens;

    // If we exceed the hard cap, flush first.
    if (would > maxT && bufTokens > 0) {
      flush();
    }

    // Prefer to break at natural boundaries once we passed minTokens.
    if (bufTokens >= minT && s.isNaturalBreak && bufTokens > 0) {
      flush();
    }

    // Append segment
    buf += s.text;
    bufTokens += estimateTokens(s.text);
    blockSet.add(s.blockId);

    // If we've reached target and next is a natural break, flush now.
    const next = segs[i + 1];
    if (bufTokens >= target && next?.isNaturalBreak) {
      flush();
    }
  }

  flush();
  return chunks;
}

/**
 * One-stop function to convert a Notion page to markdown and chunks with full source tracking
 * Handles the entire pipeline: fetch → parse → segment → chunk in one call
 * Perfect for quick processing or when you need both markdown and structured chunks
 * @param pageId - The Notion page ID to process
 * @param options - Optional chunking configuration
 * @returns Object with the original doc, full markdown, and processed chunks
 */
export async function pageToMarkdownAndChunks(pageId: string, options?: ChunkOptions) {
  const doc = await pageToNoteDoc(pageId);
  const segs = noteDocToMarkdownSegments(doc);
  const markdown = segs.map(s => s.text).join("");
  const chunks = segmentsToChunks(segs, options);
  return { doc, markdown, chunks };
}
