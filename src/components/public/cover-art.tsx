"use client";

import { useState } from "react";

import { mediaUrl, type ThumbnailWidth } from "@/lib/media-path";

type CoverSource = { slug: string; title: string; coverPath: string | null; coverUrl: string | null };
type Credit = { name: string };

export function coverSrc(album: Pick<CoverSource, "coverPath" | "coverUrl">, thumbWidth?: ThumbnailWidth) {
  return mediaUrl(album.coverPath, thumbWidth) ?? (album.coverUrl?.startsWith("https://") ? album.coverUrl : null);
}

export function artistLine(artists: Credit[]) {
  return artists.map(({ name }) => name).join(", ") || "Unknown artist";
}

/** Stable hue per album so fallback sleeves and vinyl labels look printed, not random per render. */
export function albumHue(slug: string) {
  let hash = 0;
  for (const char of slug) hash = (hash * 31 + char.codePointAt(0)!) | 0;
  return Math.abs(hash) % 360;
}

export function CoverArt({ album, artists, eager = false, sizes, thumbWidth }: {
  album: CoverSource; artists: Credit[]; eager?: boolean; sizes?: string; thumbWidth?: ThumbnailWidth;
}) {
  const src = coverSrc(album, thumbWidth);
  const [failed, setFailed] = useState<string | null>(null);

  if (!src || failed === src) {
    const hue = albumHue(album.slug);
    return (
      <span className="cover-fallback" style={{ "--hue": hue } as React.CSSProperties} aria-hidden="true">
        <span className="cover-fallback-title">{album.title}</span>
        <span className="cover-fallback-artist">{artistLine(artists)}</span>
      </span>
    );
  }
  return (
    // Covers come from /api/media or allow-listed CDNs; plain <img> keeps the standalone build free of image optimization.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      className="cover-img" src={src} alt="" sizes={sizes} draggable={false}
      loading={eager ? "eager" : "lazy"} decoding="async" fetchPriority={eager ? "high" : "auto"}
      onError={() => setFailed(src)}
    />
  );
}

export function VinylDisc({ album, className = "" }: { album: CoverSource; className?: string }) {
  const src = coverSrc(album);
  return (
    <div className={`vinyl ${className}`} style={{ "--hue": albumHue(album.slug) } as React.CSSProperties} aria-hidden="true">
      <div className="vinyl-label" style={src ? { backgroundImage: `url("${src.replace(/["\\\n]/g, encodeURIComponent)}")` } : undefined} />
    </div>
  );
}
