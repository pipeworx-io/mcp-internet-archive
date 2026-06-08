interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

interface McpToolExport {
  tools: McpToolDefinition[];
  callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  meter?: { credits: number };
  cost?: Record<string, unknown>;
  provider?: string;
}

/**
 * Internet Archive (archive.org) item search & metadata MCP.
 *
 * Wraps the keyless Internet Archive Scraping/Metadata APIs: find archived
 * books, audio, video, software, and image items by Lucene query + mediatype,
 * inspect an item's metadata, and list its downloadable files.
 *
 * NOTE: This is DISTINCT from the Wayback Machine (web-page snapshots). This
 * pack is about archive.org *items*, not historical web-page captures.
 */


const BASE = 'https://archive.org';
const UA = 'pipeworx/1.0 (+https://pipeworx.io)';

const tools: McpToolExport['tools'] = [
  {
    name: 'search_items',
    description:
      'Search Internet Archive (archive.org) items by Lucene-style query. Finds archived books, audio, video, software, and images — e.g. "apollo", "creator:NASA", "grateful dead". Optionally filter by mediatype. Returns identifier/title/creator/year/mediatype/downloads. NOTE: archive.org items, NOT Wayback Machine web-page snapshots. Keyless.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Lucene-style query (e.g. "apollo", "creator:NASA", "mediatype:audio AND grateful dead").' },
        limit: { type: 'number', description: 'Max results (default 20, max 100).' },
        page: { type: 'number', description: 'Page number, 1-based (default 1).' },
        mediatype: { type: 'string', description: 'Optional mediatype filter, ANDed into the query: "texts","audio","movies","software","image".' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_metadata',
    description:
      'Fetch an Internet Archive item\'s metadata by identifier: title, creator, description, date, mediatype, subject, publisher, language, plus file count and total size. Returns a details_url. Use search_items first to find an identifier. Keyless.',
    inputSchema: {
      type: 'object',
      properties: {
        identifier: { type: 'string', description: 'Internet Archive item identifier (e.g. "nasa").' },
      },
      required: ['identifier'],
    },
  },
  {
    name: 'list_files',
    description:
      'List the downloadable files for an Internet Archive item: name, format, size, and a constructed download_url. Use search_items / get_metadata first to find an identifier. Keyless.',
    inputSchema: {
      type: 'object',
      properties: {
        identifier: { type: 'string', description: 'Internet Archive item identifier (e.g. "nasa").' },
        limit: { type: 'number', description: 'Max files to return (default 30).' },
      },
      required: ['identifier'],
    },
  },
];

async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  try {
    switch (name) {
      case 'search_items':
        return await searchItems(args);
      case 'get_metadata':
        return await getMetadata(args);
      case 'list_files':
        return await listFiles(args);
      default:
        return { error: `Unknown tool: ${name}` };
    }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

async function searchItems(args: Record<string, unknown>): Promise<unknown> {
  const query = reqStr(args, 'query');
  if (query === null) return { error: 'Required argument "query" is missing. Pass a Lucene-style string like "apollo".' };

  let limit = numArg(args.limit, 20);
  if (limit < 1) limit = 1;
  if (limit > 100) limit = 100;

  let page = numArg(args.page, 1);
  if (page < 1) page = 1;

  const mediatype = typeof args.mediatype === 'string' && args.mediatype.trim() ? args.mediatype.trim() : null;
  const q = mediatype ? `${query} AND mediatype:${mediatype}` : query;

  // Build query string carefully: repeated fl[] params + the rest.
  const fields = ['identifier', 'title', 'creator', 'year', 'mediatype', 'downloads'];
  const parts: string[] = [`q=${encodeURIComponent(q)}`];
  for (const f of fields) parts.push(`fl[]=${encodeURIComponent(f)}`);
  parts.push(`rows=${limit}`);
  parts.push(`page=${page}`);
  parts.push('output=json');

  const data = (await iaGet(`/advancedsearch.php?${parts.join('&')}`)) as {
    response?: { numFound?: number; docs?: Array<Record<string, unknown>> };
  };

  const response = data?.response ?? {};
  const docs = Array.isArray(response.docs) ? response.docs : [];
  const items = docs.map((d) => ({
    identifier: d.identifier ?? null,
    title: d.title ?? null,
    creator: d.creator ?? null,
    year: d.year ?? null,
    mediatype: d.mediatype ?? null,
    downloads: d.downloads ?? null,
  }));

  return {
    numFound: typeof response.numFound === 'number' ? response.numFound : items.length,
    count: items.length,
    items,
  };
}

async function getMetadata(args: Record<string, unknown>): Promise<unknown> {
  const identifier = reqStr(args, 'identifier');
  if (identifier === null) return { error: 'Required argument "identifier" is missing. Pass a string like "nasa".' };

  const data = (await iaGet(`/metadata/${encodeURIComponent(identifier)}`)) as {
    metadata?: Record<string, unknown>;
    files_count?: number;
    item_size?: number;
  };

  const md = data?.metadata;
  if (!data || typeof data !== 'object' || !md || typeof md !== 'object' || Object.keys(md).length === 0) {
    return { error: 'item not found', identifier };
  }

  return {
    identifier,
    metadata: {
      title: md.title ?? null,
      creator: md.creator ?? null,
      description: truncate(asText(md.description), 600),
      date: md.date ?? null,
      mediatype: md.mediatype ?? null,
      subject: md.subject ?? null,
      publisher: md.publisher ?? null,
      language: md.language ?? null,
    },
    files_count: data.files_count ?? null,
    item_size: data.item_size ?? null,
    details_url: `https://archive.org/details/${encodeURIComponent(identifier)}`,
  };
}

async function listFiles(args: Record<string, unknown>): Promise<unknown> {
  const identifier = reqStr(args, 'identifier');
  if (identifier === null) return { error: 'Required argument "identifier" is missing. Pass a string like "nasa".' };

  let limit = numArg(args.limit, 30);
  if (limit < 1) limit = 1;

  const data = (await iaGet(`/metadata/${encodeURIComponent(identifier)}`)) as {
    files?: Array<Record<string, unknown>>;
    files_count?: number;
  };

  const allFiles = Array.isArray(data?.files) ? data.files : [];
  const files = allFiles.slice(0, limit).map((f) => {
    const rawName = typeof f.name === 'string' ? f.name : '';
    const cleanName = rawName.replace(/^\/+/, '');
    return {
      name: f.name ?? null,
      format: f.format ?? null,
      size: f.size ?? null,
      download_url: `https://archive.org/download/${encodeURIComponent(identifier)}/${encodeURIComponent(cleanName)}`,
    };
  });

  return {
    identifier,
    files_count: typeof data?.files_count === 'number' ? data.files_count : allFiles.length,
    files,
  };
}

async function iaGet(path: string): Promise<unknown> {
  const res = await fetch(`${BASE}${path}`, {
    headers: { Accept: 'application/json', 'User-Agent': UA },
  });
  if (!res.ok) {
    const body = await res.text().then((t) => t.slice(0, 200)).catch(() => '');
    throw new Error(`Internet Archive: ${res.status} ${body}`);
  }
  return res.json();
}

function reqStr(args: Record<string, unknown>, key: string): string | null {
  const v = args[key];
  if (typeof v !== 'string' || !v.trim()) return null;
  return v.trim();
}

function numArg(v: unknown, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.floor(v);
  if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Math.floor(Number(v));
  return fallback;
}

function asText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string').join(' ');
  return '';
}

function truncate(s: string, max: number): string {
  if (!s) return '';
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export default { tools, callTool, meter: { credits: 1 } } satisfies McpToolExport;
