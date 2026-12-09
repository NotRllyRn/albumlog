"use client";

import { Volume2, VolumeX } from "lucide-react";
import { createContext, useCallback, useContext, useState, useSyncExternalStore, type ReactNode } from "react";

import { createSiteAudio, initialAudio } from "@/lib/site-audio";

const AudioContext = createContext<ReturnType<typeof createSiteAudio> | null>(null);
const serverSnapshot = () => initialAudio;

export function SiteAudioProvider({ children }: { children: ReactNode }) {
  const [controller] = useState(createSiteAudio);
  const attachPrimary = useCallback((audio: HTMLAudioElement | null) => controller.attach(audio), [controller]);
  const attachSecondary = useCallback((audio: HTMLAudioElement | null) => controller.attachSecondary(audio), [controller]);
  return (
    <AudioContext.Provider value={controller}>
      <audio ref={attachPrimary} preload="none" playsInline />
      <audio ref={attachSecondary} preload="none" playsInline />
      {children}
    </AudioContext.Provider>
  );
}

export function useSiteAudio() {
  const controller = useContext(AudioContext);
  if (!controller) throw new Error("SiteAudioProvider is required");
  return controller;
}

export function useSiteAudioSnapshot() {
  const controller = useSiteAudio();
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, serverSnapshot);
}

export function SiteMuteButton({ className }: { className: string }) {
  const controller = useSiteAudio();
  const { muted } = useSiteAudioSnapshot();
  const label = muted ? "Unmute site audio" : "Mute site audio";
  return (
    <button type="button" className={className} aria-label={label} title={label} onClick={() => controller.setMuted(!muted)}>
      {muted ? <VolumeX aria-hidden="true" /> : <Volume2 aria-hidden="true" />}
    </button>
  );
}
