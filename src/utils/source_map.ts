import { config } from "dotenv";
config({ path: ".env.local" });
import * as fsp from "fs/promises";
import * as path from "path";

type MapEntry = { note_id: string; page_id: string };

async function readLocalMap(goldRoot: string): Promise<Record<string, string>> {
  const filePath = path.join(goldRoot, "source_map.json");
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    const arr: MapEntry[] = JSON.parse(raw);
    const map: Record<string, string> = {};
    for (const { note_id, page_id } of arr) {
      if (note_id && page_id) map[note_id] = page_id.replace(/-/g, "");
    }
    return map;
  } catch {
    return {};
  }
}

async function readNotionMap(): Promise<Record<string, string>> {
  const key = process.env.NOTION_API_KEY || process.env.NOTION_TOKEN;
  const db = process.env.NOTION_DATABASE_ID;
  if (!key || !db) return {};

  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    "Notion-Version": "2022-06-28",
    "Content-Type": "application/json",
  };

  const map: Record<string, string> = {};
  let cursor: string | undefined = undefined;

  while (true) {
    const body: any = { page_size: 100 };
    if (cursor) body.start_cursor = cursor;
    const res = await fetch(`https://api.notion.com/v1/databases/${db}/query`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) break;
    const json: any = await res.json();
    for (const r of json.results || []) {
      const props = r.properties || {};
      const noteId =
        props?.note_id?.rich_text?.[0]?.plain_text ||
        props?.note_id?.title?.[0]?.plain_text ||
        props?.note_id?.plain_text ||
        undefined;
      const pageId =
        props?.page_id?.rich_text?.[0]?.plain_text ||
        props?.page_id?.plain_text ||
        undefined;
      if (noteId && pageId) map[String(noteId)] = String(pageId).replace(/-/g, "");
    }
    if (json.has_more && json.next_cursor) {
      cursor = json.next_cursor as string;
    } else {
      break;
    }
  }

  return map;
}

export async function resolvePageId(noteId: string, goldRoot = "data/gold"): Promise<string | null> {
  const local = await readLocalMap(goldRoot);
  if (local[noteId]) return local[noteId];

  const remote = await readNotionMap();
  if (remote[noteId]) return remote[noteId];

  return null;
}


