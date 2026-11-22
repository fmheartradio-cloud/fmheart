/**
 * GitHub Contents API document store.
 * Used when Turso reads are quota-blocked. Same docs shape as Turso:
 * collections/{col}.json → { [id]: JsonDoc }
 */

type JsonDoc = Record<string, unknown>;

type CollectionFile = {
  docs: Record<string, JsonDoc>;
  sha: string | null;
};

const cache = new Map<string, { at: number; file: CollectionFile }>();
const CACHE_MS = 15_000;
const writeLocks = new Map<string, Promise<void>>();

function repoSlug(): string {
  return process.env.GITHUB_DOCS_REPO?.trim() || "";
}

function token(): string {
  return (
    process.env.GITHUB_DOCS_TOKEN?.trim() ||
    process.env.GITHUB_TOKEN?.trim() ||
    ""
  );
}

export function isGithubDocsConfigured(): boolean {
  // Repo slug alone is enough for public raw reads; token required for writes.
  return Boolean(repoSlug());
}

export function canWriteGithubDocs(): boolean {
  return Boolean(repoSlug() && token());
}

function apiHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token()}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "fmheart-docs",
    ...extra,
  };
}

function collectionPath(col: string): string {
  return `collections/${col}.json`;
}

function parseDocsJson(raw: string): Record<string, JsonDoc> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, JsonDoc>;
    }
  } catch {
    /* ignore */
  }
  return {};
}

async function loadCollection(col: string, bypassCache = false): Promise<CollectionFile> {
  const key = col;
  if (!bypassCache) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.file;
  }

  const repo = repoSlug();
  const path = collectionPath(col);
  const branch = process.env.GITHUB_DOCS_BRANCH?.trim() || "main";

  // Prefer Contents API when a token is present (private repos + write SHA).
  if (token()) {
    const res = await fetch(
      `https://api.github.com/repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`,
      { headers: apiHeaders(), cache: "no-store" },
    );

    if (res.status === 404) {
      const empty: CollectionFile = { docs: {}, sha: null };
      cache.set(key, { at: Date.now(), file: empty });
      return empty;
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`GitHub docs read ${res.status}: ${text.slice(0, 200)}`);
    }

    const body = (await res.json()) as {
      sha?: string;
      content?: string;
      encoding?: string;
    };
    const raw =
      body.encoding === "base64" && body.content
        ? Buffer.from(body.content.replace(/\n/g, ""), "base64").toString("utf8")
        : body.content || "{}";

    const file: CollectionFile = {
      docs: parseDocsJson(raw),
      sha: body.sha || null,
    };
    cache.set(key, { at: Date.now(), file });
    return file;
  }

  // Public raw read (no token) — enough for homepage/API on Vercel.
  const rawRes = await fetch(
    `https://raw.githubusercontent.com/${repo}/${branch}/${path}`,
    { cache: "no-store" },
  );
  if (rawRes.status === 404) {
    const empty: CollectionFile = { docs: {}, sha: null };
    cache.set(key, { at: Date.now(), file: empty });
    return empty;
  }
  if (!rawRes.ok) {
    throw new Error(`GitHub raw read ${rawRes.status}`);
  }
  const file: CollectionFile = {
    docs: parseDocsJson(await rawRes.text()),
    sha: null,
  };
  cache.set(key, { at: Date.now(), file });
  return file;
}

async function saveCollection(
  col: string,
  docs: Record<string, JsonDoc>,
  sha: string | null,
): Promise<void> {
  if (!token()) {
    throw new Error(
      "GitHub docs write requires GITHUB_DOCS_TOKEN (or GITHUB_TOKEN).",
    );
  }
  const repo = repoSlug();
  const path = collectionPath(col);
  const content = Buffer.from(JSON.stringify(docs, null, 0), "utf8").toString(
    "base64",
  );

  const payload: Record<string, unknown> = {
    message: `docs: update ${col} (${Object.keys(docs).length} items)`,
    content,
    branch: process.env.GITHUB_DOCS_BRANCH?.trim() || "main",
  };
  if (sha) payload.sha = sha;

  const res = await fetch(
    `https://api.github.com/repos/${repo}/contents/${path}`,
    {
      method: "PUT",
      headers: apiHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(payload),
    },
  );

  if (res.status === 409) {
    throw new Error("GITHUB_DOCS_CONFLICT");
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`GitHub docs write ${res.status}: ${text.slice(0, 300)}`);
  }

  const body = (await res.json()) as { content?: { sha?: string } };
  const nextSha = body.content?.sha || null;
  cache.set(col, { at: Date.now(), file: { docs, sha: nextSha } });
}

async function withWriteLock<T>(col: string, fn: () => Promise<T>): Promise<T> {
  const prev = writeLocks.get(col) || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  writeLocks.set(
    col,
    prev.then(() => gate).catch(() => gate),
  );
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
  }
}

export async function githubGetDoc(
  col: string,
  id: string,
): Promise<JsonDoc | null> {
  const file = await loadCollection(col);
  return file.docs[id] ?? null;
}

export async function githubSetDoc(
  col: string,
  id: string,
  data: JsonDoc,
  opts?: { merge?: boolean },
): Promise<void> {
  await withWriteLock(col, async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const file = await loadCollection(col, true);
      let next = { ...data };
      if (opts?.merge && file.docs[id]) {
        next = { ...file.docs[id], ...data };
      }
      const docs = { ...file.docs, [id]: next };
      try {
        await saveCollection(col, docs, file.sha);
        return;
      } catch (err) {
        if (
          err instanceof Error &&
          err.message === "GITHUB_DOCS_CONFLICT" &&
          attempt < 3
        ) {
          continue;
        }
        throw err;
      }
    }
  });
}

export async function githubDeleteDoc(col: string, id: string): Promise<void> {
  await withWriteLock(col, async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const file = await loadCollection(col, true);
      if (!(id in file.docs)) return;
      const docs = { ...file.docs };
      delete docs[id];
      try {
        await saveCollection(col, docs, file.sha);
        return;
      } catch (err) {
        if (
          err instanceof Error &&
          err.message === "GITHUB_DOCS_CONFLICT" &&
          attempt < 3
        ) {
          continue;
        }
        throw err;
      }
    }
  });
}

export async function githubListDocs(
  col: string,
): Promise<Array<{ id: string; data: JsonDoc }>> {
  const file = await loadCollection(col);
  return Object.entries(file.docs).map(([id, data]) => ({ id, data }));
}
