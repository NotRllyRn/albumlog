# albumlog — Product Requirements Document (PRD)

> **Status**: Scope, stack & architecture locked · Ready for implementation

## 1. Goal

Replace a fragmented multi-service setup (separate frontend, Spotify/Discord tracker bot, metadata CLI, and WordPress CMS) with a **single self-hosted web application** (`albumlog`) that combines:

1. A tactile, interactive public album catalog, listening stats hub, and music discovery graph.
2. An automated Spotify playback tracker, saved-library sync, and background metadata/audio-embedding pipeline.
3. A mobile-friendly Admin CMS & dashboard for reviewing albums, curating lists/posts, and managing metadata.

Built for a single owner first; clean enough for others to self-host.

---

## 2. Users & Authentication

- **Public visitors**: Read-only access to public views + anonymous **likes** on albums and posts (IP + cookie/session rate-limited; persists liked state per browser). No public accounts or comments in v1.
- **Admin (single owner)**: Built-in password login with secure HTTP-only session cookie (deployed behind internal Caddy/Tailscale ingress).

---

## 3. Album Lifecycle & Visibility

Every album moves through a 4-state lifecycle:

1. **`listen_to`** — Synced from Spotify saved library or manually added in Admin. Shown in the Listen-to view, search results (badged as unlistened), and color-coded in the similarity graph.
2. **`in_progress`** — Actively tracked by Spotify playback polling (<90% complete). Visible in Admin with a **Publish now** action.
3. **`pending_review`** — Reached ~90%+ completion (or triggered early via **Publish now**). Appears in the public listened archive with a **"Pending review"** indicator, enters the Admin review queue, and fires a one-way **Discord webhook** linking to the Admin review page.
4. **`reviewed`** — Owner has added rating, review, notes, and/or track highlights in Admin.

Additional controls:
- **`hidden` flag**: Hides specific singles, EPs, or albums from public views while keeping them tracked so Spotify sync does not re-add them.
- **Library removal**: Admin confirmation action to permanently remove an album from the owner's Spotify library (`DELETE /v1/me/albums`) and local database.

---

## 4. Public Features

### 4.1 Record-Shop Catalog & Search
- Keep and refine the tactile **3/5/7 hinged vinyl-sleeve lanes**, 3D sleeve detail view (one finalized layout), light/dark themes, and mobile-first UX.
- Typo-tolerant search + multi-facet filters (artist, genre, release type, rating, explicit, unreleased, release date, listened date).
- Default catalog shows listened albums (`pending_review` + `reviewed`); search also returns `listen_to` matches clearly marked as queued/unlistened.

### 4.2 Artists & Genres Views
- Interactive draggable physics-canvas views for **`/artists`** (portraits) and **`/genres`** (weighted bubbles) linking into filtered catalog results.

### 4.3 Listen-to List & Weighted Random Picker
- Publicly visible queue of saved/planned albums (`listen_to`), separated from the listened archive.
- Interactive **"Pick Random"** control with a Last.fm popularity focus slider (`0–100`).

### 4.4 Obsidian-Style Album Similarity Graph
- Interactive node-link graph combining listened and `listen_to` albums, color-coded by status.
- **Hybrid `pgvector` similarity**: Combines metadata/tag/review embeddings with self-computed **audio embeddings** (`discogs-effnet`, `laion/larger_clap_music`, and `m-a-p/MERT-v1-95M`) so all three models can be compared and blended.
- **External discovery**: Selecting a node can expand cached, on-demand similar albums outside the user's library (via Last.fm / MusicBrainz) as distinct discovery nodes, with 1-click **Add to Listen-to List** (and optional save to Spotify for admin).

### 4.5 Lists & Non-Album Posts
- **Lists**: Ordered/ranked album collections (e.g., AOTY, themed crates) with optional intro text and per-album blurbs.
- **Posts**: Markdown articles supporting embedded/linked album cards from the catalog.

### 4.6 Timestamped History, Stats / Wrapped & Visitor Recaps
- **Timestamped listen events**: Every listen and relisten is stored as a timestamped event (`listen_events`) to display exact listen history on album pages and drive analytics.
- **Stats / Wrapped view**: Interactive public stats (albums per month/year, rating distribution, top artists/genres, release-year spread, filterable by year or all-time).
- **First-time & returning visitor recaps**: Pure browser `localStorage` (`lastVisitedAt`) + `/api/recap?since=` endpoint, always 1-click skippable:
  - First visit: interactive intro ("Is this your first time visiting?").
  - Returning visit (only when new listens exist): "Since you were last here X days ago..." mini-Wrapped.

### 4.7 Live "Now Playing" & "Tune In"
- Displays active Spotify playback as a vinyl cover on a record holder next to a spinning player, with a zero-login **Tune In** control (Spotify Embed iframe, falling back to 30s audio preview + "Open in Spotify" link).
- Idle state shows a cute sleepy-cat-on-record-player animation ("snoozing on music right now").

### 4.8 Anonymous Likes
- Like button on albums and posts, rate-limited by IP + cookie/session, displaying whether the current visitor already liked an item.

---

## 5. Tracker, Enrichment & Background Workers

- **Spotify playback polling & library sync**: Tracks per-track progress, relistens, and saved-album queue. No 75% auto-publish trigger and no interactive Discord bot.
- **Metadata enrichment**:
  - Core pipeline: **Spotify** (playback, queue, tracklists, base artwork), **Last.fm** (tags/genres, popularity, similar releases), **MusicBrainz** (canonical IDs, release dates, manual lookups).
  - On-demand / fallback: **Discogs** and **Apple Music** (manual entries, artwork, additional matching/tags).
- **Background audio embedding pipeline**: Triggered automatically when an album enters `in_progress` (plus backfill for existing/queued albums). Downloads 30s track previews from free public preview APIs (iTunes / Deezer), computes embeddings for all three models (`discogs-effnet`, `larger_clap_music`, `MERT-v1-95M`), and stores album-level vectors in `pgvector` so vectors are ready by review time.
- **Daily artist artwork monitor**: Runs once daily to check Spotify for updated artist profile images; queues before/after comparisons in Admin Dashboard for 1-click Yes/No approval (ignores unchanged artists and locked artwork).
- **Notifications**: One-way Discord webhook fired when an album enters `pending_review`, linking directly to the Admin review page.

---

## 6. Admin CMS & Dashboard

- **Dashboard**: Mobile-friendly hub showing `in_progress` listens (with **Publish now**), `pending_review` inbox, daily artist artwork approval queue (before/after Yes/No), and background job status.
- **Full CRUD**: Edit any album, artist, genre, list, or post directly in the web UI; manually add non-Spotify albums (vinyl, Bandcamp, unreleased).
- **Per-field lock protection**:
  - Provider-fillable fields (tags, genres, release date, tracklist, album cover art, artist artwork, etc.) each have a **lock toggle** (off by default, **automatically locks when manually edited**).
  - Locked fields are skipped by automatic sync and manual "Refresh from provider"; unlocking re-enables provider updates.
  - Editor-owned fields (`rating`, `favorite`, `notes`, `review body`, track `highlights`) are always protected from provider overwrites.

---

## 7. Migration & Retirement

- Build a one-time idempotent importer to migrate all existing WordPress posts (~817), SCF fields, taxonomies, artwork, and tracker SQLite history into `albumlog` once the core app is ready.
- Permanently shut down WordPress after cutover.

---

## 8. Tech Stack & Architecture

- **Web App & Backend (`web`)**: Next.js (App Router), React 19, TypeScript, Tailwind CSS, `shadcn/ui` (Admin CMS, forms, modals, filters) + custom CSS/canvas for the tactile vinyl-sleeve catalog, `/artists` & `/genres` canvases, and similarity graph. Hosts public routes, Admin UI, API routes, Spotify playback poller, metadata enrichment, and daily jobs in one TypeScript codebase.
- **Database (`postgres`)**: PostgreSQL 17 with `pgvector` (4 vector columns: metadata + 3 audio models) and `pg_trgm` (typo-tolerant search), accessed via Drizzle ORM. No Redis in v1; Postgres + lightweight in-memory rate limiting handles sessions, likes, and job queueing.
- **Media Storage**: Local Docker volume (`/data/media`) for cached album covers and artist portraits.
- **Audio Embedder (`embedder`)**: Small Python sidecar in the same repo and Docker Compose stack dedicated solely to running `discogs-effnet`, `laion/larger_clap_music`, and `m-a-p/MERT-v1-95M` on 30s iTunes/Deezer previews. Runs on-demand / only when jobs are queued, loads models sequentially (unloading when idle for near-zero idle RAM), and caps CPU usage (`OMP_NUM_THREADS=2`, low `nice`) for CPU-only LXC execution.
- **Deployment Target**: `dockge-02` (`/opt/stacks/albumlog`), CPU-only LXC, behind existing internal Caddy/Tailscale ingress.

---

## 9. Out of Scope (v1)

- Public user accounts and public comments.
- Downloading or extracting DRM-protected Spotify audio streams (audio embeddings use public 30s preview APIs only).
