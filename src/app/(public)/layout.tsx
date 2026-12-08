import type { ReactNode } from "react";

import { PublicShell } from "@/components/public/public-shell";
import { SiteAudioProvider } from "@/components/public/site-audio";

import "./public.css";
import "./discovery.css";
import "./editorial.css";
import "./stats.css";
import "./recap.css";

export default function PublicLayout({ children }: { children: ReactNode }) {
  return <SiteAudioProvider><PublicShell>{children}</PublicShell></SiteAudioProvider>;
}
