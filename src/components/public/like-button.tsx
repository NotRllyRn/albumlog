"use client";

import { Heart } from "lucide-react";
import { useEffect, useState } from "react";

let visitorBootstrap: Promise<unknown> | null = null;

/** Issues the anonymous visitor cookie once per page load so the first like doesn't need a retry. */
export function bootstrapVisitor() {
  visitorBootstrap ??= fetch("/api/likes", { cache: "no-store" }).catch(() => {
    visitorBootstrap = null;
  });
  return visitorBootstrap;
}

async function toggleLike(targetType: "album" | "post", targetId: string): Promise<{ liked: boolean; count: number }> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch("/api/likes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(targetType === "album" ? { albumId: targetId } : { postId: targetId }),
    });
    // 409 means the server just set the visitor cookie; the retry carries it.
    if (response.status === 409 && attempt === 0) continue;
    if (response.status === 429) throw new Error("Too many likes. Try again in a few minutes.");
    if (!response.ok) throw new Error("Couldn't save your like.");
    return response.json();
  }
}

export function LikeButton({ targetId, targetType, liked: initialLiked, count: initialCount }: {
  targetType: "album" | "post"; targetId: string; liked: boolean; count: number;
}) {
  const key = `${targetType}:${targetId}`;
  const [state, setState] = useState({ key, liked: initialLiked, count: initialCount });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (state.key !== key) setState({ key, liked: initialLiked, count: initialCount });

  useEffect(() => {
    void bootstrapVisitor();
  }, []);

  async function toggle() {
    if (pending) return;
    const previous = state;
    setPending(true);
    setError(null);
    // Optimistic update; the server count replaces it when it answers.
    setState({ key, liked: !previous.liked, count: Math.max(0, previous.count + (previous.liked ? -1 : 1)) });
    try {
      await bootstrapVisitor();
      const next = await toggleLike(targetType, targetId);
      setState({ key, ...next });
    } catch (caught) {
      setState(previous);
      setError(caught instanceof Error ? caught.message : "Couldn't save your like.");
    } finally {
      setPending(false);
    }
  }

  return (
    <span className="like-wrap">
      <button
        type="button" className="like-btn" aria-pressed={state.liked} onClick={toggle} aria-busy={pending}
        aria-label={`${state.liked ? "Unlike" : "Like"} this ${targetType}, ${state.count} ${state.count === 1 ? "like" : "likes"}`}
      >
        <Heart aria-hidden="true" fill={state.liked ? "currentColor" : "none"} />
        <span>{state.liked ? "Liked" : "Like"}</span>
        <span className="like-count">{state.count}</span>
      </button>
      {error && <span className="like-error" role="status">{error}</span>}
    </span>
  );
}
