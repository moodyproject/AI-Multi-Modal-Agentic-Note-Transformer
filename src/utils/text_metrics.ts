const WHITESPACE_RE = /\s+/;

const STOPWORDS = new Set(
  [
    "the","a","an","and","or","but","if","so","to","of","in","on","for","with","by","as","at","is","are","was","were","be","being","been","it","this","that","these","those","i","you","he","she","we","they","my","our","your","their","from","into","about","over","under","up","down",
  ]
);

const DOMAIN_KEYWORDS = new Set(
  [
    "ai","ml","llm","ux","ui","qa","ci","cd","cli","api","sdk","ops","dev","devops","sql","gpu","slo","etl","eda","ux","ui","jwt","oauth","rest","graphql","async","cron","cli","sdk","sre","infra","kpi","llms","runtime","metrics","vector","embedding","embeddings","prompt","prompts","workflow","workflows","pipeline","pipelines","schema","schemas","zod","typescript","coverage","fallback","f1","recall","precision","latency","cache","cached","notion","ingestion","retrieval","observability","trace","tracing","playbook","automation","agent","agents","tooling","validation","validator","transform","transformer","gold","token","tokens","tokenization","semantic","ranking","search","deploy","deployment","postmortem","root","cause","analysis","diagnostics","monitoring","analytics","insight","insights","webhook","lambda","iterative","iteration","experimentation","benchmark","benchmarking","scorecard","reporting","ground","truth","baseline","shadow","canary","rollout","vectorstore","vectorstores","coverage","block","blocks","blockids","blockid",
  ]
);

const DOMAIN_PHRASES = new Set(
  [
    "machine learning",
    "prompt engineering",
    "prompt hygiene",
    "data ingestion",
    "vector store",
    "vector database",
    "semantic search",
    "api integration",
    "continuous validation",
    "gold cache",
    "coverage pipeline",
    "fallback system",
    "root cause",
    "postmortem review",
    "token usage",
    "observability stack",
    "evaluation harness",
    "agent workflow",
    "agent pipeline",
    "llm orchestration",
    "fine tuning",
    "langchain pipeline",
    "schema validation",
    "zod schema",
    "embedded vectors",
    "block ids",
    "source coverage",
    "trace replay",
    "synthetic data",
    "shadow traffic",
    "notion sync",
  ]
);

const SCENE_PATTERNS = [
  /\b(at|in|on)\s+(the|a|an)\s+\w+/i,
  /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|morning|afternoon|evening|night|noon)\b/i,
  /".*?"/,
  /[\u201C\u201D].*?[\u201C\u201D]/,
  /\b(walked|stood|sat|opened|closed|grabbed|picked|looked|turned|called|texted|typed|clicked)\b/i,
];

const WHATS_NEXT_PATTERNS = [
  /##?\s*what['’]?s?\s+next\b/i,
  /what['’]?s?\s+next\s*:/i,
  /what['’]?s?\s+next\s*\?/i,
  /what['’]?s?\s+next\b/i,
  /##?\s*next\s+steps/i,
  /next\s+steps\s*:/i,
  /##?\s*moving\s+forward/i,
  /moving\s+forward\s*:/i,
  /##?\s*looking\s+ahead/i,
  /looking\s+ahead\s*:/i,
];

export function normalizeText(text: string): string {
  return (text || "")
    .toLowerCase()
    .replace(/[`*_>~]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractKeywords(text: string, max = 50): string[] {
  if (!text || !text.trim()) return [];

  const rawWords = text.split(/\s+/).map((part) => part.trim()).filter(Boolean);

  const tokens: string[] = [];
  const originalTokens: string[] = [];

  function cleanOriginal(word: string): string {
    return word.replace(/^[^A-Za-z0-9-]+|[^A-Za-z0-9-]+$/g, "");
  }

  function normalizeToken(word: string): string {
    return cleanOriginal(word).toLowerCase().replace(/[^a-z0-9-]/g, "");
  }

  function isMeaningful(token: string): boolean {
    if (!token) return false;
    if (STOPWORDS.has(token)) return false;
    if (token.length > 2) return true;
    return DOMAIN_KEYWORDS.has(token);
  }

  for (const word of rawWords) {
    const original = cleanOriginal(word);
    const normalized = normalizeToken(word);
    if (!normalized.length) continue;
    if (!isMeaningful(normalized)) continue;
    tokens.push(normalized);
    originalTokens.push(original || word);
  }

  if (tokens.length === 0) return [];

  type Candidate = {
    normalized: string;
    phrase: string;
    freq: number;
    length: number;
    firstIndex: number;
  };

  const candidates = new Map<string, Candidate>();

  function pushCandidate(start: number, length: number) {
    if (start + length > tokens.length) return;
    const slice = tokens.slice(start, start + length);
    if (slice.some((token) => !isMeaningful(token))) return;

    const normalized = slice.join(" ");
    if (!normalized) return;

    const phrase = originalTokens.slice(start, start + length).join(" ").trim();
    if (!phrase) return;

    const existing = candidates.get(normalized);
    if (existing) {
      existing.freq += 1;
      if (start < existing.firstIndex) existing.firstIndex = start;
      return;
    }

    candidates.set(normalized, {
      normalized,
      phrase,
      freq: 1,
      length,
      firstIndex: start,
    });
  }

  for (let i = 0; i < tokens.length; i++) {
    pushCandidate(i, 1);
    pushCandidate(i, 2);
    pushCandidate(i, 3);
  }

  const domainKeywordSet = DOMAIN_KEYWORDS;
  const domainPhraseSet = DOMAIN_PHRASES;

  const scored = Array.from(candidates.values()).map((candidate) => {
    const termTokens = candidate.normalized.split(" ");
    const domainTokenHits = termTokens.filter((token) => domainKeywordSet.has(token)).length;
    const domainPhraseHit = domainPhraseSet.has(candidate.normalized) ? 1 : 0;

    const lengthBoost = Math.pow(1.25, Math.max(0, candidate.length - 1));
    const frequencyBoost = 1 + Math.log1p(candidate.freq);
    const earlyUseBoost = 1 + Math.max(0, 0.5 - candidate.firstIndex / tokens.length);
    const hyphenBoost = candidate.normalized.includes("-") ? 1.1 : 1;
    const digitBoost = /\d/.test(candidate.normalized) ? 1.05 : 1;
    const capitalBoost = /[A-Z]/.test(candidate.phrase) ? 1.05 : 1;

    const domainBoost = 1 + domainTokenHits * 0.5 + domainPhraseHit * 1.5;

    const score =
      candidate.freq *
      lengthBoost *
      frequencyBoost *
      earlyUseBoost *
      hyphenBoost *
      digitBoost *
      capitalBoost *
      domainBoost;

    return { ...candidate, score };
  });

  scored.sort((a, b) => {
    if (b.score === a.score) {
      if (b.length === a.length) {
        return a.firstIndex - b.firstIndex;
      }
      return b.length - a.length;
    }
    return b.score - a.score;
  });

  const seenTokens = new Set<string>();
  const results: string[] = [];
  for (const candidate of scored) {
    const tokenSet = candidate.normalized.split(" ");
    const redundant = tokenSet.every((token) => seenTokens.has(token));
    if (redundant) continue;
    results.push(candidate.phrase);
    tokenSet.forEach((token) => seenTokens.add(token));
    if (results.length >= max) break;
  }

  return results;
}

export function countWords(text: string): number {
  return text.trim().split(WHITESPACE_RE).filter((token) => token.length > 0).length;
}

export function detectScenes(text: string): number {
  const paragraphs = text.split(/\n\n+/);
  let sceneCount = 0;

  for (const paragraph of paragraphs) {
    if (paragraph.trim().length < 50) continue;
    let markers = 0;

    for (const pattern of SCENE_PATTERNS) {
      if (pattern.test(paragraph)) markers++;
    }

    if (markers >= 2) sceneCount++;
  }

  return sceneCount;
}

export function hasWhatsNext(text: string): boolean {
  return WHATS_NEXT_PATTERNS.some((pattern) => pattern.test(text));
}
