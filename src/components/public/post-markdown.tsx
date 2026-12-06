import Markdown, { defaultUrlTransform, type Components } from "react-markdown";

import { EditorialAlbumCard, type EditorialAlbum } from "@/components/public/editorial-album-card";
import { remarkAlbumEmbeds } from "@/lib/post-embeds";

function safeMarkdownUrl(url: string) {
  const safe = defaultUrlTransform(url);
  if (!safe || /^[\\/]{2}/.test(safe) || /^[\u0000-\u0020]*\\/.test(safe)) return "";
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(safe)?.[0].toLowerCase();
  return !scheme || ["http:", "https:", "mailto:"].includes(scheme) ? safe : "";
}

export function PostMarkdown({ body, albums }: { body: string; albums: Record<string, EditorialAlbum> }) {
  const components: Components & { "album-embed": (props: { slug?: string; children?: React.ReactNode }) => React.ReactNode } = {
    "album-embed": ({ slug, children }) => {
      const album = slug && Object.hasOwn(albums, slug) ? albums[slug] : null;
      return album ? <EditorialAlbumCard album={album} /> : <span>{children}</span>;
    },
  };

  return (
    <div className="editorial-prose">
      <Markdown skipHtml urlTransform={safeMarkdownUrl} remarkPlugins={[remarkAlbumEmbeds]} components={components}>
        {body}
      </Markdown>
    </div>
  );
}
