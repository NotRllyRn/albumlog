"use client";

import { Disc3, UserRound } from "lucide-react";
import Image from "next/image";
import { useState } from "react";

import { cn } from "@/lib/utils";

export function AdminArtwork({
  url, className, portrait = false, alt = "",
}: {
  url: string | null;
  className?: string;
  portrait?: boolean;
  alt?: string;
}) {
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);
  const Icon = portrait ? UserRound : Disc3;
  const showImage = url && url !== brokenUrl && /^https?:\/\//i.test(url);

  return (
    <div className={cn("relative grid aspect-square shrink-0 place-items-center overflow-hidden rounded-md bg-muted", className)}>
      <Icon aria-hidden className="size-1/3 text-muted-foreground" strokeWidth={1.25} />
      {showImage && (
        <Image
          src={url}
          alt={alt}
          fill
          unoptimized
          referrerPolicy="no-referrer"
          onError={() => setBrokenUrl(url)}
          className="object-cover"
        />
      )}
    </div>
  );
}
