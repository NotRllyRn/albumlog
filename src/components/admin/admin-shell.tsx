"use client";

import {
  Disc3, ExternalLink, FileText, Heart, Layers2, LayoutDashboard, List, LogOut, PanelsTopLeft, Plus, Tags, UsersRound,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";

import { AdminBrand } from "@/components/admin/admin-brand";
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
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState("");
  const isActive = (href: string) => pathname === href ||
    (href !== "/admin" && pathname.startsWith(href + "/"));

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
        <main className="admin-main mx-auto max-w-[78rem] px-4 pt-6 sm:px-6 md:pt-8 xl:px-9">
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
