// src/index.ts
import { config } from "dotenv";
config({ path: ".env.local" });

import { pageToMarkdownAndChunks } from "./convert";

async function main() {
  const pageId =
    (process.env.NOTION_PAGE_ID ?? process.env.NOTION_PAGE_ID_RAW_NOTES_AI_BASICS)?.trim();

  if (!pageId) {
    console.error("Missing NOTION_PAGE_ID in .env.local");
    process.exit(1);
  }

  console.log(`Fetching Notion page: ${pageId}`);

  const { doc, markdown, chunks } = await pageToMarkdownAndChunks(pageId, {
    targetTokens: 900,
    minTokens: 800,
    maxTokens: 1000,
  });

  console.log(`Page fetched: ${doc.title}`);
  console.log(`Total blocks: ${doc.blocks.length}`);
  console.log(`Generated ${chunks.length} chunks\n`);

  console.log("=== MARKDOWN PREVIEW ===");
  console.log(markdown.slice(0, 800)); // preview first ~800 characters
  console.log("\n=== CHUNK MAP ===");
  for (const c of chunks) {
    console.log(`${c.id} | ${c.tokenEstimate} tokens | ${c.blockIds.length} blocks`);
  }

  // Optional: write to disk
  // import { promises as fs } from "fs";
  // await fs.mkdir("output", { recursive: true });
  // await fs.writeFile(`output/${doc.title}.md`, markdown);
  // await fs.writeFile(`output/${doc.title}_chunks.json`, JSON.stringify(chunks, null, 2));
}

main().catch((err) => {
  console.error("Error:", err);
  process.exit(1);
});
