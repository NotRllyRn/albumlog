"use client";

import { Search, X } from "lucide-react";
import type { ReactNode } from "react";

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

export function IndexEmpty({ query, onClear }: { query: string; onClear: () => void }) {
  return (
    <div className="empty-state">
      <h2>Nothing under “{query}”</h2>
      <p>Try a shorter name or a different spelling.</p>
      <button type="button" className="btn-secondary" onClick={onClear}>Clear search</button>
    </div>
  );
}

export function plural(count: number, word: string) {
  return `${count.toLocaleString("en-US")} ${word}${count === 1 ? "" : "s"}`;
}
