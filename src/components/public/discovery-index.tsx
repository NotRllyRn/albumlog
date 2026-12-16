"use client";

import { ChevronLeft, ChevronRight, Search, X } from "lucide-react";
import { forwardRef, useImperativeHandle, useState, type ReactNode } from "react";

import type { AtlasHover } from "@/components/public/atlas-canvas";

export function normalizeName(value: string) {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

export function IndexSearch({ value, onChange, placeholder, label }: {
  value: string; onChange: (value: string) => void; placeholder: string; label: string;
}) {
  return (
    <div className="search-box" role="search">
      <Search className="search-icon" aria-hidden="true" />
      <input
        type="search" className="search-input" value={value} placeholder={placeholder} aria-label={label}
        autoComplete="off" spellCheck={false} onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Escape" && value) { event.preventDefault(); onChange(""); } }}
      />
      {value && (
        <button type="button" className="search-clear" aria-label="Clear search" onClick={() => onChange("")}>
          <X aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

export function ViewToggle<T extends string>({ value, options, onChange }: {
  value: T; options: { value: T; label: string; icon: ReactNode }[]; onChange: (value: T) => void;
}) {
  return (
    <div className="view-toggle" role="group" aria-label="View">
      {options.map((option) => (
        <button
          key={option.value} type="button" className="view-btn" aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
        >
          {option.icon}<span className="view-btn-label">{option.label}</span>
        </button>
      ))}
    </div>
  );
}

export function IndexEmpty({
  query,
  filterLabel,
  emptyTitle = "Nothing logged yet",
  emptyNote = "Catalog entries will appear here once albums are published.",
  onClear,
}: {
  query?: string;
  filterLabel?: string | null;
  emptyTitle?: string;
  emptyNote?: string;
  onClear?: () => void;
}) {
  const trimmed = query?.trim() ?? "";
  const hasQuery = Boolean(trimmed);
  const hasFilter = Boolean(filterLabel);

  if (!hasQuery && !hasFilter) {
    return (
      <div className="empty-state">
        <h2>{emptyTitle}</h2>
        <p>{emptyNote}</p>
      </div>
    );
  }

  const heading = hasQuery && hasFilter
    ? `No matches for “${trimmed}” in ${filterLabel}`
    : hasQuery
      ? `Nothing under “${trimmed}”`
      : `Nothing in ${filterLabel}`;
  const clearLabel = hasQuery && hasFilter
    ? "Clear filters"
    : hasFilter
      ? "Clear filter"
      : "Clear search";

  return (
    <div className="empty-state">
      <h2>{heading}</h2>
      <p>{hasQuery ? "Try a shorter name or clear your active filters." : "Try another genre or view the full catalog."}</p>
      {onClear && (
        <button type="button" className="btn-secondary" onClick={onClear}>{clearLabel}</button>
      )}
    </div>
  );
}

export function AtlasPagination({
  page,
  totalPages,
  start,
  end,
  total,
  noun,
  onPage,
}: {
  page: number;
  totalPages: number;
  start: number;
  end: number;
  total: number;
  noun: string;
  onPage: (next: number) => void;
}) {
  if (total === 0) return null;
  return (
    <nav className="atlas-pagination" aria-label={`${noun} pagination`}>
      <p className="atlas-pagination-range num">
        Showing <strong>{start.toLocaleString("en-US")}–{end.toLocaleString("en-US")}</strong> of{" "}
        <strong>{total.toLocaleString("en-US")}</strong> {total === 1 ? noun : `${noun}s`}
      </p>
      {totalPages > 1 && (
        <div className="atlas-pagination-controls">
          <button
            type="button"
            className="btn-secondary atlas-page-btn"
            disabled={page <= 1}
            onClick={() => onPage(page - 1)}
          >
            <ChevronLeft aria-hidden="true" />
            <span>Prev</span>
          </button>
          <span className="atlas-pagination-status num" aria-current="page">
            {page} / {totalPages}
          </span>
          <button
            type="button"
            className="btn-secondary atlas-page-btn"
            disabled={page >= totalPages}
            onClick={() => onPage(page + 1)}
          >
            <span>Next</span>
            <ChevronRight aria-hidden="true" />
          </button>
        </div>
      )}
    </nav>
  );
}

export type AtlasTooltipHandle = {
  setHover: (hover: AtlasHover) => void;
};

/**
 * Isolated ref-driven map tooltip so pointer hover updates never re-render the
 * parent page tree (or 500+ <select> options). Clamps horizontally and flips
 * below nodes near the top HUD to avoid stage clipping.
 */
export const AtlasHoverTooltip = forwardRef<
  AtlasTooltipHandle,
  {
    selectedId: string | null;
    topInset?: number;
    resolve: (id: string) => { title: string; subtitle: string } | null;
  }
>(function AtlasHoverTooltip({ selectedId, topInset = 76, resolve }, ref) {
  const [hover, setHover] = useState<AtlasHover>(null);
  useImperativeHandle(ref, () => ({ setHover }), []);

  if (!hover || hover.id === selectedId) return null;
  const info = resolve(hover.id);
  if (!info) return null;

  const halfMaxW = 124;
  const clampedX = Math.max(halfMaxW, Math.min(hover.width - halfMaxW, hover.x));
  const flipBelow = hover.y - hover.r - 60 < topInset;
  const top = flipBelow
    ? Math.min(hover.height - 54, hover.y + hover.r + 12)
    : Math.max(topInset, hover.y - hover.r - 12);

  return (
    <div
      className={`graph-tooltip ${flipBelow ? "is-below" : ""}`}
      style={{ left: clampedX, top }}
      aria-hidden="true"
    >
      <strong>{info.title}</strong>
      <span>{info.subtitle}</span>
    </div>
  );
});

export function plural(count: number, word: string) {
  return `${count.toLocaleString("en-US")} ${word}${count === 1 ? "" : "s"}`;
}
