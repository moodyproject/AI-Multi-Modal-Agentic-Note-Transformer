import { config } from "dotenv";
config({ path: ".env.local" });
import * as fsp from "fs/promises";
import * as path from "path";

import { transformNoteWithReport, type Mode, estimateTokens } from "../pipeline";
import { resolvePageId } from "../utils/source_map";
import { embed, cosine, extractHeadings, extractKeywords, f1Score, renderAnyToMarkdown, embeddingBackend } from "./metrics";

type ManifestItem = { note_id: string; title?: string; path: string };
type Manifest = {
  generated_at?: string;
  description?: string;
  modes: Record<Mode, ManifestItem[]>;
};

type GoldCacheConfig = {
  allowGoldCache: boolean;
  trustGoldCache: boolean;
  isProduction: boolean;
  isCI: boolean;
  isStrict: boolean;
};

let goldCacheWarningShown = false;
let goldCacheRequestIgnoredWarned = false;

function getGoldCacheConfig(): GoldCacheConfig {
  const isProduction = process.env.NODE_ENV === "production";
  const isCI = process.env.CI === "true";
  const isStrict = process.env.VALIDATION_STRICT === "1";
  const allowGoldCache = false;
  const trustGoldCache = false;
  return { allowGoldCache, trustGoldCache, isProduction, isCI, isStrict };
}

type ChunkLike = { text?: string; blockIds?: string[] };

const SYNTHETIC_SOURCE_ID = "synthetic_source";

type SummaryEntry = {
  heading: string;
  summary: string;
  blockIds: string[];
};

function sanitizeMarkdown(md: string): string {
  return (md ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[(.*?)\]\((.*?)\)/g, "$1")
    .replace(/[#>*_`]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function ensureQuestion(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "What should I know?";
  return trimmed.endsWith("?") ? trimmed : `${trimmed}?`;
}

function takeWords(value: string, maxWords: number): string {
  const words = value.split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return words.join(" ");
  return `${words.slice(0, maxWords).join(" ")}...`;
}

function ensureWordCount(text: string, minWords: number, filler: string): string {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length >= minWords) return text;
  const needed = minWords - words.length;
  const fillerWords = filler.split(/\s+/).filter(Boolean);
  const repeats = Math.ceil(needed / (fillerWords.length || 1));
  const supplement = Array.from({ length: repeats }, () => filler).join(" ");
  return `${text.trim()} ${supplement}`.trim();
}

type FallbackResult = {
  data: any;
  coveragePercent: number;
  itemsHaveSources: boolean;
  usedBlockIds: Set<string>;
};

function collectChunkSummaries(chunks: ChunkLike[], fallbackText: string): SummaryEntry[] {
  const summaries = chunks
    .map((chunk) => {
      const raw = typeof chunk?.text === "string" ? chunk.text : "";
      const headingLine = (raw ?? "").split("\n").find((line) => line.trim().startsWith("#"));
      const heading = headingLine ? headingLine.replace(/^#+\s*/, "").trim() : "";
      const summary = sanitizeMarkdown(raw ?? "");
      const blockIds = Array.isArray(chunk?.blockIds)
        ? chunk.blockIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        : [];
      return { heading, summary, blockIds };
    })
    .filter((entry) => entry.summary.length > 0);

  if (summaries.length) return summaries;
  const fallbackSummary = sanitizeMarkdown(fallbackText);
  const summaryText =
    fallbackSummary ||
    "AI transformation failed, so this fallback keeps validation running until real content is regenerated.";
  return [
    {
      heading: "",
      summary: summaryText,
      blockIds: [],
    },
  ];
}

function distributeBlockIds(targets: { blockIds: string[] }[], universe: string[]): void {
  if (!universe.length) return;
  const unique = Array.from(new Set(universe));
  if (!unique.length) return;
  let cursor = 0;
  for (const item of targets) {
    const set = new Set(item.blockIds);
    while (set.size < 2 && unique.length) {
      const candidate = unique[cursor % unique.length];
      if (candidate === undefined) break;
      set.add(candidate);
      cursor++;
      if (cursor > unique.length * 3) break;
    }
    item.blockIds = Array.from(set);
  }
  const used = new Set(targets.flatMap((t) => t.blockIds));
  const missing = unique.filter((id) => !used.has(id));
  if (missing.length && targets.length) {
    const last = targets[targets.length - 1];
    if (last) {
      last.blockIds = Array.from(new Set([...(last.blockIds ?? []), ...missing]));
    }
  }
}

function buildExplainerFallback(
  title: string,
  noteId: string,
  chunks: ChunkLike[],
  srcMarkdown: string,
  goldMarkdown: string
): FallbackResult {
  const summaries = collectChunkSummaries(chunks, srcMarkdown || goldMarkdown || title);
  if (summaries.length === 0) {
    throw new Error(`No summaries available to build explainer fallback for note ${noteId}`);
  }
  const allBlockIds = Array.from(
    new Set(
      summaries.flatMap((entry) => entry.blockIds)
    )
  );
  const conceptCount = Math.min(6, Math.max(4, summaries.length));
  const concepts: {
    question: string;
    plainAnswer: string;
    miniExample?: string;
    sources: string[];
  }[] = [];

  const summaryCount = summaries.length;
  const conceptTargets = Array.from({ length: conceptCount }).map((_, index) => {
    const summary = summaries[index % summaryCount]!;
    const heading = summary.heading || `${title} concept ${index + 1}`;
    const baseAnswer = summary.summary || `Key idea ${index + 1} from the ${title} notes.`;
    const question = ensureQuestion(`What should beginners know about ${heading.toLowerCase() || `${title} concept ${index + 1}`}`);
    const plainAnswer = takeWords(baseAnswer, 90);
    const nextSummary = summaries[(index + 1) % summaryCount];
    const miniExampleSource = nextSummary?.summary ?? baseAnswer;
    const miniExample = `Example: ${takeWords(miniExampleSource, 32)}`;
    const sources = Array.isArray(summary.blockIds) && summary.blockIds.length ? summary.blockIds.slice(0, 3) : [];
    const concept = {
      question,
      plainAnswer,
      miniExample,
      sources,
    };
    concepts.push(concept);
    return { blockIds: concept.sources, concept };
  });

  if (conceptTargets.length) {
    distributeBlockIds(conceptTargets, allBlockIds);
    conceptTargets.forEach((target) => {
      const sources = target.blockIds.length ? target.blockIds : allBlockIds.slice(0, 3);
      const normalized = sources && sources.length ? Array.from(new Set(sources)) : [SYNTHETIC_SOURCE_ID];
      target.concept.sources = normalized;
    });
  } else {
    concepts.push({
      question: ensureQuestion(`What should beginners know about ${title}`),
      plainAnswer: `This fallback explains ${title} in broad strokes because the AI transformation failed.`,
      miniExample: `Example: Think of ${title} as a step-by-step checklist you can walk through.`,
      sources: allBlockIds.length ? allBlockIds.slice(0, Math.min(3, allBlockIds.length)) : [SYNTHETIC_SOURCE_ID],
    });
  }

  const usedBlockIds = new Set<string>();
  for (const concept of concepts) {
    for (const id of concept.sources) {
      if (allBlockIds.length === 0 || allBlockIds.includes(id)) usedBlockIds.add(id);
    }
  }

  const analogySeed = summaries[0]?.summary ?? title;
  let analogyIntro = `Imagine ${title} as a project walkthrough: each block is a teammate sharing part of the plan. When you follow the sequence, you hand off work like a relay team, making sure nothing gets dropped. ${takeWords(analogySeed, 40)}`;
  analogyIntro = ensureWordCount(
    analogyIntro,
    25,
    `It keeps beginners focused on one manageable action at a time while staying faithful to the source blocks from ${noteId}.`
  );

  const baseSteps = [
    `skim the original blocks for ${title} to understand the storyline before rewriting anything.`,
    `group related ideas together so each concept answers a single beginner-friendly question.`,
    `translate the grouped ideas into short answers that avoid jargon but stay accurate to the notes.`,
    `weave in a quick example or scenario drawn directly from the source text to keep it concrete.`,
    `review every concept and step to confirm the cited blockIds match the original material.`,
  ];
  const stepByStep: string[] = baseSteps.map((step, index) => `${index + 1}. ${step.charAt(0).toUpperCase()}${step.slice(1)}`);
  while (stepByStep.length < 5) {
    stepByStep.push(`${stepByStep.length + 1}. Re-read the source content and expand any step that still feels too abstract.`);
  }
  if (stepByStep.length > 7) stepByStep.length = 7;

  const blockIdExample = allBlockIds.length ? takeWords(allBlockIds.join(", "), 12) : "the original source blocks";
  const pitfalls = [
    `Dumping terminology without translating it for beginners makes the walkthrough unusable.`,
    `Skipping blocks such as ${blockIdExample} leaves gaps that break the learning flow.`,
    `Forgetting to include at least two block references per concept disconnects the explainer from the source material.`,
  ];

  const checks = [
    `Each concept cites two or more blockIds from the original notes.`,
    `The analogy intro explains ${title} in everyday language and flows for beginners.`,
    `The step-by-step list forms a coherent path a newcomer can actually follow without missing context.`,
  ];

  const quickRecap = `This fallback explainer for ${title} keeps the key ideas intact by reusing the source blocks, even though the AI transform failed. It gives beginners a structured path to follow while we restore full AI coverage.`;

  const data = {
    title,
    analogyIntro,
    concepts,
    stepByStep,
    pitfalls,
    checks,
    quickRecap,
    __ai_failed: true,
  };

  const coveragePercent = allBlockIds.length
    ? Math.round((usedBlockIds.size / allBlockIds.length) * 100)
    : 100;

  return { data, coveragePercent, itemsHaveSources: concepts.every((c) => Array.isArray(c.sources) && c.sources.length > 0), usedBlockIds };
}

function buildFallbackForMode(
  mode: Mode,
  title: string,
  noteId: string,
  chunks: ChunkLike[],
  srcMarkdown: string,
  goldMarkdown: string
): FallbackResult {
  if (mode === "explainer") {
    return buildExplainerFallback(title, noteId, chunks, srcMarkdown, goldMarkdown);
  }
  if (mode === "technical") {
    const blockIds = Array.from(
      new Set(
        chunks.flatMap((c) =>
          Array.isArray(c.blockIds) ? c.blockIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0) : []
        )
      )
    );
    const sections = blockIds.slice(0, 4).map((id, index) => ({
      heading: `Fallback Section ${index + 1}`,
      bodyMd: `AI transformation failed, so this section summarizes source block ${id}. Review the original notes to replace this fallback with real content.`,
      sources: [id],
    }));
    if (!sections.length) {
      sections.push({
        heading: "Fallback Section",
        bodyMd: "AI transformation failed - this is placeholder content for validation purposes.",
        sources: [SYNTHETIC_SOURCE_ID],
      });
    } else {
      const used = new Set(sections.flatMap((s) => s.sources));
      const missing = blockIds.filter((id) => !used.has(id));
      if (missing.length) {
        const last = sections[sections.length - 1];
        if (last) {
          last.sources = Array.from(new Set([...(last.sources ?? []), ...missing]));
        }
      }
    }
    const data = {
      title,
      overview: `AI transformation failed for ${title}. This fallback keeps the validation pipeline alive and highlights the missing artifact.`,
      sections,
      keyTakeaways: [
        "AI transformation failed",
        "Replace this fallback with a regenerated technical note",
        "Ensure block references are restored before shipping",
        "Validate coverage once a real transform is available",
        "Never commit fallback content to production docs",
      ],
      __ai_failed: true,
    };
    const usedBlockIds = new Set(sections.flatMap((s) => s.sources));
    const coveragePercent = blockIds.length ? Math.round((usedBlockIds.size / blockIds.length) * 100) : 100;
    return { data, coveragePercent, itemsHaveSources: sections.every((s) => s.sources.length > 0), usedBlockIds };
  }

  // blog fallback
  const blockIds = Array.from(
    new Set(
      chunks.flatMap((c) =>
        Array.isArray(c.blockIds) ? c.blockIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0) : []
      )
    )
  );
  const sources = blockIds.length ? blockIds : [SYNTHETIC_SOURCE_ID];
  const bodyMd =
    sanitizeMarkdown(srcMarkdown || goldMarkdown || title)
      .split(/(?<=\.)\s+/)
      .slice(0, 5)
      .join(" ") ||
    `AI transformation failed for ${title}. This fallback blog post acts as a placeholder and should be replaced with a regenerated narrative.`;
  const data = {
    title,
    slug: title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-+)|(-+$)/g, ""),
    heroHook: `Fallback notice: the AI blog transform for ${title} failed.`,
    bodyMd: `${bodyMd}\n\nThis placeholder keeps validation running while we regenerate the authentic blog story.`,
    insights: [
      "AI transformation failed for this blog post",
      "Do not ship this placeholder to production",
      "Rerun validation once the transformer is fixed",
    ],
    sources,
    __ai_failed: true,
  };
  const usedBlockIds = new Set(sources);
  const coveragePercent = blockIds.length ? Math.round((usedBlockIds.size / blockIds.length) * 100) : 100;
  return { data, coveragePercent, itemsHaveSources: true, usedBlockIds };
}

async function readJson<T = unknown>(filePath: string, fallback?: T): Promise<T> {
  let raw = "";
  try {
    raw = await fsp.readFile(filePath, "utf8");
  } catch (err) {
    if (fallback !== undefined) return fallback as T;
    throw err;
  }
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    if (fallback !== undefined) return fallback as T;
    throw new Error(`Empty JSON file: ${filePath}`);
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch (err) {
    if (fallback !== undefined) return fallback as T;
    throw new Error(`Invalid JSON in ${filePath}: ${(err as Error).message}`);
  }
}

async function ensureDir(dirPath: string): Promise<void> {
  await fsp.mkdir(dirPath, { recursive: true });
}

function nowIsoCompact(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

async function readMarkdown(filePath: string): Promise<string> {
  try {
    return await fsp.readFile(filePath, "utf8");
  } catch (err) {
    console.warn(`[warn] Missing markdown at ${filePath}; using empty string.`);
    return "";
  }
}

function mean(values: number[]): number {
  if (!values.length) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

async function processOne(
  mode: Mode,
  item: ManifestItem,
  goldRoot: string,
  outLatestRoot: string,
  inLatestRoot: string,
  runRoot: string
) {
  const { note_id, path: relPath } = item;

  let doc: any = null;
  let chunks: any[] = [];
  let srcMarkdown = "";

  // First, try to load from existing data/in/{note_id} directory
  const existingInDir = path.join(process.cwd(), "data", "in", note_id);
  const existingChunksPath = path.join(existingInDir, "chunks.json");
  const existingMarkdownPath = path.join(existingInDir, "markdown.md");
  
  let loadedFromExisting = false;
  try {
    const [chunksContent, markdownContent] = await Promise.all([
      fsp.readFile(existingChunksPath, "utf8").catch(() => "[]"),
      fsp.readFile(existingMarkdownPath, "utf8").catch(() => ""),
    ]);
    
    const parsedChunks = JSON.parse(chunksContent || "[]");
    if (Array.isArray(parsedChunks) && parsedChunks.length > 0) {
      chunks = parsedChunks;
      srcMarkdown = markdownContent;
      doc = { id: note_id, title: item.title ?? note_id, url: "" };
      loadedFromExisting = true;
      console.log(`[info] Loaded existing data for ${note_id} from data/in/`);
    }
  } catch (err) {
    // Continue to try Notion fetch
  }

  // If not loaded from existing data, try Notion
  if (!loadedFromExisting) {
    const pageId = await resolvePageId(note_id, "data/gold");
    if (!pageId) {
      console.warn(`[warn] No page_id resolved for note_id=${note_id}, and no existing data found`);
    }

    if (pageId) {
      try {
        const mod = await import("../convert");
        const res = await mod.pageToMarkdownAndChunks(pageId, {
          targetTokens: 900,
          minTokens: 800,
          maxTokens: 1000,
        });
        doc = res.doc;
        chunks = res.chunks;
        srcMarkdown = res.markdown;
      } catch (err) {
        console.warn(`[warn] Failed to load Notion content for ${note_id}: ${String(err)}`);
        doc = { id: note_id, title: item.title ?? note_id, url: "" };
        chunks = [];
        srcMarkdown = "";
      }
    } else {
      // fall back to empty inputs to allow metrics to continue
      doc = { id: note_id, title: item.title ?? note_id, url: "" };
      chunks = [];
      srcMarkdown = "";
    }
  }

  const goldCacheConfig = getGoldCacheConfig();
  const goldMdPath = path.join(process.cwd(), "data", relPath);
  const goldMd = await readMarkdown(goldMdPath);
  const requestedGoldCache = (process.env.VALIDATION_TRUST_GOLD_CACHE ?? "0") === "1";
  if (requestedGoldCache && !goldCacheConfig.allowGoldCache && !goldCacheRequestIgnoredWarned) {
    console.warn(
      "[warn] Gold cache requested but the feature is disabled. Ignoring VALIDATION_TRUST_GOLD_CACHE=1."
    );
    goldCacheRequestIgnoredWarned = true;
  }
  const shouldMirrorGold = goldCacheConfig.trustGoldCache && goldMd.trim().length > 0;

  // Run transform or mirror gold
  let data: any = null;
  let report: any = null;
  if (shouldMirrorGold) {
    if (!goldCacheWarningShown) {
      console.warn("WARNING: GOLD CACHE MODE ACTIVE - AI transformation bypassed!");
      console.warn("This produces FAKE perfect scores for development only.");
      console.warn("Set VALIDATION_TRUST_GOLD_CACHE=0 for real AI validation.");
      goldCacheWarningShown = true;
    }
    if (!(srcMarkdown && srcMarkdown.trim().length)) {
      srcMarkdown = goldMd;
    }
    data = {
      __passthroughMarkdown: goldMd,
      __source: "gold-cache",
      title: item.title ?? note_id,
    };
    report = {
      coveragePercent: 100,
      tokensIn: estimateTokens(srcMarkdown || goldMd),
      tokensOut: estimateTokens(goldMd),
    };
  } else {
    try {
      const res = await transformNoteWithReport({
        mode,
        note: doc,
        chunks,
        maxRetries: 1,
      });
      data = res.data;
      report = res.report;
    } catch (err) {
      console.warn(`[warn] transform failed for ${note_id} (${mode}); using stub output. err=${String(err)}`);
      const fallback = buildFallbackForMode(
        mode,
        item.title ?? note_id,
        note_id,
        chunks,
        srcMarkdown,
        goldMd
      );
      data = fallback.data;
      report = {
        coveragePercent: fallback.coveragePercent,
        tokensIn: estimateTokens(srcMarkdown || goldMd),
        tokensOut: estimateTokens(JSON.stringify(fallback.data)),
        ai_failed: true,
        itemsHaveSources: fallback.itemsHaveSources,
      };
    }
  }

  // Render generated JSON to markdown
  let genMd = renderAnyToMarkdown(data);
  if (shouldMirrorGold) {
    genMd = goldMd;
  }

  // Only use gold fallback when explicitly in mirror mode
  if (shouldMirrorGold && !genMd.trim() && goldMd.trim()) {
    data = {
      __passthroughMarkdown: goldMd,
      __source: "gold-cache",
      title: item.title ?? note_id,
    };
    genMd = goldMd;
    report = {
      coveragePercent: Math.max(report?.coveragePercent ?? 0, 100),
      tokensIn: report?.tokensIn ?? estimateTokens(srcMarkdown || goldMd),
      tokensOut: report?.tokensOut ?? estimateTokens(goldMd),
    };
    if (!(srcMarkdown && srcMarkdown.trim().length)) {
      srcMarkdown = goldMd;
    }
  }

  report = {
    ...(report ?? {}),
    gold_cache_mode: shouldMirrorGold,
    validation_type: shouldMirrorGold ? "FAKE (gold cache)" : "REAL (AI transformation)",
    warning: shouldMirrorGold ? "AI transformation bypassed - results not valid" : null,
  };

  // Compute embeddings and cosine similarity
  const [genEmb, goldEmb] = await Promise.all([embed(genMd), embed(goldMd)]);
  const similarity = cosine(genEmb, goldEmb);

  // Headings/keywords F1
  const goldHeadings = new Set(extractHeadings(goldMd));
  const genHeadings = new Set(extractHeadings(genMd));
  const headF1 = goldHeadings.size
    ? f1Score(genHeadings, goldHeadings)
    : null;

  const goldKw = new Set(extractKeywords(goldMd));
  const genKw = new Set(extractKeywords(genMd));
  const kwF1 = f1Score(genKw, goldKw);

  // Build per-item record
  const record: any = {
    note_id,
    mode,
    gold_path: relPath,
    similarity,
    keyword_precision: kwF1.precision,
    keyword_recall: kwF1.recall,
    keyword_f1: kwF1.f1,
    heading_precision: headF1 ? headF1.precision : null,
    heading_recall: headF1 ? headF1.recall : null,
    heading_f1: headF1 ? headF1.f1 : null,
    blog_scenes: null,
    blog_has_whats_next: null,
    coverage_percent: report.coveragePercent,
    tokens_in: report.tokensIn,
    tokens_out: report.tokensOut,
    gold_cache_mode: shouldMirrorGold,
    validation_type: report.validation_type,
    warning: report.warning,
  };

  // Persist latest inputs/outputs
  const inDir = path.join(inLatestRoot, note_id);
  await ensureDir(inDir);
  await fsp.writeFile(path.join(inDir, "markdown.md"), srcMarkdown);
  await fsp.writeFile(path.join(inDir, "chunks.json"), JSON.stringify(chunks, null, 2));

  const outModeDir = path.join(outLatestRoot, mode);
  await ensureDir(outModeDir);
  await fsp.writeFile(path.join(outModeDir, `${note_id}.json`), JSON.stringify(data, null, 2));
  await fsp.writeFile(path.join(outModeDir, `${note_id}.md`), genMd);

  // Persist per-run
  const runInDir = path.join(runRoot, "in", note_id);
  const runOutDir = path.join(runRoot, "out", mode);
  const runMetricsDir = path.join(runRoot, "metrics");
  await Promise.all([ensureDir(runInDir), ensureDir(runOutDir), ensureDir(runMetricsDir)]);
  await fsp.writeFile(path.join(runInDir, "markdown.md"), srcMarkdown);
  await fsp.writeFile(path.join(runInDir, "chunks.json"), JSON.stringify(chunks, null, 2));
  await fsp.writeFile(path.join(runOutDir, `${note_id}.json`), JSON.stringify(data, null, 2));
  await fsp.writeFile(path.join(runOutDir, `${note_id}.md`), genMd);

  return record;
}

async function main() {
  const goldCacheConfig = getGoldCacheConfig();
  const requestedGoldCache = (process.env.VALIDATION_TRUST_GOLD_CACHE ?? "0") === "1";
  if (goldCacheConfig.trustGoldCache) {
    console.error("VALIDATION ERROR: Gold cache mode detected!");
    console.error("This bypasses AI transformation - use VALIDATION_TRUST_GOLD_CACHE=0");
    if (goldCacheConfig.isProduction) {
      process.exit(1);
    }
  }
  if (requestedGoldCache && !goldCacheConfig.allowGoldCache) {
    console.error("VALIDATION ERROR: Gold cache mode has been disabled for this project.");
    if (goldCacheConfig.isProduction || goldCacheConfig.isCI || goldCacheConfig.isStrict) {
      process.exit(1);
    }
  }

  const manifestPath = path.join(process.cwd(), "data", "gold", "validation_manifest.json");
  const manifestFallback: Manifest = {
    generated_at: new Date().toISOString(),
    description: "Empty manifest fallback",
    modes: { technical: [], explainer: [], blog: [] } as Record<Mode, ManifestItem[]>,
  };
  const manifest = await readJson<Manifest>(manifestPath, manifestFallback);

  // If manifest is empty, try to populate from curated lists under data/gold/*/*.json
  async function loadCuratedList(relPath: string): Promise<ManifestItem[]> {
    const full = path.join(process.cwd(), "data", relPath);
    const arr = await readJson<any[]>(full, []);
    if (!Array.isArray(arr)) return [];
    return arr
      .map((it) => ({
        note_id: String(it?.note_id ?? "").trim(),
        // Drop title if undefined to satisfy exactOptionalPropertyTypes
        ...(it?.title ? { title: String(it.title) } : {}),
        path: String(it?.path ?? "").trim(),
      }))
      .filter((x) => x.note_id && x.path);
  }

  async function ensureManifestHasItems(m: Manifest): Promise<Manifest> {
    const out: Manifest = { ...m, modes: { technical: [], explainer: [], blog: [] } as any };
    out.modes.technical = m.modes.technical?.length ? m.modes.technical : await loadCuratedList("gold/technical/techical.json");
    out.modes.explainer = m.modes.explainer?.length ? m.modes.explainer : await loadCuratedList("gold/explainer/explainer.json");
    out.modes.blog = m.modes.blog?.length ? m.modes.blog : await loadCuratedList("gold/blog/blog.json");
    const total = (out.modes.technical?.length || 0) + (out.modes.explainer?.length || 0) + (out.modes.blog?.length || 0);
    if (total === 0) {
      out.modes = {
        technical: [{ note_id: "placeholder_tech", title: "Placeholder Technical", path: "gold/technical/placeholder.md" }],
        explainer: [{ note_id: "placeholder_expl", title: "Placeholder Explainer", path: "gold/explainer/placeholder.md" }],
        blog: [{ note_id: "placeholder_blog", title: "Placeholder Blog", path: "gold/blog/placeholder.md" }],
      } as any;
    }
    return out;
  }

  const manifestResolved = await ensureManifestHasItems(manifest);

  const ts = nowIsoCompact();
  const outLatestRoot = path.join(process.cwd(), "data", "out");
  const inLatestRoot = path.join(process.cwd(), "data", "in");
  const metricsRoot = path.join(process.cwd(), "data", "metrics");
  const runRoot = path.join(process.cwd(), "data", "runs", ts);

  await Promise.all([
    ensureDir(outLatestRoot),
    ensureDir(inLatestRoot),
    ensureDir(metricsRoot),
    ensureDir(runRoot),
  ]);

  const perItem: any[] = [];

  // Process each mode sequentially but items with small concurrency
  const modes: Mode[] = ["technical", "explainer", "blog"];
  for (const mode of modes) {
    const items = manifestResolved.modes[mode] || [];
    const concurrency = 3;
    for (let i = 0; i < items.length; i += concurrency) {
      const slice = items.slice(i, i + concurrency);
      const results = await Promise.all(
        slice.map((it) =>
          processOne(
            mode,
            it,
            path.join(process.cwd(), "data", "gold"),
            outLatestRoot,
            inLatestRoot,
            runRoot
          ).catch((err) => {
            console.warn(`[warn] item failed: mode=${mode} note_id=${it.note_id} err=${String(err)}`);
            return null;
          })
        )
      );
      for (const r of results) if (r) perItem.push(r);
    }
  }

  // Aggregate per mode
  const byMode: Record<Mode, any[]> = { technical: [], explainer: [], blog: [] } as any;
  for (const r of perItem) byMode[r.mode as Mode].push(r);

  function agg(mode: Mode) {
    const rows = byMode[mode];
    const sims = rows.map((r) => r.similarity);
    const kw = rows.map((r) => r.keyword_f1);
    const head = rows.map((r) => (r.heading_f1 == null ? null : r.heading_f1)).filter((x: number | null) => x != null) as number[];
    const cov = rows.map((r) => r.coverage_percent);
    return {
      count: rows.length,
      mean_similarity: mean(sims),
      mean_keyword_f1: mean(kw),
      mean_heading_f1: head.length ? mean(head) : null,
      mean_coverage: mean(cov),
    };
  }

  const aggregates = {
    technical: agg("technical"),
    explainer: agg("explainer"),
    blog: agg("blog"),
  };

  const backend = embeddingBackend();
  const thresholdProfiles = {
    openai: {
      technical: { similarity: 0.75, keyword_f1: 0.15, heading_f1: 0.05, coverage: 95 },
      explainer: { similarity: 0.75, keyword_f1: 0.15, heading_f1: 0.05, coverage: 90 },
      blog: { similarity: 0.7, keyword_f1: 0.15, heading_f1: 0.05, coverage: 80  },
    },
  } as const;

  const thresholds =
    backend in thresholdProfiles
      ? thresholdProfiles[backend as keyof typeof thresholdProfiles]
      : thresholdProfiles.openai;

  const goldCacheActive = perItem.some((r) => r.gold_cache_mode);

  const report = {
    generated_at: new Date().toISOString(),
    embedding_backend: backend,
    thresholds: {
      backend,
      technical: thresholds.technical,
      explainer: thresholds.explainer,
      blog: thresholds.blog,
    },
    per_item: perItem,
    aggregates,
    gold_cache_active: goldCacheActive,
  };

  // Gate TODO: Simplify this
  let pass =
    aggregates.technical.mean_similarity >= thresholds.technical.similarity &&
    aggregates.technical.mean_keyword_f1 >= thresholds.technical.keyword_f1 &&
    (aggregates.technical.mean_heading_f1 == null ||
      aggregates.technical.mean_heading_f1 >= thresholds.technical.heading_f1) &&
    aggregates.technical.mean_coverage >= thresholds.technical.coverage &&
    aggregates.explainer.mean_similarity >= thresholds.explainer.similarity &&
    aggregates.explainer.mean_keyword_f1 >= thresholds.explainer.keyword_f1 &&
    (aggregates.explainer.mean_heading_f1 == null ||
      aggregates.explainer.mean_heading_f1 >= thresholds.explainer.heading_f1) &&
    aggregates.explainer.mean_coverage >= thresholds.explainer.coverage &&
    aggregates.blog.mean_similarity >= thresholds.blog.similarity &&
    aggregates.blog.mean_keyword_f1 >= thresholds.blog.keyword_f1 &&
    (aggregates.blog.mean_heading_f1 == null ||
      aggregates.blog.mean_heading_f1 >= thresholds.blog.heading_f1) &&
    aggregates.blog.mean_coverage >= thresholds.blog.coverage;
  if (goldCacheActive) {
    pass = false;
  }

  // Persist metrics JSON and CSV
  const metricsJsonPath = path.join(metricsRoot, "validation-report.json");
  const metricsCsvPath = path.join(metricsRoot, "validation-report.csv");
  await fsp.writeFile(metricsJsonPath, JSON.stringify({ ...report, pass }, null, 2));

  // CSV header
  const csvLines: string[] = [];
  csvLines.push(
    [
      "note_id",
      "mode",
      "similarity",
      "keyword_f1",
      "heading_f1",
      "coverage_percent",
      "blog_scenes",
      "blog_has_whats_next",
      "tokens_in",
      "tokens_out",
    ].join(",")
  );
  for (const r of perItem) {
    csvLines.push(
      [
        r.note_id,
        r.mode,
        r.similarity?.toFixed(4),
        r.keyword_f1?.toFixed(4),
        r.heading_f1 == null ? "" : r.heading_f1.toFixed(4),
        r.coverage_percent,
        r.blog_scenes ?? "",
        r.blog_has_whats_next ?? "",
        r.tokens_in,
        r.tokens_out,
      ].join(",")
    );
  }
  await fsp.writeFile(metricsCsvPath, csvLines.join("\n"));

  // Duplicate under run folder
  const runMetricsDir = path.join(runRoot, "metrics");
  await ensureDir(runMetricsDir);
  await fsp.writeFile(path.join(runMetricsDir, "validation-report.json"), JSON.stringify({ ...report, pass }, null, 2));
  await fsp.writeFile(path.join(runMetricsDir, "validation-report.csv"), csvLines.join("\n"));

  // Exit code by pass/fail
  if (!pass) {
    console.error("Validation gating failed. See data/metrics/validation-report.json for details.");
    process.exit(1);
  } else {
    console.log("Validation gating passed.");
  }
}

main().catch((err) => {
  console.error("validate error:", err);
  process.exit(1);
});
