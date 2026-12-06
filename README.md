# albumlog

A self-hosted web app for tracking album listening, writing reviews, and browsing a personal album archive.

## Status

Scope, stack, and architecture defined in [docs/PRD.md](docs/PRD.md). Currently in initial scaffolding.

This project consolidates a previous multi-service setup (separate frontend, Spotify/Discord tracker, and WordPress CMS) into a single application.

## Planned features

- **Album catalog & discovery**: Tactile record-shop vinyl browser, mobile-friendly UI, typo-tolerant search, `/artists` and `/genres` canvases, and an Obsidian-style similarity graph backed by `pgvector` (metadata + audio embeddings).
- **Listening tracker**: Spotify playback polling, saved-album listen-to list with weighted random picker, timestamped listen history, live now-playing widget, and multi-provider metadata enrichment.
- **Built-in CMS & admin UI**: In-app editing for albums, artists, genres, curated lists, and Markdown posts, with per-field override locks and a mobile-friendly review dashboard.
- **Stats & recaps**: Interactive Wrapped-style stats and skippable first-time / since-last-visit visitor recaps.
- **Unified storage**: One backend and database for album metadata, editorial content, vectors, and cover artwork.

## Tech stack

- **Web & API**: Next.js (App Router), React 19, TypeScript, Tailwind CSS, shadcn/ui
- **Database**: PostgreSQL 17 (`pgvector`, `pg_trgm`) + Drizzle ORM
- **Media storage**: Local Docker volume
- **Audio embedder**: On-demand Python sidecar (`discogs-effnet`, `laion/larger_clap_music`, `m-a-p/MERT-v1-95M`)
