import { config } from "dotenv";
config({ path: ".env.local" });
import OpenAI from "openai";
import { isBeginnerExplainer, isBlogPost, isTechnicalDoc, type BeginnerExplainer, type BlogPost, type TechnicalDoc } from "../pipeline";
import { extractKeywords, normalizeText } from "../utils/text_metrics";

let cachedOpenAI: OpenAI | null = null;
function getOpenAI(): OpenAI | null {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return null;
  if (!cachedOpenAI) cachedOpenAI = new OpenAI({ apiKey: key });
  return cachedOpenAI;
}

function localEmbed(text: string, dim = 256): number[] {
  const vec = new Array<number>(dim).fill(0);
  const normalized = normalizeText((text ?? "").slice(0, 250_000));
  const tokens = normalized.split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    let h = 2166136261;
    for (let i = 0; i < tok.length; i++) {
      h ^= tok.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = Math.abs(h) % dim;
    const current = vec[idx] ?? 0;
    vec[idx] = current + 1;
  }
  // L2 normalize
  let sumSq = 0;
  for (const v of vec) sumSq += v * v;
  const norm = Math.sqrt(sumSq) || 1;
  for (let i = 0; i < dim; i++) {
    const value = vec[i] ?? 0;
    vec[i] = value / norm;
  }
  return vec;
}

export function embeddingBackend(): "openai" | "local" {
  return getOpenAI() ? "openai" : "local";
}

export async function embed(text: string): Promise<number[]> {
  const input = (text ?? "").slice(0, 250_000); // safety cap
  const client = getOpenAI();
  if (client) {
    try {
      const resp = await client.embeddings.create({ model: "text-embedding-3-small", input });
      const first = resp.data?.[0];
      if (first?.embedding) return first.embedding as number[];
    } catch {
      // fall through to local
    }
  }
  return localEmbed(input);
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    na += av * av;
    nb += bv * bv;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom ? dot / denom : 0;
}

export function extractHeadings(md: string): string[] {
  const out: string[] = [];
  const regex = /^#{1,6}\s+(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(md)) !== null) {
    const group = m[1] ?? "";
    if (group) out.push(normalizeText(group));
  }
  return out;
}

export function f1Score(pred: Set<string>, gold: Set<string>): { precision: number; recall: number; f1: number } {
  const tp = Array.from(pred).filter((x) => gold.has(x)).length;
  const precision = pred.size === 0 ? 0 : tp / pred.size;
  const recall = gold.size === 0 ? 0 : tp / gold.size;
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { precision, recall, f1 };
}

export function renderTechnicalMd(doc: TechnicalDoc): string {
  const lines: string[] = [];
  lines.push(`# ${doc.title}`);
  lines.push("");
  lines.push(doc.overview);
  lines.push("");
  for (const s of doc.sections) {
    lines.push(`## ${s.heading}`);
    lines.push(s.bodyMd);
    lines.push("");
  }
  if (doc.keyTakeaways?.length) {
    lines.push("## Key Takeaways");
    for (const k of doc.keyTakeaways) lines.push(`- ${k}`);
  }
  return lines.join("\n");
}

export function renderExplainerMd(doc: BeginnerExplainer): string {
  const lines: string[] = [];
  lines.push(`# ${doc.title}`);
  lines.push("");
  lines.push(doc.analogyIntro);
  lines.push("");
  for (const c of doc.concepts) {
    lines.push(`## ${c.question}`);
    lines.push(c.plainAnswer);
    if (c.miniExample) lines.push(c.miniExample);
    lines.push("");
  }
  if (doc.stepByStep?.length) {
    lines.push("## Step-by-Step");
    for (const s of doc.stepByStep) lines.push(`- ${s}`);
  }
  if (doc.pitfalls?.length) {
    lines.push("## Pitfalls");
    for (const p of doc.pitfalls) lines.push(`- ${p}`);
  }
  if (doc.checks?.length) {
    lines.push("## Checks");
    for (const c of doc.checks) lines.push(`- ${c}`);
  }
  if (doc.quickRecap) {
    lines.push("## Quick Recap");
    lines.push(doc.quickRecap);
  }
  return lines.join("\n");
}

export function renderBlogMd(doc: BlogPost): string {
  const lines: string[] = [];
  lines.push(`# ${doc.title}`);
  lines.push("");
  if (doc.heroHook) lines.push(doc.heroHook, "");
  lines.push(doc.bodyMd);
  lines.push("");
  if (doc.insights?.length) {
    lines.push("## Insights");
    for (const i of doc.insights) lines.push(`- ${i}`);
  }
  return lines.join("\n");
}

export function renderAnyToMarkdown(obj: unknown): string {
  if (obj && typeof obj === "object" && "__passthroughMarkdown" in (obj as Record<string, unknown>)) {
    const md = (obj as { __passthroughMarkdown?: unknown }).__passthroughMarkdown;
    if (typeof md === "string") return md;
  }
  if (isTechnicalDoc(obj)) return renderTechnicalMd(obj);
  if (isBeginnerExplainer(obj)) return renderExplainerMd(obj);
  if (isBlogPost(obj)) return renderBlogMd(obj);
  return "";
}

export function hybridBlogF1(goldMd: string, genMd: string): { basis: "headings" | "keywords"; f1: number; precision: number; recall: number } {
  const goldHeadings = new Set(extractHeadings(goldMd));
  const genHeadings = new Set(extractHeadings(genMd));
  if (goldHeadings.size > 0) {
    const { f1, precision, recall } = f1Score(genHeadings, goldHeadings);
    return { basis: "headings", f1, precision, recall };
  }
  const goldKw = new Set(extractKeywords(goldMd));
  const genKw = new Set(extractKeywords(genMd));
  const { f1, precision, recall } = f1Score(genKw, goldKw);
  return { basis: "keywords", f1, precision, recall };
}

export { extractKeywords };

