"use client";

import { Camera, ImageIcon, Loader2, Trash2, Upload, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { adminLoginPath } from "@/lib/admin-path";
import { mediaUrl } from "@/lib/media-path";

const photoSlotHints = ["Front sleeve", "Back sleeve", "Center label / record", "Insert / detail"];

export function VinylPhotosPanel({
  albumId,
  photos,
  disabled,
  onUseAsCover,
}: {
  albumId: string;
  photos: string[];
  disabled?: boolean;
  onUseAsCover?: (path: string) => void;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [zoomPath, setZoomPath] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);

  async function uploadFiles(files: FileList | null) {
    if (!files?.length || busy) return;
    const images = Array.from(files).filter((f) => f.type.startsWith("image/")).slice(0, 4);
    if (!images.length) {
      setError("Choose JPEG, PNG, WebP, or HEIC photos.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const form = new FormData();
      for (const file of images) form.append("photos", file);
      const res = await fetch(`/api/admin/albums/${albumId}/vinyl-photos`, {
        method: "POST",
        body: form,
      });
      if (res.status === 401) {
        window.location.assign(adminLoginPath(`/admin/albums/${albumId}`));
        return;
      }
      const payload = await res.json().catch(() => null);
      if (!res.ok) {
        setError(payload?.error ?? "Couldn’t upload vinyl photo.");
        return;
      }
      router.refresh();
    } catch {
      setError("Couldn’t reach albumlog. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function removePhoto(path: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/admin/albums/${albumId}/vinyl-photos`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => null);
        setError(payload?.error ?? "Couldn’t remove photo.");
        return;
      }
      if (zoomPath === path) setZoomPath(null);
      router.refresh();
    } catch {
      setError("Couldn’t reach albumlog. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const zoomUrl = zoomPath ? mediaUrl(zoomPath) : null;

  return (
    <section aria-label="Your vinyl photos" className="admin-editor-panel space-y-3">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5">
        <div>
          <h3 className="text-base font-semibold">Your vinyl photos</h3>
          <p className="text-xs text-muted-foreground">
            Saved sleeve, label, and pressing photos ({photos.length})
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={(e) => {
              void uploadFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <input
            ref={cameraInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            className="hidden"
            onChange={(e) => {
              void uploadFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled || busy}
            onClick={() => cameraInputRef.current?.click()}
          >
            <Camera className="size-3.5" aria-hidden />Snap
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled || busy}
            onClick={() => fileInputRef.current?.click()}
          >
            {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Upload className="size-3.5" aria-hidden />}
            Add photos
          </Button>
        </div>
      </header>

      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}

      {photos.length > 0 ? (
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          {photos.map((path, index) => {
            const url = mediaUrl(path);
            if (!url) return null;
            const label = photoSlotHints[index] ?? `Vinyl photo ${index + 1}`;
            return (
              <figure key={path} className="group relative overflow-hidden rounded-lg border border-border bg-muted">
                <button
                  type="button"
                  onClick={() => setZoomPath(path)}
                  className="block aspect-square w-full overflow-hidden"
                  aria-label={`Zoom ${label}`}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={url}
                    alt={label}
                    className="size-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                  />
                </button>
                <figcaption className="flex items-center justify-between gap-1 border-t border-border bg-card px-2 py-1 text-[0.7rem] text-muted-foreground">
                  <span className="truncate">{label}</span>
                  <button
                    type="button"
                    disabled={disabled || busy}
                    onClick={() => void removePhoto(path)}
                    aria-label={`Remove ${label}`}
                    className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-destructive"
                  >
                    <Trash2 className="size-3" aria-hidden />
                  </button>
                </figcaption>
              </figure>
            );
          })}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          No vinyl photos saved yet. Add front/back sleeve or center label shots to keep with this pressing.
        </p>
      )}

      {zoomPath && zoomUrl && (
        <div
          role="dialog"
          aria-label="Vinyl photo preview"
          className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 bg-black/85 p-4"
          onClick={() => setZoomPath(null)}
        >
          <div className="relative max-h-[82vh] max-w-4xl" onClick={(e) => e.stopPropagation()}>
            <Button
              type="button"
              variant="secondary"
              size="icon"
              aria-label="Close photo preview"
              onClick={() => setZoomPath(null)}
              className="absolute top-2 right-2 z-10"
            >
              <X className="size-4" aria-hidden />
            </Button>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={zoomUrl} alt="Full vinyl photo" className="max-h-[80vh] rounded-lg object-contain" />
          </div>
          <div className="flex flex-wrap items-center gap-2" onClick={(e) => e.stopPropagation()}>
            {onUseAsCover && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  onUseAsCover(zoomPath);
                  setZoomPath(null);
                }}
              >
                <ImageIcon className="size-3.5" aria-hidden />Use as album cover
              </Button>
            )}
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={busy}
              onClick={() => void removePhoto(zoomPath)}
            >
              <Trash2 className="size-3.5" aria-hidden />Delete photo
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
