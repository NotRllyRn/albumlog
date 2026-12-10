"use client";

import {
  Disc3, ExternalLink, FileText, Heart, Layers2, LayoutDashboard, List, LogOut, PanelsTopLeft, Plus, Tags, UsersRound,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { AdminBrand } from "@/components/admin/admin-brand";
import {
  applyAdminViewSnapshot,
  captureAdminViewSnapshot,
  loadAdminViewSnapshot,
} from "@/components/admin/admin-nav-state";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const destinations = [
  { href: "/admin", label: "Dashboard", icon: LayoutDashboard },
  { href: "/admin/albums", label: "Albums", icon: Disc3 },
  { href: "/admin/artists", label: "Artists", icon: UsersRound },
  { href: "/admin/duplicates", label: "Duplicates", icon: Layers2 },
  { href: "/admin/liked-unlogged", label: "Liked unlogged", icon: Heart },
  { href: "/admin/genres", label: "Genres", icon: Tags },
  { href: "/admin/lists", label: "Lists", icon: List },
  { href: "/admin/posts", label: "Posts", icon: FileText },
];
const sideLink = "flex min-h-11 items-center gap-3 rounded-md px-3 text-muted-foreground hover:bg-muted hover:text-foreground aria-[current=page]:bg-card aria-[current=page]:text-foreground aria-[current=page]:ring-1 aria-[current=page]:ring-inset aria-[current=page]:ring-border";
const tabLink = "flex min-h-14 flex-col items-center justify-center gap-1 rounded-sm text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground";

export function AdminShell({
  children, pollerEnabled, pollerLive,
}: {
  children: ReactNode;
  pollerEnabled: boolean;
  pollerLive: boolean;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const mainRef = useRef<HTMLElement>(null);
  const activeRouteKeyRef = useRef(pathname);
  const pendingPopstateRef = useRef(false);
  const [popTick, setPopTick] = useState(0);
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState("");
  const isActive = (href: string) => pathname === href ||
    (href !== "/admin" && pathname.startsWith(href + "/"));

  // Continuously record scroll position, inner scrollbars, and open <details> for the current admin route.
  useEffect(() => {
    const currentKey = window.location.pathname + window.location.search;
    activeRouteKeyRef.current = currentKey;
    const mainEl = mainRef.current;
    if (!mainEl) return;

    let rafId = 0;
    const scheduleCapture = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        captureAdminViewSnapshot(activeRouteKeyRef.current, mainEl);
      });
    };
    const captureNow = () => {
      captureAdminViewSnapshot(activeRouteKeyRef.current, mainEl);
    };

    window.addEventListener("scroll", scheduleCapture, { passive: true });
    mainEl.addEventListener("scroll", scheduleCapture, { capture: true, passive: true });
    mainEl.addEventListener("toggle", captureNow, { capture: true });
    mainEl.addEventListener("click", captureNow, { capture: true });

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener("scroll", scheduleCapture);
      mainEl.removeEventListener("scroll", scheduleCapture, { capture: true });
      mainEl.removeEventListener("toggle", captureNow, { capture: true });
      mainEl.removeEventListener("click", captureNow, { capture: true });
    };
  }, [pathname]);

  // On Back/Forward navigation anywhere in /admin, refresh fresh server data AND restore scroll + open <details>.
  useEffect(() => {
    const onPopState = () => {
      pendingPopstateRef.current = true;
      setPopTick((n) => n + 1);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    if (!pendingPopstateRef.current) return;
    pendingPopstateRef.current = false;

    const targetKey = window.location.pathname + window.location.search;
    const snapshot = loadAdminViewSnapshot(targetKey);
    const mainEl = mainRef.current;

    router.refresh();

    if (!snapshot || !mainEl) return;
    let userInteracted = false;
    const cancelRestore = () => { userInteracted = true; };
    window.addEventListener("wheel", cancelRestore, { passive: true, once: true });
    window.addEventListener("touchstart", cancelRestore, { passive: true, once: true });
    window.addEventListener("keydown", cancelRestore, { once: true });

    const restore = () => {
      if (!userInteracted) applyAdminViewSnapshot(snapshot, mainRef.current);
    };
    const raf = window.requestAnimationFrame(restore);
    const t1 = window.setTimeout(restore, 160);
    const t2 = window.setTimeout(restore, 420);

    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.removeEventListener("wheel", cancelRestore);
      window.removeEventListener("touchstart", cancelRestore);
      window.removeEventListener("keydown", cancelRestore);
    };
  }, [pathname, popTick, router]);

  async function signOut() {
    setSigningOut(true);
    setError("");
    try {
      const response = await fetch("/api/admin/logout", { method: "POST" });
      if (response.ok || response.status === 401) {
        // Clear the client router cache when the owner signs out or session already expired.
        window.location.replace(new URL("/admin/login", window.location.origin));
        return;
      }
    } catch {
      // Surface a failed request without discarding the active session.
    }
    setError("Couldn’t sign out. Try again.");
    setSigningOut(false);
  }

  const signOutButton = (
    <button type="button" className={`w-full ${sideLink}`} disabled={signingOut} onClick={signOut}>
      <LogOut size={16} aria-hidden />
      {signingOut ? "Signing out…" : "Sign out"}
    </button>
  );

  return (
    <div className="md:grid md:grid-cols-[12rem_minmax(0,1fr)] lg:grid-cols-[14rem_minmax(0,1fr)]">
      <aside className="sticky top-0 hidden h-dvh flex-col gap-5 border-r border-border p-4 md:flex">
        <div className="px-3"><AdminBrand /></div>
        <nav className="grid gap-1" aria-label="Admin navigation">
          {destinations.map(({ href, label, icon: Icon }) => (
            <Link key={href} href={href} className={sideLink} aria-current={isActive(href) ? "page" : undefined}>
              <Icon size={17} aria-hidden />
              {label}
            </Link>
          ))}
        </nav>
        <div className="mt-auto grid gap-1 border-t border-border pt-3">
          <Link href="/" className={sideLink}><ExternalLink size={16} aria-hidden />Public site</Link>
          {signOutButton}
        </div>
      </aside>

      <div className="min-w-0">
        <header className="admin-topbar sticky top-0 z-10 flex min-h-14 items-center gap-2 border-b border-border bg-background px-4 md:hidden">
          <AdminBrand />
          <span className={cn(
            "ml-auto inline-flex items-center gap-1.5 rounded-md bg-muted px-2 py-1 font-mono text-xs",
            pollerLive ? "bg-[var(--admin-green-bg)] text-[var(--admin-green)]" : "text-muted-foreground",
          )} title="Spotify poller">
            <span aria-hidden className="size-1.5 rounded-full bg-current" />
            {pollerLive ? "Live" : pollerEnabled ? "Idle" : "Off"}
          </span>
          <Button variant="outline" className="h-11" asChild>
            <Link href="/admin/albums/new"><Plus aria-hidden />Add</Link>
          </Button>
        </header>
        <main ref={mainRef} className="admin-main mx-auto max-w-[78rem] px-4 pt-6 sm:px-6 md:pt-8 xl:px-9">
          {error && <p role="alert" className="mb-4 text-destructive">{error}</p>}
          {children}
        </main>
      </div>

      <nav aria-label="Admin navigation" className="admin-bottom-nav fixed inset-x-0 bottom-0 z-10 grid grid-cols-4 border-t border-border bg-background px-1 md:hidden">
        {destinations.slice(0, 3).map(({ href, label, icon: Icon }) => (
          <Link
            key={href}
            href={href}
            className={cn(tabLink, isActive(href) && "text-primary")}
            aria-current={isActive(href) ? "page" : undefined}
          >
            <Icon size={18} aria-hidden />
            {label}
          </Link>
        ))}
        <details key={pathname} className="relative">
          <summary className={cn(tabLink, destinations.slice(3).some(({ href }) => isActive(href)) && "text-primary", "list-none")}>
            <PanelsTopLeft size={18} aria-hidden />
            Content
          </summary>
          <div className="absolute right-1 bottom-full mb-2 w-44 rounded-lg border border-border bg-card p-1.5 shadow-md">
            {destinations.slice(3).map(({ href, label, icon: Icon }) => (
              <Link key={href} href={href} className={sideLink} aria-current={isActive(href) ? "page" : undefined}>
                <Icon size={16} aria-hidden />{label}
              </Link>
            ))}
            <Link href="/" className={sideLink}><ExternalLink size={16} aria-hidden />Public site</Link>
            {signOutButton}
          </div>
        </details>
      </nav>
    </div>
  );
}
