# albumlog

Single self-hosted app combining a tactile public album catalog, Spotify listening tracker, hybrid `pgvector` similarity graph, and Admin CMS. See [docs/PRD.md](docs/PRD.md).

## Stack

- **Web / API / Poller**: Next.js (App Router), React 19, TypeScript, Tailwind CSS, shadcn/ui, Drizzle ORM
- **Database**: PostgreSQL 17 (`pgvector`, `pg_trgm`)
- **Audio Embedder**: On-demand Python sidecar (`discogs-effnet`, `larger_clap_music`, `MERT-v1-95M`; CPU-only, `OMP_NUM_THREADS=2`, low `nice`)

## Commands

- Install with Node.js 22.12+ and pnpm 9.15.9 using `pnpm install --frozen-lockfile`.
- Start the dev database with `docker compose up -d --wait postgres`. For host commands, export `DATABASE_URL=postgresql://albumlog:albumlog@127.0.0.1:5435/albumlog` with the dev defaults.
- Generate migrations with `pnpm db:generate` and apply them with `pnpm db:migrate`.
- Start Next.js with `pnpm dev`. Run the built app with `pnpm build && pnpm start`.
- Validate Compose with `docker compose --profile embedder config --quiet`. Start the stack with `docker compose up --build -d --wait`. The web container applies migrations at startup.
- Check service health with `curl -fsS http://127.0.0.1:3000/api/health`.

## Deploy Target

- **Host**: `doco3` (`dockge-03`, `10.17.40.6`, CPU-only LXC; read `/opt/stacks/AGENTS.md` before any server change)
- **Stack path**: `/opt/stacks/albumlog`
- **Deploy**: `docker compose -f docker-compose.yml -f docker-compose.prod.yml up --build -d --wait`

## Done Check

Run `pnpm typecheck && pnpm lint && pnpm test && pnpm build && docker compose --profile embedder config --quiet`, then review `git diff` before committing. When changing migrations, apply them to a clean PostgreSQL database and check the health endpoint. Run the embedder tests when changing `embedder/` once its worker lands.
