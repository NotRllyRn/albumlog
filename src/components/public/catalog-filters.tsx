"use client";

import { Check, X } from "lucide-react";
import { useId, useState } from "react";

import type { CatalogFacets } from "@/components/public/types";
import { Slider } from "@/components/ui/slider";
import { drawerDefaults, releaseTypeLabels, type CatalogFilters } from "@/lib/catalog-filters";

type Option = { slug: string; name: string };
type Update = (patch: Partial<CatalogFilters>) => void;

function FacetPicker({ label, options, selected, onChange }: {
  label: string; options: Option[]; selected: string[]; onChange: (slugs: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const id = useId();
  const needle = query.trim().toLowerCase();
  const chosen = new Set(selected);
  // Selected first, then alphabetical; cap the list so huge libraries stay snappy.
  const shown = options
    .filter((option) => !needle || option.name.toLowerCase().includes(needle))
    .sort((a, b) => Number(chosen.has(b.slug)) - Number(chosen.has(a.slug)))
    .slice(0, 60);

  return (
    <fieldset className="filter-group">
      <legend className="filter-label">
        {label}{selected.length > 0 && <span className="filter-label-count">{selected.length}</span>}
      </legend>
      {options.length > 8 && (
        <input
          id={id} type="search" className="field facet-search" placeholder={`Find ${label.toLowerCase()}`}
          aria-label={`Find ${label.toLowerCase()}`} value={query} onChange={(event) => setQuery(event.target.value)}
        />
      )}
      <div className="facet-list">
        {shown.map((option) => {
          const on = chosen.has(option.slug);
          return (
            <button
              key={option.slug} type="button" className="facet-option" aria-pressed={on}
              onClick={() => onChange(on ? selected.filter((slug) => slug !== option.slug) : [...selected, option.slug])}
            >
              <span className="facet-check" aria-hidden="true">{on && <Check />}</span>
              <span className="facet-name">{option.name}</span>
            </button>
          );
        })}
        {!shown.length && <p className="facet-empty">No {label.toLowerCase()} match.</p>}
      </div>
    </fieldset>
  );
}

function DateRange({ label, from, to, onChange }: {
  label: string; from: string; to: string; onChange: (from: string, to: string) => void;
}) {
  return (
    <fieldset className="filter-group">
      <legend className="filter-label">{label}</legend>
      <div className="date-range">
        <input type="date" className="field" aria-label={`${label} from`} value={from} max={to || undefined}
          onChange={(event) => onChange(event.target.value, to)} />
        <span aria-hidden="true">→</span>
        <input type="date" className="field" aria-label={`${label} to`} value={to} min={from || undefined}
          onChange={(event) => onChange(from, event.target.value)} />
      </div>
    </fieldset>
  );
}

export function FilterDrawer({ id, filters, facets, update }: {
  id: string; filters: CatalogFilters; facets: CatalogFacets; update: Update;
}) {
  const ratingValue = [filters.ratingMin ?? 0, filters.ratingMax ?? 100];
  return (
    <div id={id} className="filter-drawer" role="region" aria-label="Filters">
      <div className="filter-grid">
        <FacetPicker label="Artists" options={facets.artists} selected={filters.artist} onChange={(artist) => update({ artist })} />
        <FacetPicker label="Genres" options={facets.genres} selected={filters.genre} onChange={(genre) => update({ genre })} />
        <div className="filter-stack">
          <fieldset className="filter-group">
            <legend className="filter-label">Release type</legend>
            <div className="seg-row">
              {[null, ...facets.releaseTypes].map((type) => (
                <button key={type ?? "all"} type="button" className="pill" aria-pressed={filters.releaseType === type}
                  onClick={() => update({ releaseType: type })}>
                  {type ? releaseTypeLabels[type] ?? type : "All"}
                </button>
              ))}
            </div>
          </fieldset>
          <fieldset className="filter-group">
            <legend className="filter-label">
              Rating <span className="filter-readout">{ratingValue[0]} – {ratingValue[1]}</span>
            </legend>
            <Slider
              className="rating-slider" min={0} max={100} step={1} minStepsBetweenThumbs={0} value={ratingValue}
              aria-label="Rating range"
              onValueChange={([min, max]) => update({ ratingMin: min > 0 ? min : null, ratingMax: max < 100 ? max : null })}
            />
          </fieldset>
          <fieldset className="filter-group">
            <legend className="filter-label">Only show</legend>
            <div className="seg-row">
              <button type="button" className="pill" aria-pressed={filters.favorite} onClick={() => update({ favorite: !filters.favorite })}>
                Favorites
              </button>
              <button type="button" className="pill" aria-pressed={filters.includeListenTo} onClick={() => update({ includeListenTo: !filters.includeListenTo })}>
                Incl. Listen-to
              </button>
              <button type="button" className="pill" aria-pressed={filters.explicit} onClick={() => update({ explicit: !filters.explicit })}>
                Explicit
              </button>
              <button type="button" className="pill" aria-pressed={filters.unreleased} onClick={() => update({ unreleased: !filters.unreleased })}>
                Unreleased
              </button>
            </div>
          </fieldset>
        </div>
        <div className="filter-stack">
          <DateRange label="Released" from={filters.releaseFrom} to={filters.releaseTo}
            onChange={(releaseFrom, releaseTo) => update({ releaseFrom, releaseTo })} />
          <DateRange label="Listened" from={filters.listenedFrom} to={filters.listenedTo}
            onChange={(listenedFrom, listenedTo) => update({ listenedFrom, listenedTo })} />
        </div>
      </div>
    </div>
  );
}

type Chip = { key: string; label: string; clear: Partial<CatalogFilters> };

function rangeLabel(from: string, to: string) {
  return from && to ? `${from} → ${to}` : from ? `from ${from}` : `until ${to}`;
}

export function activeChips(filters: CatalogFilters, facets: CatalogFacets): Chip[] {
  const name = (list: Option[], slug: string) => list.find((option) => option.slug === slug)?.name ?? slug;
  const chips: Chip[] = [
    ...filters.artist.map((slug) => ({
      key: `artist:${slug}`, label: name(facets.artists, slug), clear: { artist: filters.artist.filter((s) => s !== slug) },
    })),
    ...filters.genre.map((slug) => ({
      key: `genre:${slug}`, label: name(facets.genres, slug), clear: { genre: filters.genre.filter((s) => s !== slug) },
    })),
  ];
  if (filters.releaseType) {
    chips.push({ key: "type", label: releaseTypeLabels[filters.releaseType] ?? filters.releaseType, clear: { releaseType: null } });
  }
  if (filters.ratingMin !== null || filters.ratingMax !== null) {
    chips.push({
      key: "rating", label: `Rated ${filters.ratingMin ?? 0}–${filters.ratingMax ?? 100}`,
      clear: { ratingMin: null, ratingMax: null },
    });
  }
  if (filters.favorite) chips.push({ key: "favorite", label: "Favorites", clear: { favorite: false } });
  if (filters.includeListenTo) chips.push({ key: "includeListenTo", label: "Incl. Listen-to", clear: { includeListenTo: false } });
  if (filters.explicit) chips.push({ key: "explicit", label: "Explicit", clear: { explicit: false } });
  if (filters.unreleased) chips.push({ key: "unreleased", label: "Unreleased", clear: { unreleased: false } });
  if (filters.releaseFrom || filters.releaseTo) {
    chips.push({ key: "released", label: `Released ${rangeLabel(filters.releaseFrom, filters.releaseTo)}`, clear: { releaseFrom: "", releaseTo: "" } });
  }
  if (filters.listenedFrom || filters.listenedTo) {
    chips.push({ key: "listened", label: `Listened ${rangeLabel(filters.listenedFrom, filters.listenedTo)}`, clear: { listenedFrom: "", listenedTo: "" } });
  }
  return chips;
}

export function ActiveChips({ chips, update }: { chips: Chip[]; update: Update }) {
  if (!chips.length) return null;
  return (
    <ul className="chips" aria-label="Active filters">
      {chips.map((chip) => (
        <li key={chip.key}>
          <button type="button" className="chip" onClick={() => update(chip.clear)} aria-label={`Remove filter ${chip.label}`}>
            {chip.label} <X aria-hidden="true" />
          </button>
        </li>
      ))}
      <li>
        <button type="button" className="text-btn" onClick={() => update(drawerDefaults)}>
          Clear filters
        </button>
      </li>
    </ul>
  );
}
