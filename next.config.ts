import type { NextConfig } from "next";

const config: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: process.cwd(),
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "i.scdn.co" },
      { protocol: "https", hostname: "lastfm.freetls.fastly.net" },
      { protocol: "https", hostname: "coverartarchive.org" },
      { protocol: "https", hostname: "i.discogs.com" },
      { protocol: "https", hostname: "**.mzstatic.com" },
    ],
  },
};

export default config;
