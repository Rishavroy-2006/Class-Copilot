const supabase = require('./supabaseClient');
const { embedText } = require('./llmRouter');

const STOPWORDS = new Set([
  'what', 'when', 'where', 'which', 'whose', 'whom', 'who', 'why', 'how',
  'does', 'did', 'done', 'doing', 'will', 'would', 'could', 'should', 'can',
  'have', 'has', 'had', 'are', 'was', 'were', 'been', 'being', 'this', 'that',
  'these', 'those', 'there', 'their', 'they', 'them', 'then', 'than', 'with',
  'from', 'into', 'about', 'above', 'below', 'under', 'over', 'some', 'any',
  'all', 'many', 'much', 'more', 'most', 'only', 'just', 'very', 'also', 'here',
  'please', 'pls', 'tell', 'give', 'share', 'send', 'find', 'show', 'explain',
  'members', 'member', 'list', 'details', 'info', 'information', 'notes', 'note',
  'file', 'pdf', 'sheet', 'class', 'group', 'anyone', 'somebody', 'anyone'
]);

function extractSearchTerms(questionText) {
  const tokens = (questionText || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  return Array.from(new Set(tokens)).slice(0, 6);
}

async function fetchNotesByVector(chatId, questionText) {
  const embedding = await embedText(questionText, 'query');
  if (!embedding) return null;

  const { data, error } = await supabase.rpc('match_notes', {
    query_embedding: embedding,
    match_chat_id: chatId,
    match_threshold: 0.3,
    match_count: 5,
  });

  if (error) {
    console.warn('[ragRetrieval] Vector search failed:', error.message);
    return null;
  }
  return data || [];
}

async function fetchNotesByKeywords(chatId, questionText) {
  const terms = extractSearchTerms(questionText);
  if (terms.length === 0) return [];

  // Build safe ilike OR clauses on subject and content for exact proper-noun/course-code recall
  const orClauses = terms
    .flatMap((t) => [`subject.ilike.%${t}%`, `content.ilike.%${t}%`])
    .join(',');

  const { data, error } = await supabase
    .from('notes')
    .select('id, subject, content, created_at')
    .eq('chat_id', chatId)
    .or(orClauses)
    .order('id', { ascending: false })
    .limit(5);

  if (error) {
    console.warn('[ragRetrieval] Keyword search failed:', error.message);
    return [];
  }

  // Score keyword matches by number of matching terms (subject match weighted higher)
  return (data || [])
    .map((note) => {
      const sub = (note.subject || '').toLowerCase();
      const body = (note.content || '').toLowerCase();
      let kwScore = 0;
      for (const t of terms) {
        if (sub.includes(t)) kwScore += 2;
        if (body.includes(t)) kwScore += 1;
      }
      return { ...note, kwScore };
    })
    .sort((a, b) => b.kwScore - a.kwScore);
}

async function fetchNotesByRecency(chatId) {
  const { data } = await supabase
    .from('notes')
    .select('id, subject, content, created_at')
    .eq('chat_id', chatId)
    .order('id', { ascending: false })
    .limit(5);
  return data || [];
}

/**
 * Hybrid retrieval: combines pgvector semantic search + keyword matching,
 * falling back to recency if neither returns anything.
 * Allocates up to 12,000 chars for the top-ranked note(s) so large spreadsheets aren't truncated.
 */
async function retrieveRelevantNotes(chatId, questionText) {
  const [vectorResults, keywordResults] = await Promise.all([
    fetchNotesByVector(chatId, questionText),
    fetchNotesByKeywords(chatId, questionText),
  ]);

  const byId = new Map();

  for (const note of vectorResults || []) {
    byId.set(note.id, {
      ...note,
      combinedScore: note.similarity || 0,
    });
  }

  for (const note of keywordResults || []) {
    const existing = byId.get(note.id);
    const kwBoost = Math.min(0.45, (note.kwScore || 0) * 0.1);
    if (existing) {
      existing.combinedScore += kwBoost;
    } else {
      byId.set(note.id, {
        ...note,
        combinedScore: 0.25 + kwBoost,
      });
    }
  }

  if (byId.size === 0) {
    return await fetchNotesByRecency(chatId);
  }

  const sorted = Array.from(byId.values()).sort((a, b) => b.combinedScore - a.combinedScore);
  const topScore = sorted[0].combinedScore;

  // Prune unrelated distractor notes when a clear top match exists (faster + sharper local LLM focus)
  const filtered =
    topScore >= 0.6
      ? sorted.filter((n, idx) => idx === 0 || n.combinedScore >= Math.max(0.48, topScore * 0.72))
      : sorted;

  return filtered.slice(0, 3);
}

function formatTimeAgo(dateStr) {
  if (!dateStr) return 'recently';
  const diff = Math.max(0, Date.now() - new Date(dateStr).getTime());
  const days = Math.floor(diff / (1000 * 60 * 60 * 24));
  const hours = Math.floor(diff / (1000 * 60 * 60));
  const mins = Math.floor(diff / (1000 * 60));
  if (days > 0) return `${days} day${days > 1 ? 's' : ''} ago`;
  if (hours > 0) return `${hours} hour${hours > 1 ? 's' : ''} ago`;
  if (mins > 0) return `${mins} min${mins > 1 ? 's' : ''} ago`;
  return 'just now';
}

function compactNormalize(str) {
  return (str || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function formatCsvBlock(text, questionText) {
  const lines = text.split('\n');
  const queryTerms = extractSearchTerms(questionText).map(compactNormalize).filter(Boolean);

  // Parse into sheet sections
  const sections = [];
  let current = { prefixLines: [], headers: null, rows: [] };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('[Document:') || line.startsWith('[Spreadsheet:') || /^---\s*Sheet/i.test(line)) {
      if (current.headers || current.rows.length > 0) {
        sections.push(current);
        current = { prefixLines: [], headers: null, rows: [] };
      }
      current.prefixLines.push(line);
      continue;
    }

    const parts = line.split(',');
    if (!current.headers && parts.length >= 3) {
      current.headers = parts.map((h) => h.trim());
      continue;
    }

    if (current.headers && parts.length >= 2) {
      current.rows.push(parts.map((p) => p.trim()));
    } else {
      current.prefixLines.push(line);
    }
  }
  if (current.prefixLines.length > 0 || current.headers || current.rows.length > 0) {
    sections.push(current);
  }

  const output = [];
  for (const sec of sections) {
    output.push(...sec.prefixLines);
    if (!sec.headers || sec.rows.length === 0) continue;

    const headers = sec.headers;
    const lastIdx = headers.length - 1;
    let lastGroupVal = '';

    // Enrich rows with optional inherited trailing grouping column (e.g. Responsibility)
    const enrichedRows = sec.rows.map((parts, rowIdx) => {
      if (headers.length <= 5) {
        const lastCell = parts[lastIdx] || '';
        if (lastCell) lastGroupVal = lastCell;
      }
      const cells = headers.map((h, idx) => {
        let val = parts[idx] || '';
        if (!val && headers.length <= 5 && idx === lastIdx && lastGroupVal) {
          val = lastGroupVal;
        }
        return { h, val };
      });

      const searchable = compactNormalize(cells.map((c) => c.val).join(' '));
      let matchScore = 0;
      for (const t of queryTerms) {
        if (searchable.includes(t)) matchScore += 1;
      }

      return { rowIdx, cells, matchScore };
    });

    const matchingRows = enrichedRows.filter((r) => r.matchScore > 0);
    // Keep highest-matching rows when a row-level filter applies, else first 40 rows
    let selectedRows;
    if (matchingRows.length > 0) {
      const maxMatch = Math.max(...matchingRows.map((r) => r.matchScore));
      const strongRows = maxMatch >= 2
        ? matchingRows.filter((r) => r.matchScore >= maxMatch - 1)
        : matchingRows;
      selectedRows = strongRows
        .sort((a, b) => b.matchScore - a.matchScore || a.rowIdx - b.rowIdx)
        .slice(0, 45)
        .sort((a, b) => a.rowIdx - b.rowIdx);
    } else {
      selectedRows = enrichedRows.slice(0, 45);
    }

    if (matchingRows.length > 0 && matchingRows.length < enrichedRows.length) {
      output.push(`(Showing ${selectedRows.length} matching rows out of ${enrichedRows.length} total rows)`);
    }

    for (let idx = 0; idx < selectedRows.length; idx++) {
      const row = selectedRows[idx];
      const lineStr = row.cells
        .filter((c) => c.val !== '')
        .map((c) => `${c.h}: ${c.val}`)
        .join(' | ');
      output.push(`[Row ${idx + 1}] ${lineStr}`);
    }
  }

  return output.join('\n');
}

function extractRelevantProseExcerpts(text, questionText, maxChars = 5500) {
  if (text.length <= maxChars) return text;

  const terms = extractSearchTerms(questionText);
  // Split into ~700-char chunks on newline/sentence boundaries
  const paragraphs = text.split(/\n{2,}/).filter((p) => p.trim().length > 0);
  const blocks = paragraphs.length > 3 ? paragraphs : text.match(/[\s\S]{1,700}(?:\s|$)/g) || [text];

  // Always preserve document header/intro
  const header = blocks[0].substring(0, 600);
  if (terms.length === 0) {
    return text.substring(0, maxChars);
  }

  const scored = blocks.slice(1).map((blk, idx) => {
    const lower = blk.toLowerCase();
    let hits = 0;
    for (const t of terms) {
      if (lower.includes(t)) hits += 1;
    }
    return { idx, blk, hits };
  });

  const matched = scored
    .filter((b) => b.hits > 0)
    .sort((a, b) => b.hits - a.hits || a.idx - b.idx);

  if (matched.length === 0) {
    return text.substring(0, maxChars);
  }

  const chosen = [header];
  let len = header.length;
  for (const m of matched) {
    if (len + m.blk.length + 10 > maxChars) break;
    chosen.push(m.blk.trim());
    len += m.blk.length + 2;
  }

  return chosen.join('\n\n');
}

function formatNotesForPrompt(notes, questionText = '', maxTotalChars = 9000) {
  if (!notes || notes.length === 0) return '';

  const chunks = [];
  let used = 0;

  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    const perNoteCap = i === 0 ? 7500 : i === 1 ? 3000 : 1800;
    const remaining = maxTotalChars - used;
    if (remaining <= 400) break;

    const sliceLen = Math.min(perNoteCap, remaining);
    // Normalize legacy escaped newlines and format CSV sheets cleanly
    let normalized = (n.content || '').replace(/\\n/g, '\n');
    if (normalized.includes('[Spreadsheet:') || /^---\s*Sheet/im.test(normalized)) {
      normalized = formatCsvBlock(normalized, questionText);
    } else {
      normalized = extractRelevantProseExcerpts(normalized, questionText, sliceLen);
    }
    const body = normalized.substring(0, sliceLen);
    used += body.length;

    chunks.push(
      `- [${n.subject}] (Source: ${n.subject}, shared ${formatTimeAgo(n.created_at)}):\n  "${body}"`
    );
  }

  return '\nStored Group Notes/Documents:\n' + chunks.join('\n\n');
}

module.exports = {
  retrieveRelevantNotes,
  formatNotesForPrompt,
  formatTimeAgo,
};
