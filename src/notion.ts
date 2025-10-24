// src/notion.ts
import { config } from "dotenv";
config({ path: ".env.local" });

import { Client } from "@notionhq/client";
import type {
  BlockObjectResponse,
  ListBlockChildrenResponse,
  PageObjectResponse,
  QueryDatabaseResponse,
} from "@notionhq/client/build/src/api-endpoints";

/** Init client */
const notionToken = process.env.NOTION_TOKEN;
if (!notionToken) {
  throw new Error("Missing NOTION_TOKEN in .env.local");
}

export const notion = new Client({ auth: notionToken });

/** Fetch page metadata (title props, timestamps, url, etc.) */
export async function getPageMeta(pageId: string): Promise<PageObjectResponse> {
  const page = await notion.pages.retrieve({ page_id: pageId });
  return page as PageObjectResponse;
}

/** List *all* children blocks for a block/page (handles pagination) */
export async function listAllChildren(blockId: string): Promise<BlockObjectResponse[]> {
  const results: BlockObjectResponse[] = [];
  let cursor: string | undefined;

  do {
    const resp: ListBlockChildrenResponse = await notion.blocks.children.list({
      block_id: blockId,
      ...(cursor ? { start_cursor: cursor } : {}),
      page_size: 100,
    });
    for (const r of resp.results) {
      // Only keep real block objects (skip annotations like "UnsupportedObject")
      if ("object" in r && r.object === "block") {
        results.push(r as BlockObjectResponse);
      }
    }
    cursor = resp.has_more ? resp.next_cursor ?? undefined : undefined;
  } while (cursor);

  return results;
}

/** Optional: iterate a database and return its pages (with pagination) */
export async function queryDatabaseAll(databaseId: string): Promise<PageObjectResponse[]> {
  const pages: PageObjectResponse[] = [];
  let cursor: string | undefined;

  do {
    const resp: QueryDatabaseResponse = await notion.databases.query({
      database_id: databaseId,
      ...(cursor ? { start_cursor: cursor } : {}),
      page_size: 100,
      // Add filters/sorts here if needed
    });
    for (const r of resp.results) {
      if ("object" in r && r.object === "page") {
        pages.push(r as PageObjectResponse);
      }
    }
    cursor = resp.has_more ? resp.next_cursor ?? undefined : undefined;
  } while (cursor);

  return pages;
}
