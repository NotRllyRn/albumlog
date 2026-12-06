import type { Metadata, Viewport } from "next";
import { Geist, Instrument_Serif } from "next/font/google";
import type { ReactNode } from "react";

import "./admin.css";

const display = Instrument_Serif({ subsets: ["latin"], weight: "400", variable: "--admin-display" });
const sans = Geist({ subsets: ["latin"], variable: "--admin-sans" });

export const metadata: Metadata = {
  title: "Admin · albumlog",
  robots: { index: false, follow: false },
};

export const viewport: Viewport = { viewportFit: "cover" };

export default function AdminLayout({ children }: { children: ReactNode }) {
  return <div className={`admin-theme ${display.variable} ${sans.variable}`}>{children}</div>;
}
