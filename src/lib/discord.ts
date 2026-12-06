export type PendingReviewNotice = {
  albumId: string;
  title: string;
  artistName: string;
  coverUrl: string | null;
};

export async function notifyAlbumPendingReview(notice: PendingReviewNotice): Promise<void> {
  const webhook = process.env.DISCORD_WEBHOOK_URL?.trim();
  if (!webhook?.startsWith("https://")) return;

  try {
    const site = process.env.NEXT_PUBLIC_SITE_URL;
    if (!site) {
      console.error("Discord notification needs NEXT_PUBLIC_SITE_URL.");
      return;
    }

    const url = new URL(`/admin/albums/${encodeURIComponent(notice.albumId)}`, site).href;
    const response = await fetch(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
      body: JSON.stringify({
        allowed_mentions: { parse: [] },
        embeds: [{
          title: notice.title.slice(0, 256),
          url,
          author: { name: notice.artistName.slice(0, 256) || "Unknown artist" },
          description: "Ready for review",
          ...(notice.coverUrl && { thumbnail: { url: notice.coverUrl } }),
        }],
      }),
    });
    await response.body?.cancel();
    if (!response.ok) console.error("Discord notification failed", response.status);
  } catch {
    // Avoid logging the webhook URL or its token.
    console.error("Discord notification failed");
  }
}
