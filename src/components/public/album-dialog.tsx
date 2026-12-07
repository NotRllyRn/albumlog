"use client";

import { useEffect, useRef } from "react";

import { AlbumDetail, type DetailLinks } from "@/components/public/album-detail";
import type { AlbumDetailData, CatalogAlbum } from "@/components/public/types";

const focusable = 'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * Native modal <dialog>: the top layer makes the page inert. On top of that we trap Tab inside,
 * close on Escape, and send focus back to the sleeve that opened it.
 */
export function AlbumDialog({ album, detail, error, onClose, returnFocus, links, nav }: {
  album: CatalogAlbum;
  detail: AlbumDetailData | null;
  error: string | null;
  onClose: () => void;
  returnFocus: () => HTMLElement | null;
  links: DetailLinks;
  nav: { prev?: () => void; next?: () => void };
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
        // The shell is transparent, so its empty layout boxes around the sleeve count as the backdrop too.
        const target = event.target as HTMLElement;
        if (target === event.currentTarget || target.matches(".detail-sheet, .detail-stage")) close.current();
      }}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft" && nav.prev && !(event.target instanceof HTMLInputElement)) nav.prev();
        else if (event.key === "ArrowRight" && nav.next && !(event.target instanceof HTMLInputElement)) nav.next();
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
        <AlbumDetail album={album} detail={detail} titleId="album-dialog-title" links={links} nav={nav} onClose={onClose} />
      )}
    </dialog>
  );
}
