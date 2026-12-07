const videoIdPattern = /^[A-Za-z0-9_-]{11}$/;
const watchHosts = new Set(["youtube.com", "www.youtube.com", "music.youtube.com"]);

export function isYouTubeVideoId(value: string) {
  return value.length === 11 && videoIdPattern.test(value);
}

export function youtubeWatchUrl(videoId: string) {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

export function normalizeYouTubeUrl(value: string): string | null {
  const input = value.trim();
  if (!/^https:\/\//i.test(input) || /[\s\\]/u.test(input)) return null;
  const url = URL.parse(input);
  if (!url || url.username || url.password || url.port) return null;

  let videoId = "";
  if (url.hostname === "youtu.be") {
    videoId = url.pathname.slice(1);
  } else if (watchHosts.has(url.hostname) && url.pathname === "/watch") {
    const ids = url.searchParams.getAll("v");
    if (ids.length === 1) [videoId] = ids;
  }
  return isYouTubeVideoId(videoId) ? youtubeWatchUrl(videoId) : null;
}

export type YouTubeSearchResult = {
  videoId: string;
  title: string;
  channel: string | null;
  durationSeconds: number | null;
  url: string;
  thumbnailUrl: string;
};
