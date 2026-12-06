export function editorialExcerpt(value: string, limit = 190) {
  const compact = value.replace(/\s+/g, " ").trim();
  const characters = Array.from(compact);
  return characters.length > limit ? characters.slice(0, limit - 1).join("").trimEnd() + "…" : compact;
}

export function readingTime(body: string) {
  const words = body.trim().split(/\s+/u).filter(Boolean).length;
  return Math.max(1, Math.ceil(words / 220));
}

const postDate = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });

export function formatPostDate(date: Date) {
  return postDate.format(date);
}
