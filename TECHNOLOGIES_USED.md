# Technologies Used

**Class Copilot** is built on a modern, lightweight full-stack architecture engineered for sub-5-second group AI responses, strict data isolation, and mobile-first Telegram integration.

---

## Core Tech Stack

| Layer | Technologies | Role in Class Copilot |
|---|---|---|
| **Bot & Backend Runtime** | **Node.js**, **grammY** (`grammy`), **Axios**, **`node-schedule`** | Powers the Telegram group bot, BotFather Privacy Mode workflows, `ForceReply` prompts, inline privacy controls, and automated 24-hour deadline reminders. |
| **AI & Inference Layer** | **Google Gemini** (`@google/genai` — `gemini-3.5-flash-lite`, `gemini-embedding-001`), **Groq** (`groq-sdk` — `openai/gpt-oss-120b`, `meta-llama/llama-prompt-guard-2-86m`), **Ollama** (`qwen2.5:14b`, `nomic-embed-text`) | Multi-provider LLM router supporting mobile-ready `cloud_only` defaults, hybrid fallback, and fail-closed `local_only` KV-cached Cache-Augmented Generation (CAG). |
| **Document & Data Processing** | **`pdf-parse`**, **SheetJS** (`xlsx`), **Crypto (SHA-256 / HMAC)** | Extracts and cleans lecture PDFs, CSVs, and Excel spreadsheets, performs SHA-256 + Jaccard deduplication, scrubs PII, and generates salted `uploader_hash` tokens. |
| **Database & Vector Search** | **Supabase** (`@supabase/supabase-js`), **PostgreSQL**, **`pgvector`** | Stores group-scoped notes, deadlines, past papers, predictions, and `group_settings` with strict `service_role` Row Level Security (RLS), partial indexes, and 768-dim semantic search (`match_notes`). |
| **Frontend & Mini App** | **Next.js 15** (App Router), **React 19**, **TypeScript**, **Tailwind CSS**, **Three.js**, **Telegram WebApp SDK** | Powers the responsive landing page, 3D animated Telegram showcase, group-verified Mini App dashboard (`initData` HMAC-SHA256 + `getChatMember`), Socratic Challenge arena, and standalone zero-DB `/demo` sandbox. |
| **Deployment & Testing** | **Vercel**, **Node.js Security Test Suite** (`test_security.js`) | Hosts the Next.js frontend and serverless API routes on Vercel, backed by a deterministic canary red-team suite verifying PII redaction, injection blocking, fail-closed routing, and `initData` integrity. |

---

## Quick Tag List (For Hackathon Submission Forms)

`Node.js` · `Next.js` · `React` · `TypeScript` · `Tailwind CSS` · `grammY` · `Telegram Bot API` · `Telegram Mini Apps` · `Supabase` · `PostgreSQL` · `pgvector` · `Google Gemini` · `Groq` · `Ollama` · `Three.js` · `Vercel`
