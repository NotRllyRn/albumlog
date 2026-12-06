"use client";

import { useEffect, useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export type AlbumChoice = {
  id: string;
  title: string;
  slug: string;
  coverPath: string | null;
  coverUrl: string | null;
  releaseYear: number | null;
  rating: number | null;
  artistName?: string | null;
  artists?: { name: string }[];
};

export function EditorialAlbumPicker({ label, onChoose, publicOnly = false, excluded = [] }: {
  label: string; onChoose: (album: AlbumChoice) => void; publicOnly?: boolean; excluded?: string[];
}) {
  const id = useId();
  const [search, setSearch] = useState("");
  const term = search.trim();
  const [result, setResult] = useState<{ term: string; albums: AlbumChoice[]; error?: string } | null>(null);

  useEffect(() => {
    if (!term) return;
    const controller = new AbortController();
    const params = new URLSearchParams(publicOnly
      ? { q: term, limit: "12", includeListenTo: "true" }
      : { search: term, limit: "12" });
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(`/api/${publicOnly ? "catalog" : "admin/albums"}?${params}`, { signal: controller.signal });
        if (!response.ok) throw new Error("Search failed.");
        const data: { albums: AlbumChoice[] } = await response.json();
        if (!controller.signal.aborted) setResult({ term, albums: data.albums });
      } catch {
        if (!controller.signal.aborted) setResult({ term, albums: [], error: "Couldn’t search the catalog." });
      }
    }, 250);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [term, publicOnly]);

  const current = result?.term === term ? result : null;
  const choices = current?.albums.filter((album) => !excluded.includes(album.id)) ?? [];
  return (
    <div className="grid gap-2">
      <label htmlFor={id} className="font-medium">{label}</label>
      <Input id={id} maxLength={200} value={search} placeholder="Search album or artist" onChange={(event) => setSearch(event.target.value)} onKeyDown={(event) => {
        if (event.key === "Enter") event.preventDefault();
      }} />
      {term && (
        <>
          <p className="text-xs text-muted-foreground" role="status">
            {current?.error ?? (current ? (choices.length ? `${choices.length} matches` : "No matches.") : "Searching…")}
          </p>
          {choices.length > 0 && (
            <ul className="grid max-h-60 gap-1 overflow-auto rounded-md border border-border p-1" aria-label="Catalog matches">
              {choices.map((album) => (
                <li key={album.id}>
                  <Button
                    type="button" variant="ghost"
                    className="h-auto min-h-9 w-full justify-start whitespace-normal text-left wrap-anywhere"
                    onClick={() => {
                      onChoose(album);
                      setSearch("");
                    }}
                  >
                    {album.title}{(album.artistName || album.artists?.length) ? ` · ${album.artistName ?? album.artists?.map(({ name }) => name).join(", ")}` : ""}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
