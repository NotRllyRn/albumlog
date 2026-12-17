"use client";

import { useEffect, useRef } from "react";

import { AlbumDetail, type DetailLinks } from "@/components/public/album-detail";
import type { AlbumDetailData, CatalogAlbum, SimilarAlbumMatch } from "@/components/public/types";

const focusable = 'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * Native modal <dialog>: the top layer makes the page inert. On top of that we trap Tab inside,
 * close on Escape, and send focus back to the sleeve that opened it.
 */
export function AlbumDialog({ album, detail, error, onClose, onNavigate, returnFocus, links, nav, back, onSelectAlbum }: {
  album: CatalogAlbum;
  detail: AlbumDetailData | null;
  error: string | null;
  onClose: () => void;
  onNavigate?: () => void;
  returnFocus: () => HTMLElement | null;
  links: DetailLinks;
  nav: { prev?: () => void; next?: () => void };
  back?: { label: string; onClick: () => void };
  onSelectAlbum?: (album: SimilarAlbumMatch) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose);
  const restore = useRef(returnFocus);

  useEffect(() => {
    close.current = onClose;
    restore.current = returnFocus;
  });

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.scrollTo({ top: 0 });
    // Clicking a similar card swaps albums and unmounts the card button; pull stray focus back into the dialog.
    if (document.activeElement === document.body || !element.contains(document.activeElement)) {
      element.focus({ preventScroll: true });
    }
  }, [album.id]);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    element.showModal();
    // Focus the dialog itself, not the close button: a programmatic focus on a button reads as
    // :focus-visible in Chromium when the page had no prior input, so a ring flashed on open.
    // Tab still reaches the bar's buttons first.
    element.focus();
    document.documentElement.classList.add("has-dialog");
    return () => {
      element.close();
      document.documentElement.classList.remove("has-dialog");
      const target = restore.current() ?? opener;
      target?.focus({ preventScroll: true });
    };
  }, []);

  return (
    <dialog
      ref={dialog} className="album-dialog" aria-labelledby="album-dialog-title" tabIndex={-1}
      onCancel={(event) => {
        event.preventDefault();
        close.current();
      }}
      onClick={(event) => {
        // The shell is transparent, so empty layout boxes outside the card/shelf count as the backdrop.
        const target = event.target as HTMLElement;
        if (target === event.currentTarget || target.matches(".detail-stack, .detail-sheet, .detail-stage")) {
          close.current();
        }
      }}
      onKeyDown={(event) => {
        const target = event.target as HTMLElement;
        const inShelf = Boolean(target.closest(".similar-grid"));
        if (!inShelf && event.key === "ArrowLeft" && nav.prev && !(target instanceof HTMLInputElement)) nav.prev();
        else if (!inShelf && event.key === "ArrowRight" && nav.next && !(target instanceof HTMLInputElement)) nav.next();
        else if (event.key === "Tab") {
          const items = [...event.currentTarget.querySelectorAll<HTMLElement>(focusable)].filter((item) => item.offsetParent);
          const [first, last] = [items[0], items.at(-1)];
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
        }
      }}
    >
      {error ? (
        <div className="dialog-error" role="alert">
          <p id="album-dialog-title">{error}</p>
          <button type="button" className="btn-secondary close-btn" onClick={onClose}>Back to the crate</button>
        </div>
      ) : (
        <AlbumDetail
          album={album} detail={detail} titleId="album-dialog-title"
          links={links} nav={nav} back={back} onClose={onClose} onNavigate={onNavigate} onSelectAlbum={onSelectAlbum}
        />
      )}
    </dialog>
  );
}
