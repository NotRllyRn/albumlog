export async function claimSlug<T>(name: string, fallback: string, insert: (slug: string) => Promise<T | undefined>) {
  const base = name.normalize("NFKD").toLowerCase().replace(/\p{Mark}/gu, "")
    .replace(/[^\p{Letter}\p{Number}]+/gu, "-").slice(0, 230).replace(/^-|-$/g, "") || fallback;
  for (let index = 1; ; index++) {
    const row = await insert(index === 1 ? base : `${base}-${index}`);
    if (row) return row;
  }
}
