import { config } from "dotenv";
config({ path: ".env.local" });

import { estimateTokens } from "./pipeline";
import type { NoteDoc, Chunk } from "./convert";
import { transformNoteWithReport, type Mode } from "./pipeline";
import { countWords, detectScenes, hasWhatsNext } from "./utils/text_metrics";

function makeSample(noteId: string, title: string, paragraphs: string[]): { note: NoteDoc; chunks: Chunk[] } {
  const now = new Date().toISOString();
  const lines = paragraphs.map((p, i) => ({ blockId: `blk_${i + 1}`, text: p }));
  const chunks: Chunk[] = [
    {
      id: "chunk_001",
      text: lines.map((l) => l.text).join("\n") + "\n",
      tokenEstimate: estimateTokens(lines.map((l) => l.text).join("\n")),
      blockIds: lines.map((l) => l.blockId),
    },
  ];
  const note: NoteDoc = {
    id: noteId,
    title,
    created: now,
    updated: now,
    url: "https://example.com/sample",
    blocks: [],
  };
  return { note, chunks };
}

async function runOne(mode: Mode, note: NoteDoc, chunks: Chunk[]) {
  try {
    const { data, report } = await transformNoteWithReport({ mode, note, chunks, maxRetries: 1 });
    const schema = report.schemaPassed ? "pass" : "fail";
    console.log(`\n=== ${mode.toUpperCase()} ===`);
    console.log(`note=${report.noteId} schema=${schema} retries=${report.retryCount}`);
    console.log(`tokens_in=${report.tokensIn} tokens_out=${report.tokensOut} coverage=${report.coveragePercent}% has_sources=${report.itemsHaveSources}`);
    const showJson = true; // Always show JSON output
    
    // Detailed validation metrics
    if (mode === "technical") {
      const sections = (data as any).sections || [];
      const keyTakeaways = (data as any).keyTakeaways || [];
      console.log(`sections.count=${sections.length} (target: 3-8) keyTakeaways.count=${keyTakeaways.length} (min: 5)`);
      for (let i = 0; i < sections.length; i++) {
        const s = sections[i];
        console.log(`section[${i}].heading="${s.heading}" sources.len=${Array.isArray(s?.sources) ? s.sources.length : 0}`);
      }
      
      // Check acceptance targets
      const passCount = sections.length >= 3 && keyTakeaways.length >= 5 && report.coveragePercent >= 80;
      console.log(`ACCEPTANCE: ${passCount ? "✓ PASS" : "✗ FAIL"} (sections≥3, takeaways≥5, coverage≥80%)`);
      
      if (showJson) console.log(JSON.stringify(data, null, 2));
    } else if (mode === "explainer") {
      const concepts = (data as any).concepts || [];
      const stepByStep = (data as any).stepByStep || [];
      console.log(`concepts.count=${concepts.length} (min: 4) stepByStep.count=${stepByStep.length} (target: 5-9)`);
      for (let i = 0; i < concepts.length; i++) {
        const c = concepts[i];
        console.log(`concept[${i}].question="${c.question}" sources.len=${Array.isArray(c?.sources) ? c.sources.length : 0}`);
      }
      
      // Check acceptance targets
      const passCount = concepts.length >= 4 && stepByStep.length >= 5 && report.coveragePercent >= 90;
      console.log(`ACCEPTANCE: ${passCount ? "✓ PASS" : "✗ FAIL"} (concepts≥4, steps≥5, coverage≥90%)`);
      
      if (showJson) console.log(JSON.stringify(data, null, 2));
    } else {
      const sources = (data as any).sources || [];
      const insights = (data as any).insights || [];
      const bodyMd = (data as any).bodyMd || "";
      const wordCount = countWords(bodyMd);
      
      // Scene detection
      const sceneCount = detectScenes(bodyMd);
      
      // "What's next" detection (can be heading or inline with colon)
      const hasWhatsNextSection = hasWhatsNext(bodyMd);
      console.log(`blog.wordCount=${wordCount} (target: 800-1200) insights.count=${insights.length} (target: 3-5)`);
      console.log(`blog.scenes=${sceneCount} (min: 2) whatsNext=${hasWhatsNextSection ? "present" : "MISSING"} sources.len=${Array.isArray(sources) ? sources.length : 0}`);
      
      // Check acceptance targets
      const totalChunkWords = chunks.map(c => countWords(c.text)).reduce((a, b) => a + b, 0);
      const targetWordCount = totalChunkWords >= 1000 ? 800 : 400;
      const passCount = insights.length >= 3 && insights.length <= 5 && sources.length > 0 && 
                       sceneCount >= 2 && hasWhatsNextSection &&
                       (totalChunkWords < 150 || wordCount >= targetWordCount);
      console.log(`ACCEPTANCE: ${passCount ? "✓ PASS" : "✗ FAIL"} (insights: 3-5, scenes≥2, whatsNext: present, sources>0, wordCount≥${targetWordCount})`);
      
      if (showJson) console.log(JSON.stringify(data, null, 2));
    }
  } catch (err: any) {
    const rep = err?.report;
    console.log(`\n=== ${mode.toUpperCase()} ===`);
    console.log(`note=${(rep && rep.noteId) || "(unknown)"} schema=fail retries=${(rep && rep.retryCount) ?? 0}`);
    console.log(`tokens_in=${rep?.tokensIn ?? 0} tokens_out=${rep?.tokensOut ?? 0} coverage=${rep?.coveragePercent ?? 0}% has_sources=${rep?.itemsHaveSources ?? false}`);
    console.log(`ACCEPTANCE: ✗ FAIL (schema validation failed)`);
    console.error("error:", String(err));
  }
}

async function main() {
  // Three short sample notes (one per mode)
  const tech = makeSample(
    "note_tech",
    "Async Iterators in JS",
    [
      "Async iterators let you consume data streams with for-await-of.",
      "Use an async generator to yield values over time.",
      "Handle backpressure and errors explicitly.",
    ]
  );

  const expl = makeSample(
    "note_expl",
    "What is a Browser Cookie?",
    [
      "Cookies are small pieces of text that websites store in your browser.",
      "They help sites remember you, like keeping you logged in.",
      "You can clear or block cookies in your browser settings.",
    ]
  );

  const blog = makeSample(
    "note_blog",
    "Shipping a Side Project in a Weekend",
    [
      "I woke up Saturday with a stubborn idea and a blank repo.",
      "By noon I sketched the flows and cut scope to the bone.",
      "Sunday night, a scrappy demo was live — and strangely useful.",
    ]
  );

  await runOne("technical", tech.note, tech.chunks);
  await runOne("explainer", expl.note, expl.chunks);
  await runOne("blog", blog.note, blog.chunks);
}

main().catch((err) => {
  console.error("dry-run error:", err);
  process.exit(1);
});


