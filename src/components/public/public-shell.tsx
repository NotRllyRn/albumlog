"use client";

import { Menu, Moon, Sun, X } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { NowPlayingPill } from "@/components/public/now-playing";
import { SiteMuteButton } from "@/components/public/site-audio";
import { setTheme, useTheme } from "@/components/public/theme";

const VisitorRecap = dynamic(
  () => import("@/components/public/visitor-recap").then((mod) => mod.VisitorRecap),
  { ssr: false },
);

export const publicNav = [
  { href: "/", label: "Albums" },
  { href: "/artists", label: "Artists" },
  { href: "/genres", label: "Genres" },
  { href: "/graph", label: "Graph" },
  { href: "/listen-to", label: "Listen-to" },
  { href: "/stats", label: "Stats" },
] as const;

function isActive(pathname: string, href: string) {
  return href === "/" ? pathname === "/" || pathname.startsWith("/albums/") : pathname === href || pathname.startsWith(href + "/");
}

export function ThemeToggle() {
  const theme = useTheme();
  const next = theme === "dark" ? "light" : "dark";
  return (
    <button type="button" className="icon-btn" onClick={() => setTheme(next)} aria-label={`Switch to ${next} theme`}>
      {theme === "dark" ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />}
    </button>
  );
}

function Wordmark() {
  return (
    <Link href="/" className="wordmark" aria-label="albumlog home">
      <svg className="wordmark-disc" viewBox="0 0 28 28" aria-hidden="true">
        <circle cx="14" cy="14" r="13" fill="currentColor" />
        <circle cx="14" cy="14" r="9.5" fill="none" stroke="var(--paper)" strokeOpacity=".22" />
        <circle cx="14" cy="14" r="6.5" fill="none" stroke="var(--paper)" strokeOpacity=".22" />
        <circle cx="14" cy="14" r="4.2" fill="var(--accent)" />
        <circle cx="14" cy="14" r="1.2" fill="var(--paper)" />
      </svg>
      <span>albumlog</span>
    </Link>
  );
}

export function PublicShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPath, setMenuPath] = useState(pathname);
  const menuButton = useRef<HTMLButtonElement>(null);
  const drawer = useRef<HTMLElement>(null);

  // Close the drawer after navigation (adjusting state during render, per React guidance).
  if (menuPath !== pathname) {
    setMenuPath(pathname);
    setMenuOpen(false);
  }

  useEffect(() => {
    if (!menuOpen) return;
    const returnTo = menuButton.current;
    drawer.current?.querySelector<HTMLElement>("a, button")?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
      returnTo?.focus();
    };
  }, [menuOpen]);

  const links = publicNav.map(({ href, label }) => (
    <Link key={href} href={href} className="nav-link" aria-current={isActive(pathname, href) ? "page" : undefined}>
      {label}
    </Link>
  ));

  return (
    <div className="public-theme">
      <a href="#main" className="skip-link">Skip to content</a>
      <header className="site-header">
        <div className="site-header-inner">
          <Wordmark />
          <nav className="site-nav" aria-label="Primary">{links}</nav>
          <div className="site-actions">
            <NowPlayingPill />
            <SiteMuteButton className="icon-btn" />
            <ThemeToggle />
            <button
              ref={menuButton} type="button" className="icon-btn menu-btn" aria-label="Open menu"
              aria-expanded={menuOpen} aria-controls="site-drawer" onClick={() => setMenuOpen(true)}
            >
              <Menu aria-hidden="true" />
            </button>
          </div>
        </div>
      </header>

      {menuOpen && (
        <div className="drawer-backdrop" onClick={() => setMenuOpen(false)}>
          <nav
            ref={drawer} id="site-drawer" className="site-drawer" aria-label="Primary" role="dialog" aria-modal="true"
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key !== "Tab" || !drawer.current) return;
              const items = [...drawer.current.querySelectorAll<HTMLElement>("a, button")];
              const [first, last] = [items[0], items.at(-1)];
              if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
              else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
            }}
          >
            <div className="site-drawer-head">
              <Wordmark />
              <button type="button" className="icon-btn" aria-label="Close menu" onClick={() => setMenuOpen(false)}>
                <X aria-hidden="true" />
              </button>
            </div>
            <div className="site-drawer-links">{links}</div>
          </nav>
        </div>
      )}

      <main id="main" className="site-main" tabIndex={-1}>{children}</main>
      <VisitorRecap />
      <footer className="site-footer">
        <div className="site-footer-inner">
          <div className="footer-brand">
            <Wordmark />
            <p>Every record played, rated out of 100, and logged.</p>
          </div>
          <nav className="footer-nav" aria-label="Footer">
            {publicNav.map(({ href, label }) => <Link key={href} href={href} className="footer-link">{label}</Link>)}
          </nav>
        </div>
      </footer>
    </div>
  );
}
