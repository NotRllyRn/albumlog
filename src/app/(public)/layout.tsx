import type { ReactNode } from "react";

import { PublicShell } from "@/components/public/public-shell";

import "./public.css";
import "./discovery.css";
import "./editorial.css";

export default function PublicLayout({ children }: { children: ReactNode }) {
  return <PublicShell>{children}</PublicShell>;
}
