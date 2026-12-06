# albumlog

Single self-hosted app combining a tactile public album catalog, Spotify listening tracker, hybrid `pgvector` similarity graph, and Admin CMS. See [docs/PRD.md](docs/PRD.md).

## Stack

- **Web / API / Poller**: Next.js (App Router), React 19, TypeScript, Tailwind CSS, shadcn/ui, Drizzle ORM
- **Database**: PostgreSQL 17 (`pgvector`, `pg_trgm`)
- **Audio Embedder**: On-demand Python sidecar (`discogs-effnet`, `larger_clap_music`, `MERT-v1-95M`; CPU-only, `OMP_NUM_THREADS=2`, low `nice`)

## Commands

*(Update once Issue #1 app scaffold lands.)*

- Dev: `pnpm dev`
- Typecheck / lint / test: `pnpm typecheck && pnpm lint && pnpm test`
- Compose: `docker compose up --build -d`

## Deploy Target

- **Host**: `dockge-02` (CPU-only LXC; read `/opt/stacks/AGENTS.md` before any server change)
- **Stack path**: `/opt/stacks/albumlog`
- **Deploy**: `docker compose up --build -d`

## Done Check

Run typecheck, lint, tests, and build (plus embedder tests when touching `embedder/`), then review `git diff` before committing.
