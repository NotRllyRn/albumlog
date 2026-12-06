import Link from "next/link";

import { CoverArt } from "@/components/public/cover-art";

export type EditorialAlbum = {
  id: string;
  slug: string;
  title: string;
  coverPath: string | null;
  coverUrl: string | null;
  releaseYear: number | null;
  rating: number | null;
  artists: { name: string }[];
};

export function EditorialAlbumCard({ album }: { album: EditorialAlbum }) {
  return (
    <Link className="editorial-album-card" href={`/albums/${encodeURIComponent(album.slug)}`}>
      <span className="editorial-cover"><CoverArt album={album} artists={album.artists} /></span>
      <span className="editorial-album-copy">
        <strong>{album.title}</strong>
        <span className="editorial-album-artist">{album.artists.map(({ name }) => name).join(", ") || "Unknown artist"}</span>
        <span className="editorial-album-meta">
          {album.releaseYear && <span>{album.releaseYear}</span>}
          {album.rating !== null && <span>{album.rating.toFixed(1)}/10</span>}
        </span>
      </span>
    </Link>
  );
}
