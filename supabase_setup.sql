-- =========================================================================
-- CLASS COPILOT — Supabase Database Schema Setup
-- Run this in your Supabase SQL Editor (https://supabase.com/dashboard)
-- =========================================================================

-- Enable the pgvector extension to work with AI vector embeddings
create extension if not exists vector;

-- 1. Create Class Notes Table
create table if not exists public.notes (
  id bigserial primary key,
  chat_id text not null,
  subject text not null,
  content text not null,
  content_hash text not null,
  embedding vector(768), -- Dimension 768 matching gemini-embedding-001
  created_at timestamp with time zone default timezone('utc'::text, now()) not null
);

-- Index for fast filtering by chat
create index if not exists idx_notes_chat_id on public.notes(chat_id);
create index if not exists idx_notes_content_hash on public.notes(chat_id, content_hash);

-- 2. Create Deadlines Table
create table if not exists public.deadlines (
  id bigserial primary key,
  chat_id text not null,
  due_date timestamp with time zone,
  description text not null,
  original_text text,
  reminder_sent boolean default false not null,
  created_at timestamp with time zone default timezone('utc'::text, now()) not null
);

-- Index for fast deadline queries
create index if not exists idx_deadlines_chat_due on public.deadlines(chat_id, due_date);

-- 3. Create Past Papers Table
create table if not exists public.past_papers (
  id bigserial primary key,
  chat_id text not null,
  subject text not null,
  year text not null,
  raw_text text not null,
  created_at timestamp with time zone default timezone('utc'::text, now()) not null
);

-- Index for fast past paper lookups
create index if not exists idx_past_papers_chat_sub on public.past_papers(chat_id, subject);

-- 4. Create Predictions Table
create table if not exists public.predictions (
  id bigserial primary key,
  chat_id text not null,
  subject text not null,
  predicted_topics jsonb not null, -- Array of {topic, appears_in_papers, confidence, example_question}
  papers_analyzed integer not null,
  created_at timestamp with time zone default timezone('utc'::text, now()) not null
);

-- Index for predictions
create index if not exists idx_predictions_chat_sub on public.predictions(chat_id, subject);

-- 5. Create RPC match_notes function for pgvector similarity search
drop function if exists public.match_notes(vector, text, double precision, integer);
create or replace function public.match_notes (
  query_embedding vector(768),
  match_chat_id text,
  match_threshold float,
  match_count int
)
returns table (
  id bigint,
  subject text,
  content text,
  created_at timestamp with time zone,
  similarity float
)
language plpgsql
as $$
begin
  return query
  select
    notes.id::bigint,
    notes.subject,
    notes.content,
    notes.created_at,
    1 - (notes.embedding <=> query_embedding) as similarity
  from public.notes
  where notes.chat_id = match_chat_id
    and 1 - (notes.embedding <=> query_embedding) > match_threshold
  order by notes.embedding <=> query_embedding
  limit match_count;
end;
$$;

-- Enable Row Level Security (RLS) bypass or grant read/write access to anon/service_role
-- Grant permissions for backend access
alter table public.notes enable row level security;
alter table public.deadlines enable row level security;
alter table public.past_papers enable row level security;
alter table public.predictions enable row level security;

-- Create permissive policies for anon/authenticated users to read (for dashboard display)
-- and restrict write/full control exclusively to service_role (backend bot & server API routes)
drop policy if exists "Allow public read access to notes" on public.notes;
drop policy if exists "Allow public read access to deadlines" on public.deadlines;
drop policy if exists "Allow public read access to past_papers" on public.past_papers;
drop policy if exists "Allow public read access to predictions" on public.predictions;

create policy "Allow public read access to notes" on public.notes for select to anon, authenticated using (true);
create policy "Allow public read access to deadlines" on public.deadlines for select to anon, authenticated using (true);
create policy "Allow public read access to past_papers" on public.past_papers for select to anon, authenticated using (true);
create policy "Allow public read access to predictions" on public.predictions for select to anon, authenticated using (true);

drop policy if exists "Allow service_role full control on notes" on public.notes;
drop policy if exists "Allow service_role full control on deadlines" on public.deadlines;
drop policy if exists "Allow service_role full control on past_papers" on public.past_papers;
drop policy if exists "Allow service_role full control on predictions" on public.predictions;

create policy "Allow service_role full control on notes" on public.notes for all to service_role using (true) with check (true);
create policy "Allow service_role full control on deadlines" on public.deadlines for all to service_role using (true) with check (true);
create policy "Allow service_role full control on past_papers" on public.past_papers for all to service_role using (true) with check (true);
create policy "Allow service_role full control on predictions" on public.predictions for all to service_role using (true) with check (true);

-- 6. Create Socratic Challenges Table
CREATE TABLE if not exists public.challenges (
  id SERIAL PRIMARY KEY,
  student_id TEXT NOT NULL,
  concept TEXT NOT NULL,
  source_note_id INT,
  student_answer TEXT NOT NULL,
  ai_challenge TEXT NOT NULL,
  student_defense TEXT,
  evaluation TEXT,
  understood BOOLEAN,
  mastery_score INT,
  strictness TEXT DEFAULT 'medium',
  prior_score INT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- RLS for challenges: strictly restricted to backend server API routes (service_role)
alter table public.challenges enable row level security;
drop policy if exists "Allow public read access to challenges" on public.challenges;
drop policy if exists "Allow public insert access to challenges" on public.challenges;
drop policy if exists "Allow public update access to challenges" on public.challenges;
drop policy if exists "Allow service_role full control on challenges" on public.challenges;
create policy "Allow service_role full control on challenges" on public.challenges for all to service_role using (true) with check (true);

-- 7. Create Socratic Settings Table (server-controlled strictness)
CREATE TABLE if not exists public.socratic_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  strictness TEXT NOT NULL DEFAULT 'medium' CHECK (strictness IN ('lenient', 'medium', 'strict')),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW() NOT NULL
);

alter table public.socratic_settings enable row level security;
drop policy if exists "Allow service_role full control on socratic_settings" on public.socratic_settings;
create policy "Allow service_role full control on socratic_settings" on public.socratic_settings for all to service_role using (true) with check (true);
