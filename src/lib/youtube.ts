const videoIdPattern = /^[A-Za-z0-9_-]{11}$/;
const playlistIdPattern = /^[A-Za-z0-9_-]{12,64}$/;
const watchHosts = new Set(["youtube.com", "www.youtube.com", "music.youtube.com"]);

export function isYouTubeVideoId(value: string) {
  return value.length === 11 && videoIdPattern.test(value);
}

export function isYouTubePlaylistId(value: string) {
  return value.length >= 12 && value.length <= 64 && playlistIdPattern.test(value);
}

export function youtubeWatchUrl(videoId: string) {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

export function youtubePlaylistUrl(playlistId: string) {
  return `https://www.youtube.com/playlist?list=${playlistId}`;
}

export function normalizeYouTubeUrl(value: string): string | null {
  const input = value.trim();
  if (!/^https:\/\//i.test(input) || /[\s\\]/u.test(input)) return null;
  const url = URL.parse(input);
  if (!url || url.username || url.password || url.port) return null;

  if (url.hostname === "youtu.be") {
    const videoId = url.pathname.slice(1);
    return isYouTubeVideoId(videoId) ? youtubeWatchUrl(videoId) : null;
  }

  if (watchHosts.has(url.hostname) && url.pathname === "/watch") {
    const ids = url.searchParams.getAll("v");
    const videoId = ids.length === 1 ? ids[0] : "";
    return isYouTubeVideoId(videoId) ? youtubeWatchUrl(videoId) : null;
  }

  if (watchHosts.has(url.hostname) && url.pathname === "/playlist") {
    const ids = url.searchParams.getAll("list");
    const playlistId = ids.length === 1 ? ids[0] : "";
    return isYouTubePlaylistId(playlistId) ? youtubePlaylistUrl(playlistId) : null;
  }

  return null;
}

export type YouTubeSearchResult = {
  kind: "video" | "playlist";
  videoId: string | null;
  playlistId: string | null;
  title: string;
  channel: string | null;
  durationSeconds: number | null;
  trackCount: number | null;
  url: string;
  thumbnailUrl: string | null;
};

export type YouTubeChapter = {
  title: string;
  startSeconds: number;
  endSeconds: number;
};

export type YouTubePlaylistItem = {
  videoId: string;
  title: string;
  durationSeconds: number | null;
  url: string;
};

export type YouTubeInspectResult =
  | {
      kind: "video";
      videoId: string;
      title: string;
      channel: string | null;
      durationSeconds: number | null;
      url: string;
      chapters: YouTubeChapter[];
    }
  | {
      kind: "playlist";
      playlistId: string;
      title: string;
      channel: string | null;
      url: string;
      items: YouTubePlaylistItem[];
    };
