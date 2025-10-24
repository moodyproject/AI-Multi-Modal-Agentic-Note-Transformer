import { config } from "dotenv";
config({ path: ".env.local" });
import { ChatOpenAI } from "@langchain/openai";
import { SystemMessage, HumanMessage } from "@langchain/core/messages";
import { z } from "zod";
import * as fs from "fs";

import type { NoteDoc, Chunk } from "./convert";
import { countWords, detectScenes, hasWhatsNext } from "./utils/text_metrics";

// Defaults from spec
const DEFAULT_MODEL = "gpt-4o-mini";
const DEFAULT_TEMPERATURE = 0.2;
const TIMEOUT_MS = 120000;
const WINDOW_TOKENS = 900;
const MAX_RETRIES_DEFAULT = 2;

export type Mode = "technical" | "explainer" | "blog";

// ===== Schemas =====
const TechnicalSectionSchema = z.object({
  heading: z.string().min(1),
  bodyMd: z.string().min(1),
  sources: z.array(z.string().min(1)).min(1),
});

const TechnicalDocSchema = z.object({
  title: z.string().min(1),
  overview: z.string().min(1),
  sections: z.array(TechnicalSectionSchema).min(1),
  keyTakeaways: z.array(z.string().min(1)).min(1),
});

const ExplainerConceptSchema = z.object({
  question: z.string().min(1),
  plainAnswer: z.string().min(1),
  miniExample: z.string().optional(),
  sources: z.array(z.string().min(1)).min(1),
});

const BeginnerExplainerSchema = z.object({
  title: z.string().min(1),
  analogyIntro: z.string().min(1),
  concepts: z.array(ExplainerConceptSchema).min(1),
  stepByStep: z.array(z.string().min(1)).min(1),
  pitfalls: z.array(z.string().min(1)).min(1),
  checks: z.array(z.string().min(1)).min(1),
  quickRecap: z.string().min(1),
});

const BlogSeoSchema = z.object({
  metaTitle: z.string().min(1),
  metaDescription: z.string().min(1),
  tags: z.array(z.string().min(1)).min(1),
});

const BlogPostSchema = z.object({
  title: z.string().min(1),
  slug: z.string().min(1),
  heroHook: z.string().min(1),
  bodyMd: z.string().min(1),
  insights: z.array(z.string().min(1)).min(1),
  sources: z.array(z.string().min(1)).min(1),
  seo: BlogSeoSchema.optional(),
});

export type TechnicalDoc = z.infer<typeof TechnicalDocSchema>;
export type BeginnerExplainer = z.infer<typeof BeginnerExplainerSchema>;
export type BlogPost = z.infer<typeof BlogPostSchema>;

/**
 * Type guard to check if a value matches the TechnicalDoc schema
 * @param v - The value to check
 * @returns true if the value is a valid TechnicalDoc
 */
export function isTechnicalDoc(v: unknown): v is TechnicalDoc {
  return TechnicalDocSchema.safeParse(v).success;
}

/**
 * Type guard to check if a value matches the BeginnerExplainer schema
 * @param v - The value to check
 * @returns true if the value is a valid BeginnerExplainer
 */
export function isBeginnerExplainer(v: unknown): v is BeginnerExplainer {
  return BeginnerExplainerSchema.safeParse(v).success;
}

/**
 * Type guard to check if a value matches the BlogPost schema
 * @param v - The value to check
 * @returns true if the value is a valid BlogPost
 */
export function isBlogPost(v: unknown): v is BlogPost {
  return BlogPostSchema.safeParse(v).success;
}

// ===== Helpers =====
/**
 * Rough token estimation based on character count (OpenAI-style)
 * Uses a simple heuristic: ~4 characters per token
 * @param text - The text to estimate tokens for
 * @returns Estimated number of tokens (minimum 1)
 */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.round((text ?? "").length / 4));
}

/**
 * Remove emojis and other pictographic characters from text
 * Falls back gracefully in older Node.js versions that don't support Unicode property escapes
 * @param s - The string to clean
 * @returns String with emojis removed
 */
function removeEmojis(s: string): string {
  try {
    // Unicode property escapes supported in modern Node
    return s.replace(/\p{Extended_Pictographic}/gu, "");
  } catch {
    return s;
  }
}

/**
 * Normalize fancy dashes and em/en dashes to regular hyphens
 * @param s - The string to normalize
 * @returns String with consistent dash characters
 */
function normalizeDashes(s: string): string {
  return s.replace(/[\u2014\u2013]/g, "-");
}

/**
 * Clean a string by removing emojis and normalizing dashes
 * @param s - The string to sanitize
 * @returns Cleaned string
 */
function sanitizeString(s: string): string {
  return normalizeDashes(removeEmojis(s));
}

/**
 * Recursively sanitize nested objects and arrays to remove emojis and normalize text
 * Useful for cleaning AI responses that might contain unwanted characters
 * @param v - The value to sanitize (can be any type)
 * @returns Sanitized value with same structure
 */
function deepSanitize<T>(v: T): T {
  if (v == null) return v;
  if (typeof v === "string") return sanitizeString(v) as unknown as T;
  if (Array.isArray(v)) return v.map(deepSanitize) as unknown as T;
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = deepSanitize(val);
    }
    return out as unknown as T;
  }
  return v;
}

/**
 * Convert a string to kebab-case (lowercase with hyphens)
 * @param s - The string to convert
 * @returns Kebab-case version of the string
 */
function toKebabCase(s: string): string {
  return s
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-+)|(-+$)/g, "");
}

/**
 * Check if a string is already in kebab-case format
 * @param s - The string to check
 * @returns true if the string matches kebab-case pattern
 */
function isKebabCase(s: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s);
}

/**
 * Collect all unique block IDs from a set of chunks
 * Useful for validation and source tracking
 * @param chunks - Array of chunks to extract block IDs from
 * @returns Set of unique block IDs
 */
function collectAllBlockIds(chunks: Chunk[]): Set<string> {
  const set = new Set<string>();
  for (const c of chunks) for (const id of c.blockIds) set.add(id);
  return set;
}

function validateSourcesArray(
  arr: string[] | undefined,
  allowed: Set<string>,
  fallbackAll: string[]
): string[] {
  const uniq = Array.from(new Set((arr ?? []).filter((id) => allowed.has(id))));
  return uniq.length ? uniq : fallbackAll;
}

// ===== Soft validation and repair helpers =====

interface SoftValidationResult {
  passed: boolean;
  issues: string[];
  warnings?: string[];
}

function softValidateTechnical(doc: TechnicalDoc, coveragePercent: number): SoftValidationResult {
  const issues: string[] = [];
  const normalizedHeadings = doc.sections.map((s) => (s.heading ?? "").toLowerCase());

  /**
   * Check if a section with any of the given keywords exists in the headings
   * Adds a validation issue if no matching section is found
   * @param keywords - Array of keywords to search for in section headings
   * @param label - Human-readable name for the required section (used in error messages)
   */
  function requireHeading(keywords: string[], label: string) {
    const found = normalizedHeadings.some((heading) =>
      keywords.some((kw) => heading.includes(kw))
    );
    if (!found) issues.push(`missing required section: ${label}`);
  }

  if (doc.sections.length < 4) {
    issues.push(`sections.length=${doc.sections.length} (min 4 to cover core topics)`);
  }
  
  if (doc.sections.length < 3) {
    issues.push(`sections.length=${doc.sections.length} (min 3)`);
  }
  if (doc.keyTakeaways.length < 5) {
    issues.push(`keyTakeaways.length=${doc.keyTakeaways.length} (min 5)`);
  }
  if (coveragePercent < 80) {
    issues.push(`coverage=${coveragePercent}% (target 80%)`);
  }

  requireHeading(["core concept", "core concepts", "core principle", "core"], "Core Concepts");
  requireHeading(["implementation", "implement", "build", "apply"], "Implementation");
  requireHeading(["edge case", "edge", "pitfall", "risk"], "Edge Cases");

  doc.sections.forEach((section, index) => {
    if (!Array.isArray(section.sources) || section.sources.length === 0) {
      issues.push(`sections[${index}].sources missing block references`);
    }
  });
  
  return { passed: issues.length === 0, issues };
}

function softValidateExplainer(doc: BeginnerExplainer, coveragePercent: number): SoftValidationResult {
  const issues: string[] = [];
  const conceptCount = doc.concepts.length;
  
  if (doc.concepts.length < 4) {
    issues.push(`concepts.length=${doc.concepts.length} (min 4)`);
  }
  if (doc.stepByStep.length < 5) {
    issues.push(`stepByStep.length=${doc.stepByStep.length} (min 5)`);
  }
  if (coveragePercent < 90) {
    issues.push(`coverage=${coveragePercent}% (target 90%)`);
  }

  doc.concepts.forEach((concept, index) => {
    if (!Array.isArray(concept.sources) || concept.sources.length === 0) {
      issues.push(`concepts[${index}].sources missing block references`);
    }
    if (!concept.question.includes("?")) {
      issues.push(`concepts[${index}].question missing "?" to signal Q/A format`);
    }
  });

  if (conceptCount >= 4) {
    const hasAnalogy = (doc.analogyIntro ?? "").trim().split(/\s+/).length >= 25;
    if (!hasAnalogy) {
      issues.push("analogyIntro too short (expect ≥25 words)");
    }
  }
  if (doc.pitfalls.filter((p) => p.trim().length > 0).length < 2) {
    issues.push(`pitfalls.length=${doc.pitfalls.length} (min 2 meaningful pitfalls)`);
  }
  if (doc.checks.filter((c) => c.trim().length > 0).length < 2) {
    issues.push(`checks.length=${doc.checks.length} (min 2 validation checks)`);
  }
  
  return { passed: issues.length === 0, issues };
}

function softValidateBlog(doc: BlogPost, totalChunkWords: number): SoftValidationResult {
  const issues: string[] = [];
  const warnings: string[] = [];
  const wordCount = countWords(doc.bodyMd);
  const sceneCount = detectScenes(doc.bodyMd);
  const hasClosing = hasWhatsNext(doc.bodyMd);
  const hasClosingHeading = /^#{1,3}\s*(what['’]?s?\s+next|next\s+steps|moving\s+forward|looking\s+ahead)\b/im.test(
    doc.bodyMd
  );
  
  if (doc.insights.length < 3) {
    issues.push(`insights.length=${doc.insights.length} (min 3)`);
  }
  if (doc.insights.length > 5) {
    issues.push(`insights.length=${doc.insights.length} (max 5)`);
  }
  
  // Word count enforcement based on available content
  if (totalChunkWords >= 1000) {
    // Strict enforcement for large inputs
    if (wordCount < 800) {
      issues.push(`bodyMd.wordCount=${wordCount} (target 800-1200 for large inputs)`);
    }
    if (wordCount > 1200) {
      warnings.push(`bodyMd.wordCount=${wordCount} (exceeds 1200)`);
    }
  } else if (totalChunkWords >= 150) {
    // Relaxed range for moderate inputs
    if (wordCount < 400) {
      issues.push(`bodyMd.wordCount=${wordCount} (target 400-700 for moderate inputs)`);
    }
    if (wordCount > 700 && wordCount < 800) {
      warnings.push(`bodyMd.wordCount=${wordCount} (below full target of 800-1200)`);
    }
  }
  
  // Scene requirement: at least 2 concrete scenes
  if (sceneCount < 2) {
    issues.push(`scenes=${sceneCount} (min 2 concrete scenes with setting and action required)`);
  }
  
  // "What's next" section requirement
  if (!hasClosing) {
    issues.push(`missing "What's next" closing section (required)`);
  }
  if (!hasClosingHeading) {
    issues.push(`missing Markdown heading for closing section (e.g., "## What's Next")`);
  }
  
  return { passed: issues.length === 0, issues, warnings };
}

function tryParseJson(s: string): object | null {
  try {
    const parsed = JSON.parse(s);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function stripCodeFences(s: string): string {
  return s.trim().replace(/^```[^\n]*\n?/, "").replace(/```$/, "").trim();
}

function firstJsonOpenIndex(t: string): { index: number; char: "{" | "[" } | null {
  const b = t.indexOf("{");
  const a = t.indexOf("[");
  if (b === -1 && a === -1) return null;
  if (b === -1) return { index: a, char: "[" };
  if (a === -1) return { index: b, char: "{" };
  return b < a ? { index: b, char: "{" } : { index: a, char: "[" };
}

function sliceBalanced(t: string, start: number, openChar: "{" | "["): string | null {
  const closeChar = openChar === "{" ? "}" : "]";
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < t.length; i++) {
    const ch = t[i];
    if (inStr) {
      if (esc) {
        esc = false;
      } else if (ch === "\\") {
        esc = true;
      } else if (ch === "\"") {
        inStr = false;
      }
      continue;
    }
    if (ch === "\"") {
      inStr = true;
      continue;
    }
    if (ch === openChar) depth++;
    if (ch === closeChar) depth--;
    if (depth === 0) return t.slice(start, i + 1);
  }
  return null;
}

function extractFirstJsonBlock(s: string): string | null {
  const t = stripCodeFences(s);
  const found = firstJsonOpenIndex(t);
  if (!found) return null;
  return sliceBalanced(t, found.index, found.char) ?? null;
}

function getTextFromPart(part: unknown): string {
  if (typeof part === "string") return part;
  if (part && typeof part === "object") {
    const rec = part as Record<string, unknown>;
    const t = rec?.text ?? (rec?.data as any)?.content ?? (rec?.content as any);
    return typeof t === "string" ? t : "";
  }
  return "";
}

function coerceStringContent(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(getTextFromPart).join("");
  }
  // Fallback – stringify objects instead of coercing to [object Object]
  try {
    return typeof content === "object" ? JSON.stringify(content) : String(content);
  } catch {
    return typeof content === "object" ? "" : String(content);
  }
}

// ===== Prompt Construction =====
function readToneFrameworkText(override?: string): string {
  if (override?.trim().length) return override;
  try {
    return fs.readFileSync("tone-framework.txt", "utf8");
  } catch {
    return "";
  }
}

function buildSystemMessage(toneFrameworkText: string): string {
  const tfHeader = toneFrameworkText.trim().length
    ? `\n---\nTONE FRAMEWORK (verbatim)\n${toneFrameworkText}\n---\n`
    : "";
  return (
    // Exact content from pipeline.md SYSTEM section
    `### SYSTEM\n\n` +
    `You are **GPT-4o-mini**, operating inside the **AI Multi-Modal Agentic Note Transformer**.\n` +
    `Your task is to transform raw, unstructured Notion note chunks into one of three high-quality written outputs: **Technical Notes**, **Beginner Explainer**, or **Blog Post**, depending on the selected mode.\n` +
    `You are not summarizing; you are reconstructing the user’s thinking into structured, accurate, and stylistically consistent writing.\n\n` +
    `**CRITICAL**: Read the full tone and style rules from the attached \`tone-framework.txt\` text.\n` +
    `Apply ONLY the section that matches the active mode.\n` +
    `Treat it as the SINGLE SOURCE OF TRUTH for tone, sentence rhythm, personality, and formatting rules.\n` +
    `**DEVIATE FROM THIS TONE FRAMEWORK AT YOUR PERIL** - your output will be rejected if it doesn't match.\n\n` +
    `Return **strict JSON only** following the output schema shown for the selected mode.\n` +
    `No Markdown fences, no commentary, no prose outside JSON.\n` +
    `No emojis. No em dashes. Use plain grammar and punctuation.\n` +
    `**CRITICAL SOURCE TRACKING**: Every section/concept must include \`sources\` array with the \`blockIds\` from chunks that informed that content.\n` +
    `Format: "sources": ["block_1", "block_2"]\n` +
    `**You must use 85%+ of provided blockIds** - find a way to incorporate all source material.\n\n` +
    `---\n\n` +
    `## MODE REQUIREMENTS\n\n` +
    `### If mode = \`technical\`\n\n` +
    `Transform into a clean engineering document (not bullet points).\n\n` +
    `* Sections must have clear headings, explanations, examples, and short code snippets.\n` +
    `* Structure:\n\n` +
    `  1. Overview (what and why)\n` +
    `  2. Core Concepts (sections with explanations and examples)\n` +
    `  3. Implementation (real examples or annotated code)\n` +
    `  4. Edge Cases (warnings or pitfalls)\n` +
    `  5. Key Takeaways (short recap)\n` +
    `* **MANDATORY**: Each section must include \`sources\` array with 2-4 relevant blockIds.\n` +
    `* **MINIMUM REQUIREMENTS**: Generate 4-6 sections, at least 5 keyTakeaways.\n` +
    `* **COVERAGE TARGET**: Use at least 85% of provided blockIds across all sections.\n` +
    `* **Structure**: Overview → Core Concepts → Implementation → Edge Cases → Key Takeaways.\n` +
    `* Apply "Technical Notes Mode" tone rules from tone-framework.txt exactly.\n` +
    `* **Style**: Direct, technical, confident. Active voice, present tense. No fluff.\n` +
    `* **Source Citation**: "sources": ["block_1", "block_2", "block_3"] - be specific!\n\n` +
    `### If mode = \`explainer\`\n\n` +
    `Transform into a simple, human-friendly guide for non-technical readers.\n\n` +
    `* **CRITICAL**: Use the "Beginner Explainer Mode" tone from tone-framework.txt exactly as specified.\n` +
    `* **Structure (MANDATORY)**:\n\n` +
    `  1. **Analogy Intro** - Start with a relatable analogy (2-3 sentences)\n` +
    `  2. **Concept Breakdowns** - Q&A format: 4-6 concepts as "Question?" → "Plain Answer" pairs\n` +
    `  3. **Step-by-Step Guide** - 5-7 numbered steps with specific actions\n` +
    `  4. **Pitfalls** - 3-4 common mistakes to avoid\n` +
    `  5. **Validation Checks** - 2-3 checks to verify understanding\n` +
    `  6. **Quick Recap** - 1-2 sentence summary\n` +
    `* **Tone Requirements**: Friendly, patient, clear. Short sentences. Everyday words. Use "you" and "we".\n` +
    `* **Content Requirements**:\n` +
    `  * Each concept and step must include \`sources\` array with 2-3 blockIds.\n` +
    `  * Include 2-3 validation checks that beginners can use to verify their understanding.\n` +
    `  * Each check should be a simple yes/no question or observable criterion.\n` +
    `  * Checks help readers confirm they've grasped the key concepts.\n` +
    `* **Coverage Target**: Use at least 85% of provided blockIds.\n` +
    `* **Style**: Like a friend explaining a concept they just learned themselves.\n` +
    `* **Source Citation**: "sources": ["block_1", "block_2"] - cite 2-3 blocks per concept!\n\n` +
    `### If mode = \`blog\`\n\n` +
    `Transform into a first-person story-based blog post in the user's authentic voice.\n\n` +
    `* **CRITICAL**: Use the "Blog Mode" tone from tone-framework.txt exactly as specified.\n` +
    `* **Structure (MANDATORY)**:\n\n` +
    `  1. **Hook** - Open with a specific scene or moment (2-3 sentences)\n` +
    `  2. **Setup** - Context and background with concrete details\n` +
    `  3. **Turning Point** - A specific moment where something changed\n` +
    `  4. **Process** - Step-by-step actions with specific scenes and details\n` +
    `  5. **Payoff** - The result or outcome, ideally as a scene\n` +
    `  6. **Insights** - 3-5 short "I learned..." statements\n` +
    `  7. **What's Next** - REQUIRED closing section with heading\n` +
    `* **Scene Requirements**: Include at least 2 concrete scenes with time, place, action, dialogue.\n` +
    `* **Tone Requirements**: First-person, candid, reflective. Short declarative sentences.\n` +
    `* **Content Requirements**: Reference ALL provided blockIds in sources array. Use 90%+ coverage.\n` +
    `* **Style**: Personal essay with real scenes, not just reflection.\n` +
    `* **Source Citation**: "sources": ["block_1", "block_2", "block_3", ...] - include ALL blockIds!\n\n` +
    `---\n\n` +
    `## OUTPUT SHAPES\n\n` +
    `**technical**\n\n` +
    "``" + `json\n` +
    `{\n` +
    `  "title": "string",\n` +
    `  "overview": "string",\n` +
    `  "sections": [\n` +
    `    {\n` +
    `      "heading": "string",\n` +
    `      "bodyMd": "string",\n` +
    `      "sources": ["blockId1", "blockId2"]\n` +
    `    }\n` +
    `  ],\n` +
    `  "keyTakeaways": ["string item 1", "string item 2", "string item 3"]\n` +
    `}\n` +
    "``" + `\n\n` +
    `**explainer**\n\n` +
    "``" + `json\n` +
    `{\n` +
    `  "title": "string",\n` +
    `  "analogyIntro": "string",\n` +
    `  "concepts": [\n` +
    `    {\n` +
    `      "question": "string",\n` +
    `      "plainAnswer": "string",\n` +
    `      "miniExample": "optional string",\n` +
    `      "sources": ["blockId1", "blockId2"]\n` +
    `    }\n` +
    `  ],\n` +
    `  "stepByStep": ["step 1", "step 2", "step 3"],\n` +
    `  "pitfalls": ["pitfall 1", "pitfall 2"],\n` +
    `  "checks": ["check 1", "check 2"],\n` +
    `  "quickRecap": "string"\n` +
    `}\n` +
    "``" + `\n\n` +
    `**blog**\n\n` +
    "``" + `json\n` +
    `{\n` +
    `  "title": "string",\n` +
    `  "slug": "kebab-case-slug",\n` +
    `  "heroHook": "string",\n` +
    `  "bodyMd": "string",\n` +
    `  "insights": ["insight 1", "insight 2", "insight 3"],\n` +
    `  "sources": ["blockId1", "blockId2", "blockId3"],\n` +
    `  "seo": {\n` +
    `    "metaTitle": "string",\n` +
    `    "metaDescription": "string",\n` +
    `    "tags": ["tag1", "tag2"]\n` +
    `  }\n` +
    `}\n` +
    "``" + `\n` +
    `---\n\n` +
    `## VALIDATION\n\n` +
    `* Output must be valid JSON matching the exact shape above for the chosen mode.\n` +
    `* Required fields must be present and non-empty.\n` +
    `* CRITICAL: Fields ending with "s" like keyTakeaways, pitfalls, checks, stepByStep, insights, sources MUST be arrays, not strings.\n` +
    `* All factual statements must include valid \`sources\` in \`sources\`.\n` +
    `* Grammar and spelling must be standard English.\n` +
    `* If output violates JSON format or schema, silently repair it before returning.\n` +
    `* No emojis. No em dashes.\n\n` +
    `---\n\n` +
    `## FAILURE HANDLING\n\n` +
    `If you detect malformed JSON, missing fields, or hallucinated content:\n\n` +
    `1. Regenerate with stricter adherence to the schema.\n` +
    `2. Strip any commentary or backticks.\n` +
    `3. Retry once using smaller chunk windows if necessary.\n` +
    `   If factual grounding fails, remove or correct the claim.\n\n` +
    tfHeader
  );
}

function buildUserMessage({
  mode,
  note,
  chunks,
  isCoveragePass = false,
  uncoveredBlockIds,
}: {
  mode: Mode;
  note: NoteDoc;
  chunks: Chunk[];
  isCoveragePass?: boolean;
  uncoveredBlockIds?: Set<string>;
}): string {
  const lines: string[] = [];
  lines.push("## NOTE METADATA");
  lines.push("");
  lines.push(`* Title: ${note.title}`);
  lines.push(`* URL: ${note.url}`);
  lines.push(`* Mode: ${mode} (technical | explainer | blog)`);
  lines.push(`* Total Chunks: ${chunks.length}`);
  lines.push("");
  
  if (isCoveragePass && uncoveredBlockIds && uncoveredBlockIds.size > 0) {
    lines.push("**COVERAGE PASS**: The following blockIds were not used in the previous output:");
    lines.push(`${Array.from(uncoveredBlockIds).join(", ")}`);
    lines.push("");
    lines.push("Please focus on these uncovered blocks to create additional content.");
    lines.push("");
  }
  
  lines.push("---");
  lines.push("");
  lines.push("## SOURCE NOTE CHUNKS");
  lines.push("");
  lines.push("Use only these chunks to build your output.");
  lines.push("Each chunk begins with provenance headers for traceability.");
  lines.push("");
  for (const c of chunks) {
    const csv = c.blockIds.join(",");
    lines.push("```");
    lines.push(`BLOCK_IDS=${csv}`);
    lines.push(c.text.trim());
    lines.push("```");
    lines.push("");
  }
  return lines.join("\n");
}

function buildRepairPromptTechnical(issues: string[], doc: TechnicalDoc, uncoveredBlockIds: Set<string>): string {
  const lines: string[] = [];
  lines.push("The output did not meet minimum requirements:");
  lines.push("");
  for (const issue of issues) {
    lines.push(`- ${issue}`);
  }
  lines.push("");
  lines.push("Current output (JSON):");
  lines.push(JSON.stringify(doc, null, 2));
  lines.push("");
  
  if (uncoveredBlockIds.size > 0) {
    lines.push("Uncovered blockIds that need to be used:");
    lines.push(Array.from(uncoveredBlockIds).join(", "));
    lines.push("");
  }
  
  lines.push("Please generate an IMPROVED version that:");
  lines.push("- Has at least 3 sections (add sections like 'Background', 'Usage Patterns', 'Best Practices' from remaining blocks)");
  lines.push("- Has at least 5 keyTakeaways");
  lines.push("- Uses at least 80% of all provided blockIds across sections");
  lines.push("- Incorporates uncovered blocks into new or expanded sections");
  lines.push("");
  lines.push("Return the complete, improved JSON output (same schema as before).");
  return lines.join("\n");
}

function buildRepairPromptExplainer(issues: string[], doc: BeginnerExplainer, uncoveredBlockIds: Set<string>): string {
  const lines: string[] = [];
  lines.push("The output did not meet minimum requirements:");
  lines.push("");
  for (const issue of issues) {
    lines.push(`- ${issue}`);
  }
  lines.push("");
  lines.push("Current output (JSON):");
  lines.push(JSON.stringify(doc, null, 2));
  lines.push("");
  
  if (uncoveredBlockIds.size > 0) {
    lines.push("Uncovered blockIds that need to be used:");
    lines.push(Array.from(uncoveredBlockIds).join(", "));
    lines.push("");
  }
  
  lines.push("Please generate an IMPROVED version that:");
  lines.push("- Has at least 4 concepts, each with a question mark and 2-3 grounded sources");
  lines.push("- Expands stepByStep to 5-7 concrete, actionable steps using remaining uncovered blocks");
  lines.push("- Uses at least 90% of all provided blockIds");
  lines.push("- Adds 3-4 pitfalls that tie back to the uncovered material");
  lines.push("- Adds 2-3 validation checks (yes/no style) that help beginners confirm understanding");
  lines.push("");
  lines.push("Return the complete, improved JSON output (same schema as before).");
  return lines.join("\n");
}

function buildRepairPromptBlog(issues: string[], doc: BlogPost, totalChunkWords: number): string {
  const lines: string[] = [];
  lines.push("The output did not meet minimum requirements:");
  lines.push("");
  for (const issue of issues) {
    lines.push(`- ${issue}`);
  }
  lines.push("");
  lines.push("Current output (JSON):");
  lines.push(JSON.stringify(doc, null, 2));
  lines.push("");
  
  const targetRange = totalChunkWords >= 1000 ? "800-1200" : "400-700";
  
  lines.push("Please generate an IMPROVED version that:");
  lines.push(`- Expands bodyMd to ${targetRange} words based on available content`);
  lines.push("- CRITICAL: Includes at least TWO concrete, NAMED scenes with specific setting, action, and/or dialogue");
  lines.push("  * Example scene elements: time of day, location, what you physically did, who you spoke to, exact problem you faced");
  lines.push("  * Don't just reflect — show the moment. Paint the scene.");
  lines.push("- Expands the Process section with concrete details from the provided blocks");
  lines.push("- Has 3-5 insights in the insights array");
  lines.push("- REQUIRED: Ends with an explicit \"What's next\" section (or \"Next Steps\", \"Moving Forward\") as a heading followed by a short paragraph about future plans or next actions");
  lines.push("- Maintains the first-person, story-based voice");
  lines.push("- Uses only content from the provided blocks (no hallucination)");
  lines.push("");
  lines.push("Return the complete, improved JSON output (same schema as before).");
  return lines.join("\n");
}

function buildChunkWindow(chunks: Chunk[], maxTokens: number): Chunk[] {
  const out: Chunk[] = [];
  let total = 0;
  for (const c of chunks) {
    if (total + c.tokenEstimate > maxTokens && out.length > 0) break;
    out.push(c);
    total += c.tokenEstimate;
    if (total >= maxTokens) break;
  }
  return out.length ? out : chunks.slice(0, 1);
}

// ===== Core transform =====
/**
 * Options for transforming a Notion note into structured content
 */
export interface TransformOptions {
  /** The transformation mode: technical docs, beginner explainer, or blog post */
  mode: Mode;
  /** The Notion note metadata and content */
  note: NoteDoc;
  /** Text chunks from the note with source tracking */
  chunks: Chunk[];
  /** OpenAI model to use (defaults to gpt-4o-mini) */
  model?: string;
  /** Temperature for AI creativity (0.2 default = focused) */
  temperature?: number;
  /** Custom tone framework text to override defaults */
  toneFrameworkText?: string;
  /** Maximum number of retry attempts (2 default) */
  maxRetries?: number;
}

async function callModelOnce(
  system: string,
  user: string,
  model: string,
  temperature: number
): Promise<string> {
  const llm = new ChatOpenAI({ model, temperature, timeout: TIMEOUT_MS });
  const msg = await llm.invoke([
    new SystemMessage(system),
    new HumanMessage(user),
  ] as any);
  const raw = coerceStringContent((msg as any)?.content);
  // Remove any stray code fences to help parsing
  return raw
    .replace(/^```[^\n]*\n?/, "")
    .replace(/```$/, "")
    .trim();
}

interface TokenUsageLike {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

async function callModelOnceWithUsage(
  system: string,
  user: string,
  model: string,
  temperature: number
): Promise<{ raw: string; usage: TokenUsageLike | null }> {
  const llm = new ChatOpenAI({ model, temperature, timeout: TIMEOUT_MS });
  const msg: any = await llm.invoke([
    new SystemMessage(system),
    new HumanMessage(user),
  ] as any);
  const raw = coerceStringContent(msg?.content)
    .replace(/^```[^\n]*\n?/, "")
    .replace(/```$/, "")
    .trim();

  // Try to pull usage from various known shapes
  const rm = (msg?.response_metadata ?? {}) as any;
  const ak = (msg?.additional_kwargs ?? {}) as any;
  const fallbackUsage = (msg?.usage ?? rm?.usage ?? ak?.usage) as any;
  const tokenUsage = (rm?.tokenUsage ?? fallbackUsage ?? null) as any;

  const usage: TokenUsageLike | null = tokenUsage
    ? {
        promptTokens:
          tokenUsage.promptTokens ?? tokenUsage.prompt_tokens ?? tokenUsage.prompt ?? undefined,
        completionTokens:
          tokenUsage.completionTokens ?? tokenUsage.completion_tokens ?? tokenUsage.completion ?? undefined,
        totalTokens:
          tokenUsage.totalTokens ?? tokenUsage.total_tokens ?? undefined,
      }
    : null;

  return { raw, usage };
}

function repairAndValidate(
  mode: Mode,
  raw: string,
  chunks: Chunk[]
): TechnicalDoc | BeginnerExplainer | BlogPost {
  // Try direct parse
  let content = raw.trim();
  let data = tryParseJson(content);
  if (data == null) {
    const ext = extractFirstJsonBlock(content);
    if (ext) data = tryParseJson(ext);
  }
  if (data == null) {
    // final attempt: strip backticks and try again
    content = content.replace(/```/g, "");
    data = tryParseJson(content);
  }
  if (data == null) {
    throw new Error("Failed to parse model output as JSON");
  }

  // Sanitize
  data = deepSanitize(data);

  // Ensure sources reference known blockIds; ensure non-empty
  const allowed = collectAllBlockIds(chunks);
  const fallbackAll = Array.from(allowed);
  // If chunks are empty, use a placeholder fallback to satisfy schema requirements
  const fallbackSources = fallbackAll.length > 0 ? fallbackAll : ["synthetic_source"];

  if (mode === "technical") {
    // Fix sources BEFORE schema validation
    if (Array.isArray((data as any).sections)) {
      (data as any).sections = (data as any).sections.map((s: any) => ({
        ...s,
        sources: validateSourcesArray(s.sources, allowed, fallbackSources),
      }));
    }
    const obj = TechnicalDocSchema.parse(data);
    return obj;
  }

  if (mode === "explainer") {
    // Fix sources BEFORE schema validation
    if (Array.isArray((data as any).concepts)) {
      (data as any).concepts = (data as any).concepts.map((c: any) => ({
        ...c,
        sources: validateSourcesArray(c.sources, allowed, fallbackSources),
      }));
    }
    const obj = BeginnerExplainerSchema.parse(data);
    return obj;
  }

  // blog
  // Fix sources BEFORE schema validation
  (data as any).sources = validateSourcesArray((data as any).sources, allowed, fallbackSources);
  // slug normalization
  if ((data as any).slug && !isKebabCase((data as any).slug)) (data as any).slug = toKebabCase((data as any).slug);
  const obj = BlogPostSchema.parse(data);
  return obj;
}

/**
 * Transform a Notion note into structured content using AI
 * Takes raw note chunks and converts them into technical docs, beginner explainers, or blog posts
 * Automatically retries with smaller chunks if the first attempt fails
 * @param options - Configuration for the transformation
 * @returns Structured content matching the requested mode
 * @throws Error if transformation fails after all retries
 */
export async function transformNote({
  mode,
  note,
  chunks,
  model = DEFAULT_MODEL,
  temperature = DEFAULT_TEMPERATURE,
  toneFrameworkText,
  maxRetries = MAX_RETRIES_DEFAULT,
}: TransformOptions): Promise<TechnicalDoc | BeginnerExplainer | BlogPost> {
  const toneText = readToneFrameworkText(toneFrameworkText);
  const system = buildSystemMessage(toneText);

  // Attempt 1: full chunks
  const userFull = buildUserMessage({ mode, note, chunks });

  let lastErr: unknown = undefined;
  for (let attempt = 0; attempt <= Math.max(0, maxRetries); attempt++) {
    const useReduced = attempt > 0;
    const activeChunks = useReduced ? buildChunkWindow(chunks, WINDOW_TOKENS) : chunks;
    const user = useReduced ? buildUserMessage({ mode, note, chunks: activeChunks }) : userFull;
    try {
      const raw = await callModelOnce(system, user, model, temperature);
      return repairAndValidate(mode, raw, activeChunks);
    } catch (err) {
      lastErr = err;
      // continue loop to retry with reduced window (or next attempt)
    }
  }

  throw new Error(
    `Failed to transform note after ${maxRetries + 1} attempt(s): ${String(
      lastErr
    )}`
  );
}

export interface TransformNoteReport {
  mode: Mode;
  noteId: string;
  schemaPassed: boolean;
  retryCount: number; // number of retries before success (0 if first attempt)
  tokensIn: number;
  tokensOut: number;
  coveragePercent: number; // percent of allowed blockIds covered by sources
  itemsHaveSources: boolean; // sections/concepts all have non-empty sources arrays; blog checks global
}

/**
 * Transform a Notion note into structured content with detailed performance metrics
 * Same as transformNote but also returns usage stats, coverage info, and validation results
 * Great for debugging and monitoring the transformation pipeline
 * @param options - Configuration for the transformation
 * @returns Object containing the structured content and a detailed report
 * @throws Error if transformation fails after all retries
 */
export async function transformNoteWithReport({
  mode,
  note,
  chunks,
  model = DEFAULT_MODEL,
  temperature = DEFAULT_TEMPERATURE,
  toneFrameworkText,
  maxRetries = MAX_RETRIES_DEFAULT,
}: TransformOptions): Promise<{ data: TechnicalDoc | BeginnerExplainer | BlogPost; report: TransformNoteReport }> {
  const toneText = readToneFrameworkText(toneFrameworkText);
  const system = buildSystemMessage(toneText);

  // Calculate total tokens from all chunks
  const totalTokens = chunks.reduce((sum, c) => sum + c.tokenEstimate, 0);
  
  // More aggressive window sizing for large inputs to keep tokens_in closer to 900-1200
  let initialChunks: Chunk[];
  if (totalTokens > 2000) {
    // Very large inputs: cap aggressively at 1000 tokens
    initialChunks = buildChunkWindow(chunks, 1000);
  } else if (totalTokens > 1200) {
    // Large inputs: cap at 1200 tokens
    initialChunks = buildChunkWindow(chunks, 1200);
  } else if (mode === "explainer") {
    // Explainer mode: cap at 1000 to avoid overwhelming
    initialChunks = buildChunkWindow(chunks, 1000);
  } else {
    // Small inputs: use all chunks
    initialChunks = chunks;
  }
  
  const userFull = buildUserMessage({ mode, note, chunks: initialChunks });

  let lastErr: unknown = undefined;
  let lastTokensIn = 0;
  let lastTokensOut = 0;

  // Initial pass with retries
  for (let attempt = 0; attempt <= Math.max(0, maxRetries); attempt++) {
    const useReduced = attempt > 0;
    const activeChunks = useReduced ? buildChunkWindow(initialChunks, WINDOW_TOKENS) : initialChunks;
    const user = useReduced ? buildUserMessage({ mode, note, chunks: activeChunks }) : userFull;

    try {
      const { raw, usage } = await callModelOnceWithUsage(system, user, model, temperature);
      // Metrics
      if (usage && (usage.promptTokens || usage.completionTokens || usage.totalTokens)) {
        lastTokensIn = usage.promptTokens ?? 0;
        lastTokensOut = usage.completionTokens ?? (usage.totalTokens ? Math.max(0, usage.totalTokens - (usage.promptTokens ?? 0)) : 0);
      } else {
        // Fallback estimate
        lastTokensIn = estimateTokens(system) + estimateTokens(user);
        lastTokensOut = estimateTokens(raw);
      }

      let parsed = repairAndValidate(mode, raw, activeChunks);

      // Coverage and sources presence
      const allowed = new Set<string>();
      for (const c of activeChunks) for (const id of c.blockIds) allowed.add(id);

      let covered = new Set<string>();
      let itemsHaveSources = true;

      if (isTechnicalDoc(parsed)) {
        for (const s of parsed.sections) {
          if (!s.sources?.length) itemsHaveSources = false;
          for (const id of s.sources ?? []) covered.add(id);
        }
      } else if (isBeginnerExplainer(parsed)) {
        for (const c of parsed.concepts) {
          if (!c.sources?.length) itemsHaveSources = false;
          for (const id of (c.sources ?? [])) covered.add(id);
        }
      } else {
        // blog
        itemsHaveSources = Array.isArray((parsed as BlogPost).sources) && (parsed as BlogPost).sources.length > 0;
        for (const id of (parsed as BlogPost).sources ?? []) covered.add(id);
      }

      let coveragePercent = allowed.size === 0 ? 0 : Math.round((covered.size / allowed.size) * 100);

      // Soft validation
      let validationResult: SoftValidationResult;
      const uncoveredBlockIds = new Set(Array.from(allowed).filter(id => !covered.has(id)));
      const totalChunkWords = chunks.map(c => countWords(c.text)).reduce((a, b) => a + b, 0);

      if (isTechnicalDoc(parsed)) {
        validationResult = softValidateTechnical(parsed, coveragePercent);
      } else if (isBeginnerExplainer(parsed)) {
        validationResult = softValidateExplainer(parsed, coveragePercent);
      } else {
        validationResult = softValidateBlog(parsed as BlogPost, totalChunkWords);
      }

      // If validation failed, try a repair pass
      if (!validationResult.passed && maxRetries > 0) {
        try {
          let repairPrompt = "";
          if (isTechnicalDoc(parsed)) {
            repairPrompt = buildRepairPromptTechnical(validationResult.issues, parsed, uncoveredBlockIds);
          } else if (isBeginnerExplainer(parsed)) {
            repairPrompt = buildRepairPromptExplainer(validationResult.issues, parsed, uncoveredBlockIds);
          } else {
            repairPrompt = buildRepairPromptBlog(validationResult.issues, parsed as BlogPost, totalChunkWords);
          }

          const { raw: repairRaw, usage: repairUsage } = await callModelOnceWithUsage(
            system,
            repairPrompt,
            model,
            temperature
          );

          // Update metrics
          if (repairUsage && (repairUsage.promptTokens || repairUsage.completionTokens)) {
            lastTokensIn += repairUsage.promptTokens ?? 0;
            lastTokensOut += repairUsage.completionTokens ?? 0;
          } else {
            lastTokensIn += estimateTokens(repairPrompt);
            lastTokensOut += estimateTokens(repairRaw);
          }

          const repairedParsed = repairAndValidate(mode, repairRaw, activeChunks);

          // Recalculate coverage for repaired version
          covered = new Set<string>();
          itemsHaveSources = true;

          if (isTechnicalDoc(repairedParsed)) {
            for (const s of repairedParsed.sections) {
              if (!s.sources?.length) itemsHaveSources = false;
              for (const id of s.sources ?? []) covered.add(id);
            }
          } else if (isBeginnerExplainer(repairedParsed)) {
            for (const c of repairedParsed.concepts) {
              if (!c.sources?.length) itemsHaveSources = false;
              for (const id of (c.sources ?? [])) covered.add(id);
            }
          } else {
            itemsHaveSources = Array.isArray((repairedParsed as BlogPost).sources) && (repairedParsed as BlogPost).sources.length > 0;
            for (const id of (repairedParsed as BlogPost).sources ?? []) covered.add(id);
          }

          coveragePercent = allowed.size === 0 ? 0 : Math.round((covered.size / allowed.size) * 100);
          parsed = repairedParsed;
        } catch (repairErr) {
          // If repair fails, continue with original parsed result
          console.warn("Repair pass failed, using original output:", repairErr);
        }
      }

      const report: TransformNoteReport = {
        mode,
        noteId: note.id,
        schemaPassed: true,
        retryCount: attempt,
        tokensIn: lastTokensIn,
        tokensOut: lastTokensOut,
        coveragePercent,
        itemsHaveSources,
      };

      return { data: parsed, report };
    } catch (err) {
      lastErr = err;
      // keep looping to retry with reduced window (or next attempt)
    }
  }

  // If we exhausted attempts, throw with a minimal report in the error for upstream logging
  const failure: TransformNoteReport = {
    mode,
    noteId: note.id,
    schemaPassed: false,
    retryCount: Math.max(0, maxRetries),
    tokensIn: lastTokensIn,
    tokensOut: lastTokensOut,
    coveragePercent: 0,
    itemsHaveSources: false,
  };
  const error = new Error(
    `Failed to transform note after ${maxRetries + 1} attempt(s): ${String(lastErr)}`
  ) as Error & { report?: TransformNoteReport };
  (error as any).report = failure;
  throw error;
}

/*
Example fixtures (for manual testing):

const exampleNote: NoteDoc = {
  id: "note_1",
  title: "Vector Databases 101",
  created: new Date().toISOString(),
  updated: new Date().toISOString(),
  url: "https://www.notion.so/...",
  blocks: [],
};

const exampleChunks: Chunk[] = [
  {
    id: "chunk_001",
    text: "# Intro\nEmbeddings map text to vectors...",
    tokenEstimate: 50,
    blockIds: ["blk_1", "blk_2"],
  },
  {
    id: "chunk_002",
    text: "## Similarity Search\nCosine similarity finds nearest neighbors...",
    tokenEstimate: 60,
    blockIds: ["blk_3"],
  },
];

// Usage:
// await transformNote({ mode: "technical", note: exampleNote, chunks: exampleChunks });
// await transformNote({ mode: "explainer", note: exampleNote, chunks: exampleChunks });
// await transformNote({ mode: "blog", note: exampleNote, chunks: exampleChunks });
*/
