"use client";

import { LockKeyhole, LockKeyholeOpen, Upload } from "lucide-react";
import { useId, useRef, type ReactNode } from "react";

import { AdminArtwork } from "@/components/admin/admin-artwork";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { mediaUrl } from "@/lib/media-path";
import { cn } from "@/lib/utils";

export async function cmsRequest<T>(path: string, method = "GET", body?: object): Promise<T> {
  const multipart = body instanceof FormData;
  const response = await fetch(path, {
    method,
    headers: body && !multipart ? { "Content-Type": "application/json" } : undefined,
    body: multipart ? body : body ? JSON.stringify(body) : undefined,
  });
  const value = await response.json().catch(() => null);
  if (!response.ok) throw new Error(value?.error ?? "Couldn’t complete the request. Try again.");
  return value as T;
}

export function Field({
  id, label, lock, children, hint,
}: { id?: string; label: string; lock?: ReactNode; children: ReactNode; hint?: string }) {
  return (
    <div className="grid min-w-0 content-start">
      <div className="flex min-h-8 items-center justify-between gap-2">
        {id ? <label className="font-medium" htmlFor={id}>{label}</label> : <span className="font-medium">{label}</span>}
        {lock}
      </div>
      {children}
      {hint && <p className="mt-1.5 text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

export function LockButton({
  label, locked, onToggle,
}: { label: string; locked: boolean; onToggle: () => void }) {
  const Icon = locked ? LockKeyhole : LockKeyholeOpen;
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-pressed={locked}
      aria-label={`Lock ${label}`}
      title={locked ? `Unlock ${label}` : `Lock ${label}`}
      className={cn(
        "size-11 shrink-0",
        locked ? "bg-[var(--admin-amber-bg)] text-[var(--admin-amber)] hover:text-[var(--admin-amber)]"
          : "text-muted-foreground",
      )}
      onClick={onToggle}
    >
      <Icon aria-hidden />
    </Button>
  );
}

export function ArtworkField({
  label, path, url, lock, actions, portrait = false, uploading, onUploading, onError, onChange,
}: {
  label: string;
  path: string | null;
  url: string | null;
  lock?: ReactNode;
  actions?: ReactNode;
  portrait?: boolean;
  uploading: boolean;
  onUploading: (uploading: boolean) => void;
  onError: (message: string) => void;
  onChange: (path: string | null, url: string | null) => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const localUrl = mediaUrl(path);

  async function upload(file: File) {
    onUploading(true);
    onError("");
    try {
      const body = new FormData();
      body.set("file", file);
      const image = await cmsRequest<{ path: string }>("/api/admin/media/upload", "POST", body);
      onChange(image.path, null);
    } catch (error) {
      onError(error instanceof Error ? error.message : "Couldn’t upload image.");
    } finally {
      onUploading(false);
      if (input.current) input.current.value = "";
    }
  }

  return (
    <Field label={label} lock={lock}>
      <div className="grid grid-cols-[5rem_minmax(0,1fr)] items-start gap-3 sm:grid-cols-[6.5rem_minmax(0,1fr)]">
        <div>
          <AdminArtwork url={localUrl ?? url} alt={label} portrait={portrait} className="w-full" />
          {localUrl && <span className="admin-cms-chip mt-1.5 bg-muted text-muted-foreground">Stored locally</span>}
        </div>
        <div className="grid min-w-0 gap-2">
          <label htmlFor={id} className="sr-only">{label} URL</label>
          <Input
            id={id}
            placeholder={localUrl ? "Stored locally (/api/media/...)" : "https://…"}
            inputMode="url"
            value={localUrl ? "" : url ?? ""}
            className="h-11"
            disabled={uploading}
            onChange={(event) => onChange(null, event.target.value || null)}
          />
          <div className="flex flex-wrap gap-1.5">
            <input
              ref={input}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              aria-label={`Upload ${label}`}
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void upload(file);
              }}
            />
            <Button
              type="button" variant="outline" className="min-h-11"
              disabled={uploading} onClick={() => input.current?.click()}
            >
              <Upload aria-hidden />{uploading ? "Uploading…" : "Upload image"}
            </Button>
            {actions}
            {(path || url) && (
              <Button
                type="button" variant="ghost" className="min-h-11"
                disabled={uploading} onClick={() => onChange(null, null)}
              >Clear</Button>
            )}
          </div>
        </div>
      </div>
    </Field>
  );
}
