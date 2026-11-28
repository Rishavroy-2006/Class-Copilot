/**
 * Re-embeds all rows in public.notes using the active embedding provider
 * (e.g., local Ollama nomic-embed-text when OLLAMA_BASE_URL is configured,
 * or Gemini gemini-embedding-001 when OLLAMA_BASE_URL is unset).
 */
require('dotenv').config({ quiet: true });
const supabase = require('../supabaseClient');
const { embedText } = require('../llmRouter');

async function reembedAllNotes() {
  const { data: notes, error } = await supabase
    .from('notes')
    .select('id, subject, content')
    .order('id', { ascending: true });

  if (error) {
    console.error('Failed to fetch notes:', error.message);
    process.exit(1);
  }

  console.log(`Found ${notes.length} notes to re-embed...`);
  let updated = 0;

  for (const note of notes) {
    const vector = await embedText(`${note.subject}\n${note.content}`, 'document');
    if (!vector) {
      console.error(`Failed to generate embedding for note id=${note.id} (${note.subject}). Aborting.`);
      process.exit(1);
    }

    const { error: updateErr } = await supabase
      .from('notes')
      .update({ embedding: vector })
      .eq('id', note.id);

    if (updateErr) {
      console.error(`Failed to update note id=${note.id}:`, updateErr.message);
      process.exit(1);
    }

    updated += 1;
    console.log(`[${updated}/${notes.length}] Re-embedded note id=${note.id} (${note.subject})`);
  }

  console.log(`Done. Re-embedded ${updated} notes.`);
}

reembedAllNotes();
