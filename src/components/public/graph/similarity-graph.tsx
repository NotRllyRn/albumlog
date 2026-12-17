"use client";

import { Dices, LocateFixed, Maximize, Minus, Pause, Play, Plus, RotateCcw, Search, SlidersHorizontal, Sparkles, Square, X } from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";

import { AlbumSheetHost, type SheetSeed } from "@/components/public/album-sheet-host";
import { CoverArt } from "@/components/public/cover-art";
import { useTheme } from "@/components/public/theme";
import { DEFAULT_GRAPH_FORCES, DEFAULT_HYBRID_MIN_SIMILARITY, type GraphForces } from "@/lib/graph-layout";

import { GraphEngine, type HoverInfo, type LiveBuildSnapshot, type NodeKind } from "./graph-engine";
import { GraphInspector, type GraphNeighbor, type InspectorTarget } from "./graph-inspector";
import { buildRateToSlider, DEFAULT_BUILD_RATE, sliderToBuildRate } from "./live-build";
import { RandomDialog } from "./random-dialog";
import {
  modes, statusName, unpackCompactGraph,
  type AddState, type CompactGraphData, type Discovery, type GraphAlbum, type GraphData, type Mode, type Release, type VibeResult,
} from "./types";

const legend: { kind: NodeKind; label: string }[] = [
  { kind: "reviewed", label: "Reviewed" },
  { kind: "pending_review", label: "Pending review" },
  { kind: "listen_to", label: "Listen-to" },
  { kind: "external", label: "External discovery" },
];

const defaultMinSimilarity = (mode: Mode) => (mode === "hybrid" ? DEFAULT_HYBRID_MIN_SIMILARITY : 0);

function kindOf(album: GraphAlbum): NodeKind {
  return album.status === "listen_to" ? "listen_to" : album.status === "pending_review" ? "pending_review" : "reviewed";
}

async function json<T>(response: Response): Promise<T> {
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

function GraphSearch({
  nodes,
  onPick,
  onMatches,
}: {
  nodes: GraphAlbum[];
  onPick: (id: string) => void;
  onMatches: (matches: VibeResult["matches"]) => void;
}) {
  const [searchMode, setSearchMode] = useState<"find" | "vibe">("find");
  const [text, setText] = useState("");
  const [result, setResult] = useState<{ query: string; data: VibeResult | null; failed: boolean } | null>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const report = useRef(onMatches);
  useEffect(() => { report.current = onMatches; });

  const query = text.trim();
  const localMatches = useMemo(() => {
    if (searchMode !== "find" || !query) return [];
    const needle = query.toLowerCase();
    const starts: GraphAlbum[] = [];
    const contains: GraphAlbum[] = [];
    for (const node of nodes) {
      const lower = node.title.toLowerCase();
      if (lower.startsWith(needle)) starts.push(node);
      else if (lower.includes(needle)) contains.push(node);
      if (starts.length >= 10) break;
    }
    return [...starts, ...contains].slice(0, 10);
  }, [searchMode, query, nodes]);

  useEffect(() => {
    if (searchMode !== "vibe") {
      report.current([]);
      return;
    }
    report.current([]);
    if (!query) return;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      fetch(`/api/similarity/vibe?${new URLSearchParams({ q: query, limit: "8" })}`, { signal: abort.signal })
        .then((response) => json<VibeResult>(response))
        .then((data) => { if (abort.signal.aborted) return; setResult({ query, data, failed: false }); setActive(0); report.current(data.matches); })
        .catch(() => { if (!abort.signal.aborted) setResult({ query, data: null, failed: true }); });
    }, 320);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [query, searchMode]);

  const current = searchMode === "vibe" && query && result?.query === query ? result : null;
  const vibeMatches = current?.data?.matches ?? [];
  const listCount = searchMode === "find" ? localMatches.length : vibeMatches.length;
  const showList = open && !!query;
  const pick = (id: string) => { onPick(id); setOpen(false); };

  return (
    <div className="vibe-search" onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
      <Search className="search-icon" aria-hidden="true" />
      <input
        type="search"
        className="search-input vibe-input"
        placeholder={searchMode === "find" ? "Find album on map…" : "Describe a sound (CLAP)…"}
        value={text}
        role="combobox"
        aria-label={searchMode === "find" ? "Find album on map" : "CLAP vibe search"}
        aria-expanded={showList}
        aria-controls="vibe-results"
        aria-autocomplete="list"
        autoComplete="off"
        spellCheck={false}
        onFocus={() => setOpen(true)}
        onChange={(event) => { setText(event.target.value); setActive(0); setOpen(true); }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") { event.preventDefault(); setOpen(true); setActive((i) => Math.max(0, Math.min(i + 1, listCount - 1))); }
          else if (event.key === "ArrowUp") { event.preventDefault(); setActive((i) => Math.max(0, i - 1)); }
          else if (event.key === "Enter" && showList && listCount > 0) {
            event.preventDefault();
            const chosen = searchMode === "find" ? localMatches[active]?.id : vibeMatches[active]?.id;
            if (chosen) pick(chosen);
          } else if (event.key === "Escape") { if (open) setOpen(false); else setText(""); }
        }}
      />
      {text && <button type="button" className="search-clear graph-search-clear" aria-label="Clear search" onClick={() => setText("")}><X aria-hidden="true" /></button>}
      <button
        type="button"
        className="vibe-mode-btn"
        aria-pressed={searchMode === "vibe"}
        title={searchMode === "vibe" ? "Switch to album title lookup" : "Switch to CLAP audio–text vibe search"}
        onClick={() => {
          const next = searchMode === "find" ? "vibe" : "find";
          setSearchMode(next);
          setActive(0);
          setOpen(Boolean(text.trim()));
        }}
      >
        <Sparkles size={12} aria-hidden="true" />
        <span>{searchMode === "vibe" ? "CLAP" : "Vibe"}</span>
      </button>

      {showList && (
        <div className="vibe-pop">
          {searchMode === "find" ? (
            localMatches.length ? (
              <>
                <p className="vibe-status">Matching records on map</p>
                <ul id="vibe-results" role="listbox" aria-label="Album matches" className="vibe-list">
                  {localMatches.map((node, index) => (
                    <li
                      key={node.id}
                      id={`vibe-${node.id}`}
                      role="option"
                      aria-selected={index === active}
                      className="vibe-option"
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => pick(node.id)}
                      onPointerEnter={() => setActive(index)}
                    >
                      <span className="vibe-rank num">{index + 1}</span>
                      <span className="vibe-cover"><CoverArt album={node} artists={[]} sizes="36px" thumbWidth={96} /></span>
                      <span className="vibe-title">{node.title}<small>{statusName(node.status)}</small></span>
                      <span className={`swatch swatch-${kindOf(node)}`} aria-hidden="true" />
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <div className="vibe-empty-row">
                <p className="vibe-status">No title matches “{query}”.</p>
                <button type="button" className="text-btn" onClick={() => setSearchMode("vibe")}>
                  Try CLAP vibe search
                </button>
              </div>
            )
          ) : !current ? <p className="vibe-status">Listening for “{query}”…</p>
            : current.failed ? <p className="vibe-status">Vibe search is unavailable right now.</p>
              : !vibeMatches.length ? <p className="vibe-status">No records match that sound yet.</p> : (
                <>
                  <p className="vibe-status">{current.data?.fallback ? "Audio model offline · ranked by metadata" : "Ranked by CLAP audio–text similarity"}</p>
                  <ul id="vibe-results" role="listbox" aria-label="Vibe matches" className="vibe-list">
                    {vibeMatches.map((match, index) => (
                      <li
                        key={match.id} id={`vibe-${match.id}`} role="option" aria-selected={index === active} className="vibe-option"
                        onPointerDown={(event) => event.preventDefault()} onClick={() => pick(match.id)} onPointerEnter={() => setActive(index)}
                      >
                        <span className="vibe-rank num">{index + 1}</span>
                        <span className="vibe-cover"><CoverArt album={match} artists={[]} sizes="36px" thumbWidth={96} /></span>
                        <span className="vibe-title">{match.title}<small>{statusName(match.status)}</small></span>
                        <span className="vibe-score num">{Math.round(Number(match.similarity) * 100)}%</span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
        </div>
      )}
    </div>
  );
}

export function SimilarityGraph({ initial, initialAlbumSlug = null }: {
  initial: CompactGraphData;
  initialAlbumSlug?: string | null;
}) {
  const initialUnpacked = useMemo(() => unpackCompactGraph(initial), [initial]);
  const canvas = useRef<HTMLCanvasElement>(null);
  const engine = useRef<GraphEngine | null>(null);
  const theme = useTheme();
  const [mode, setMode] = useState<Mode>("hybrid");
  const [graphs, setGraphs] = useState<Partial<Record<Mode, GraphData>>>(() => ({ hybrid: initialUnpacked }));
  const [failedMode, setFailedMode] = useState<Mode | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    if (!initialAlbumSlug) return null;
    return initialUnpacked.nodes.find((n) => n.slug === initialAlbumSlug)?.id ?? null;
  });
  const [syncedSlug, setSyncedSlug] = useState<string | null>(initialAlbumSlug);
  const [hover, setHover] = useState<HoverInfo>(null);
  const [hidden, setHidden] = useState<Set<NodeKind>>(() => new Set());
  const [minSimilarity, setMinSimilarity] = useState(DEFAULT_HYBRID_MIN_SIMILARITY);
  const [minCustomized, setMinCustomized] = useState(false);
  const [forces, setForces] = useState<GraphForces>(() => ({ ...DEFAULT_GRAPH_FORCES }));
  const [linksOpen, setLinksOpen] = useState(false);
  const [discoveries, setDiscoveries] = useState<Record<string, Discovery>>({});
  const [adds, setAdds] = useState<Record<string, AddState>>({});
  const [saveToSpotify, setSaveToSpotify] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [sheetSeed, setSheetSeed] = useState<SheetSeed | null>(null);
  const [build, setBuild] = useState<LiveBuildSnapshot>({ status: "idle", revealed: 0, total: 0, manualCamera: false });
  const [buildRate, setBuildRate] = useState(DEFAULT_BUILD_RATE);
  const [viewportLost, setViewportLost] = useState(false);

  const currentGraph = graphs[mode];
  const data = currentGraph ?? graphs.hybrid ?? initialUnpacked;
  const needsGraph = !currentGraph || (mode === "hybrid" && currentGraph === initialUnpacked && minSimilarity < DEFAULT_HYBRID_MIN_SIMILARITY);
  const failed = needsGraph && failedMode === mode;
  const loading = needsGraph && !failed;
  const albums = useMemo(() => new Map(data.nodes.map((node) => [node.id, node])), [data]);

  // Sync same-page navigation to /graph?album=<slug> (e.g. clicking "On graph" from an in-context album sheet).
  if (initialAlbumSlug !== syncedSlug) {
    setSyncedSlug(initialAlbumSlug);
    if (initialAlbumSlug) {
      const targetNode = data.nodes.find((n) => n.slug === initialAlbumSlug);
      if (targetNode) setSelectedId(targetNode.id);
    }
  }
  const releases = useMemo(() => {
    const found = new Map<string, { release: Release; anchor: string }>();
    for (const [anchor, discovery] of Object.entries(discoveries)) {
      if (discovery.status === "ready") for (const release of discovery.releases) found.set(release.id, { release, anchor });
    }
    return found;
  }, [discoveries]);

  useEffect(() => {
    const instance = new GraphEngine(canvas.current!, {
      onHover: setHover,
      onSelect: setSelectedId,
      onBuildChange: setBuild,
      onViewportLost: setViewportLost,
    });
    engine.current = instance;
    return () => { instance.destroy(); engine.current = null; };
  }, []);

  const setGraph = useEffectEvent((graph: GraphData, activeMode: Mode) => {
    engine.current?.setGraph(
      graph.nodes.map((node) => ({ id: node.id, title: node.title, kind: kindOf(node), x: node.x, y: node.y })),
      graph.edges,
      { mode: activeMode, minSimilarity, forces },
    );
  });

  useEffect(() => {
    if (currentGraph) setGraph(currentGraph, mode);
  }, [currentGraph, mode]);

  const focusInitialSlug = useEffectEvent((slug: string) => {
    const match = data.nodes.find((n) => n.slug === slug);
    if (match) engine.current?.select(match.id, true);
  });

  useEffect(() => {
    if (initialAlbumSlug) focusInitialSlug(initialAlbumSlug);
  }, [initialAlbumSlug]);

  useEffect(() => { engine.current?.invalidateTheme(); }, [theme]);
  useEffect(() => { engine.current?.setHidden(hidden); }, [hidden]);
  useEffect(() => { if (currentGraph) engine.current?.setMinSimilarity(minSimilarity); }, [currentGraph, minSimilarity]);
  useEffect(() => { if (currentGraph) engine.current?.setForces(forces); }, [currentGraph, forces]);

  useEffect(() => {
    if (!needsGraph) return;
    const abort = new AbortController();
    fetch(`/api/similarity/graph?mode=${mode}&minSimilarity=0&compact=1`, { signal: abort.signal })
      .then((response) => json<CompactGraphData>(response))
      .then((compact) => {
        if (!abort.signal.aborted) {
          setGraphs((current) => ({ ...current, [mode]: unpackCompactGraph(compact) }));
        }
      })
      .catch(() => { if (!abort.signal.aborted) setFailedMode(mode); });
    return () => abort.abort();
  }, [needsGraph, mode, retryNonce]);

  function retryGraph() {
    setFailedMode(null);
    setRetryNonce((current) => current + 1);
  }

  const select = useCallback((id: string | null) => {
    setSelectedId(id);
    engine.current?.select(id, true);
  }, []);

  async function discover(anchor: GraphAlbum) {
    setDiscoveries((current) => ({ ...current, [anchor.id]: { status: "loading" } }));
    try {
      const found = await json<Release[]>(await fetch(`/api/discovery/${anchor.id}`));
      setDiscoveries((current) => ({ ...current, [anchor.id]: { status: "ready", releases: found } }));
      engine.current?.addExternal(anchor.id, found.map(({ id, title, similarityScore }) => ({ id, title, similarity: similarityScore })));
      setHidden((current) => { const next = new Set(current); next.delete("external"); return next; });
    } catch {
      setDiscoveries((current) => ({ ...current, [anchor.id]: { status: "error", message: "Discovery providers didn’t answer. Try again in a moment." } }));
    }
  }

  async function add(release: Release) {
    setAdds((current) => ({ ...current, [release.id]: { status: "saving" } }));
    let next: AddState;
    try {
      const response = await fetch("/api/admin/listen-to/add", {
        method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin",
        body: JSON.stringify({ discoveryId: release.id, saveToSpotify }),
      });
      const body = await response.json().catch(() => ({})) as {
        error?: string; album?: { slug: string }; created?: boolean; spotifySaved?: boolean; spotifyError?: string;
      };
      if (response.status === 401) next = { status: "auth" };
      else if (!response.ok || !body.album) next = { status: "error", message: body.error ?? "Couldn’t add this record." };
      else {
        const note = !body.created ? "Already in the catalog, so nothing new was added."
          : body.spotifyError ? `Added. Spotify save failed: ${body.spotifyError}` : body.spotifySaved ? "Added and saved to Spotify." : null;
        next = { status: "added", slug: body.album.slug, note };
        engine.current?.markAdded(release.id);
      }
    } catch {
      next = { status: "error", message: "Network error. Try again." };
    }
    setAdds((current) => ({ ...current, [release.id]: next }));
  }

  const selectedAlbum = selectedId ? albums.get(selectedId) ?? null : null;
  const selectedRelease = selectedId ? releases.get(selectedId) : undefined;
  const target: InspectorTarget | null = selectedAlbum ? { kind: "album", album: selectedAlbum }
    : selectedRelease ? { kind: "release", release: selectedRelease.release, anchor: albums.get(selectedRelease.anchor) } : null;
  const hoverNode = hover && hover.id !== selectedId ? albums.get(hover.id) ?? null : null;
  const hoverRelease = hover && hover.id !== selectedId && !hoverNode ? releases.get(hover.id)?.release ?? null : null;

  const selectedNeighbors = useMemo<GraphNeighbor[]>(() => {
    if (!selectedAlbum) return [];
    const seen = new Map<string, number>();
    for (const edge of data.edges) {
      if (edge.similarity < minSimilarity) continue;
      let otherId: string | null = null;
      if (edge.source === selectedAlbum.id) otherId = edge.target;
      else if (edge.target === selectedAlbum.id) otherId = edge.source;
      if (!otherId) continue;
      const prev = seen.get(otherId);
      if (prev === undefined || edge.similarity > prev) seen.set(otherId, edge.similarity);
    }
    return [...seen.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .flatMap(([id, similarity]) => {
        const album = albums.get(id);
        return album ? [{ album, similarity }] : [];
      });
  }, [selectedAlbum, data.edges, minSimilarity, albums]);

  const counts: Record<NodeKind, number> = { reviewed: 0, pending_review: 0, listen_to: 0, external: releases.size };
  for (const node of data.nodes) counts[kindOf(node)]++;
  const visibleEdges = useMemo(
    () => data.edges.filter(({ similarity }) => similarity >= minSimilarity).length,
    [data.edges, minSimilarity],
  );
  const minPct = Math.round(minSimilarity * 100);
  const defaultMin = defaultMinSimilarity(mode);
  const forcesCustomized = forces.centerStrength !== DEFAULT_GRAPH_FORCES.centerStrength
    || forces.repelStrength !== DEFAULT_GRAPH_FORCES.repelStrength
    || forces.linkStrength !== DEFAULT_GRAPH_FORCES.linkStrength
    || forces.linkDistance !== DEFAULT_GRAPH_FORCES.linkDistance;
  const controlsCustomized = minPct !== Math.round(defaultMin * 100) || forcesCustomized;
  const resetControls = () => {
    setMinSimilarity(defaultMin);
    setMinCustomized(false);
    setForces({ ...DEFAULT_GRAPH_FORCES });
  };
  const modeInfo = modes.find(({ value }) => value === mode)!;

  return (
    <div className="graph-page" data-building={build.status !== "idle" ? "" : undefined}>
      <h1 className="sr-only">Similarity graph</h1>
      <div className="graph-bar">
        <div className="model-scroll">
          <div className="model-switch" role="group" aria-label="Similarity model">
            {modes.map(({ value, label, detail }) => (
              <button
                key={value} type="button" className="model-btn" aria-pressed={mode === value} title={detail}
                onClick={() => {
                  setMode(value);
                  if (!minCustomized) setMinSimilarity(defaultMinSimilarity(value));
                  if (failedMode === value) retryGraph();
                }}
              >
                {label}
                {value !== "hybrid" && <span className="model-count num" title={`${data.modelCoverage[value]} albums embedded`}>{data.modelCoverage[value]}</span>}
              </button>
            ))}
          </div>
        </div>
        <GraphSearch
          nodes={data.nodes}
          onPick={select}
          onMatches={(matches) => engine.current?.setMatches(new Map(matches.map(({ id, similarity }) => [id, Number(similarity)])))}
        />
        <button
          type="button"
          className="btn-secondary graph-build-trigger"
          aria-pressed={build.status !== "idle"}
          aria-label={build.status === "idle" ? "Live build" : "Stop build"}
          title={build.status === "idle" ? "Live build" : "Stop build"}
          disabled={!data.nodes.length}
          onClick={() => {
            if (build.status === "idle") engine.current?.startLiveBuild(buildRate);
            else engine.current?.stopLiveBuild();
          }}
        >
          {build.status === "idle" ? <Play aria-hidden="true" /> : <Square aria-hidden="true" />}
          <span className="graph-btn-label">{build.status === "idle" ? "Live build" : "Stop build"}</span>
        </button>
        <button
          type="button"
          className="btn-primary graph-pick"
          aria-label="Pick random album"
          title="Pick random"
          onClick={() => setPickerOpen(true)}
          aria-haspopup="dialog"
        >
          <Dices aria-hidden="true" />
          <span className="graph-btn-label">Pick random</span>
        </button>
      </div>

      <div className="graph-stage" data-inspecting={target ? "" : undefined}>
        <canvas
          ref={canvas} className="graph-canvas" tabIndex={0}
          aria-label={`Similarity map of ${data.nodes.length} albums under the ${modeInfo.label} model. Drag to pan, scroll or pinch to zoom, click a node to inspect. Arrow keys pan, plus and minus zoom, 0 fits.`}
        />
        {(loading || failed || !data.edges.length) && (
          <div className="graph-status" role="status">
            {loading ? `Loading ${modeInfo.label} links…` : failed ? (
              <>
                Couldn’t load {modeInfo.label} links.{" "}
                <button type="button" className="btn-secondary" onClick={retryGraph}>Retry</button>
              </>
            )
              : !data.nodes.length ? "No albums on the map yet." : `No ${modeInfo.label} links yet. Embeddings may still be computing.`}
          </div>
        )}
        {hover && (hoverNode || hoverRelease) && (
          <div className="graph-tooltip graph-tooltip-card" style={{ left: hover.x, top: hover.y }} aria-hidden="true">
            {hoverNode && (
              <span className="graph-tip-cover">
                <CoverArt album={hoverNode} artists={[]} sizes="40px" thumbWidth={96} />
              </span>
            )}
            <span className="graph-tip-text">
              <strong>{hoverNode ? hoverNode.title : hoverRelease!.title}</strong>
              <span>{hoverNode ? statusName(hoverNode.status) : hoverRelease!.artistName}</span>
            </span>
          </div>
        )}

        {build.status !== "idle" && (
          <div className="graph-build-dock" role="region" aria-label="Live graph build controls">
            <div className="build-dock-actions">
              {build.status === "running" ? (
                <button type="button" className="icon-btn build-btn" aria-label="Pause live build" title="Pause"
                  onClick={() => engine.current?.pauseLiveBuild()}>
                  <Pause aria-hidden="true" />
                </button>
              ) : build.status === "paused" ? (
                <button type="button" className="icon-btn build-btn" aria-label="Resume live build" title="Continue"
                  onClick={() => engine.current?.resumeLiveBuild()}>
                  <Play aria-hidden="true" />
                </button>
              ) : (
                <button type="button" className="icon-btn build-btn" aria-label="Replay live build" title="Replay"
                  onClick={() => engine.current?.restartLiveBuild(buildRate)}>
                  <Play aria-hidden="true" />
                </button>
              )}
              <button type="button" className="icon-btn build-btn" aria-label="Restart live build" title="Restart"
                onClick={() => engine.current?.restartLiveBuild(buildRate)}>
                <RotateCcw aria-hidden="true" />
              </button>
              <button type="button" className="icon-btn build-btn" aria-label="Stop live build and show full graph" title="Stop"
                onClick={() => engine.current?.stopLiveBuild()}>
                <Square aria-hidden="true" />
              </button>
            </div>
            <div className="build-dock-speed">
              <label htmlFor="graph-build-speed" className="build-dock-label">
                Speed <span className="num">{buildRate}/s</span>
              </label>
              <input
                id="graph-build-speed"
                type="range"
                className="focus-range build-range"
                min={0}
                max={100}
                step={1}
                value={buildRateToSlider(buildRate)}
                aria-valuetext={`${buildRate} albums per second`}
                style={{ "--fill": `${buildRateToSlider(buildRate)}%` } as React.CSSProperties}
                onChange={(event) => {
                  const nextRate = sliderToBuildRate(Number(event.target.value));
                  setBuildRate(nextRate);
                  engine.current?.setLiveBuildRate(nextRate);
                }}
              />
            </div>
            <div className="build-dock-meta">
              <span className="num">{build.revealed.toLocaleString()} / {build.total.toLocaleString()}</span>
              {build.manualCamera ? (
                <button
                  type="button"
                  className="build-camera-pill"
                  title="Auto-zoom resumes after 6s of inactivity (click to follow now)"
                  onClick={() => engine.current?.resumeLiveBuildCamera()}
                >
                  Manual zoom · follow
                </button>
              ) : (
                <span className="build-status-tag">
                  {build.status === "paused" ? "Paused" : build.status === "done" ? "Complete" : "Auto-zoom"}
                </span>
              )}
            </div>
          </div>
        )}

        {viewportLost && build.status === "idle" && (
          <button
            type="button"
            className="graph-lost-pill"
            onClick={() => engine.current?.fit(true)}
            title="No albums in view — recenter now (auto-recenters after 5s idle)"
          >
            <LocateFixed aria-hidden="true" />
            <span>Back to graph</span>
          </button>
        )}

        <div className="graph-legend" role="group" aria-label="Show or hide node types">
          {legend.filter(({ kind }) => kind !== "external" || counts.external).map(({ kind, label }) => (
            <button
              key={kind} type="button" className="legend-pill" aria-pressed={!hidden.has(kind)}
              onClick={() => setHidden((current) => {
                const next = new Set(current);
                if (!next.delete(kind)) next.add(kind);
                return next;
              })}
            >
              <span className={`swatch swatch-${kind}`} aria-hidden="true" />
              {label}<span className="legend-count num">{counts[kind]}</span>
            </button>
          ))}
        </div>
        <div className="graph-controls-br">
          <div
            className="links-control"
            onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setLinksOpen(false); }}
            onKeyDown={(event) => { if (event.key === "Escape" && linksOpen) { event.stopPropagation(); setLinksOpen(false); } }}
          >
            {linksOpen && (
              <div id="links-threshold-panel" className="links-pop" role="region" aria-label="Graph links and forces">
                <div className="links-pop-head">
                  <label htmlFor="links-threshold-range" className="links-pop-label">Min similarity</label>
                  <span className="links-pop-value num">≥ {minPct}%</span>
                </div>
                <input
                  id="links-threshold-range"
                  type="range"
                  className="focus-range links-range"
                  min={0}
                  max={99}
                  step={1}
                  value={minPct}
                  aria-valuetext={`At least ${minPct} percent similarity`}
                  style={{ "--fill": `${(minPct / 99) * 100}%` } as React.CSSProperties}
                  onChange={(event) => {
                    setMinSimilarity(Number(event.target.value) / 100);
                    setMinCustomized(true);
                  }}
                />
                <div className="links-pop-foot">
                  <span className="num">{visibleEdges} of {data.edges.length} links</span>
                </div>

                <div className="forces-divider" />
                <p className="forces-heading">Forces</p>

                <div className="links-pop-head">
                  <label htmlFor="force-center-range" className="links-pop-label">Center force</label>
                  <span className="links-pop-value num">{forces.centerStrength.toFixed(3)}</span>
                </div>
                <input
                  id="force-center-range"
                  type="range"
                  className="focus-range links-range"
                  min={0.001}
                  max={0.25}
                  step={0.001}
                  value={forces.centerStrength}
                  style={{ "--fill": `${((forces.centerStrength - 0.001) / (0.25 - 0.001)) * 100}%` } as React.CSSProperties}
                  onChange={(event) => setForces((cur) => ({ ...cur, centerStrength: Number(event.target.value) }))}
                />

                <div className="links-pop-head">
                  <label htmlFor="force-repel-range" className="links-pop-label">Repel force</label>
                  <span className="links-pop-value num">{Math.round(forces.repelStrength)}</span>
                </div>
                <input
                  id="force-repel-range"
                  type="range"
                  className="focus-range links-range"
                  min={50}
                  max={6000}
                  step={25}
                  value={forces.repelStrength}
                  style={{ "--fill": `${((forces.repelStrength - 50) / (6000 - 50)) * 100}%` } as React.CSSProperties}
                  onChange={(event) => setForces((cur) => ({ ...cur, repelStrength: Number(event.target.value) }))}
                />

                <div className="links-pop-head">
                  <label htmlFor="force-link-range" className="links-pop-label">Link force</label>
                  <span className="links-pop-value num">{forces.linkStrength.toFixed(2)}</span>
                </div>
                <input
                  id="force-link-range"
                  type="range"
                  className="focus-range links-range"
                  min={0.05}
                  max={2.5}
                  step={0.05}
                  value={forces.linkStrength}
                  style={{ "--fill": `${((forces.linkStrength - 0.05) / (2.5 - 0.05)) * 100}%` } as React.CSSProperties}
                  onChange={(event) => setForces((cur) => ({ ...cur, linkStrength: Number(event.target.value) }))}
                />

                <div className="links-pop-head">
                  <label htmlFor="force-distance-range" className="links-pop-label">Link distance</label>
                  <span className="links-pop-value num">{Math.round(forces.linkDistance)}</span>
                </div>
                <input
                  id="force-distance-range"
                  type="range"
                  className="focus-range links-range"
                  min={20}
                  max={600}
                  step={5}
                  value={forces.linkDistance}
                  style={{ "--fill": `${((forces.linkDistance - 20) / (600 - 20)) * 100}%` } as React.CSSProperties}
                  onChange={(event) => setForces((cur) => ({ ...cur, linkDistance: Number(event.target.value) }))}
                />

                {controlsCustomized && (
                  <div className="links-pop-foot">
                    <span />
                    <button type="button" className="text-btn" onClick={resetControls}>Reset defaults</button>
                  </div>
                )}
              </div>
            )}
            <button
              type="button"
              className="links-pill"
              aria-expanded={linksOpen}
              aria-controls="links-threshold-panel"
              data-active={controlsCustomized || undefined}
              onClick={() => setLinksOpen((open) => !open)}
              title="Adjust link threshold and graph forces"
            >
              <SlidersHorizontal aria-hidden="true" />
              <span>Forces</span>
              {minPct > 0 && <span className="links-pill-val num">≥{minPct}%</span>}
            </button>
          </div>
          <div className="graph-zoom" role="group" aria-label="Zoom">
            <button type="button" className="icon-btn" aria-label="Zoom in" onClick={() => engine.current?.zoomBy(1.3)}><Plus aria-hidden="true" /></button>
            <button type="button" className="icon-btn" aria-label="Zoom out" onClick={() => engine.current?.zoomBy(1 / 1.3)}><Minus aria-hidden="true" /></button>
            <button type="button" className="icon-btn" aria-label="Fit graph to view" onClick={() => engine.current?.fit()}><Maximize aria-hidden="true" /></button>
          </div>
        </div>

        {target && (
          <GraphInspector
            target={target}
            neighbors={selectedNeighbors}
            discovery={selectedAlbum ? discoveries[selectedAlbum.id] : undefined}
            onDiscover={() => selectedAlbum && discover(selectedAlbum)}
            onClose={() => select(null)}
            onSelect={select}
            onInspectAlbum={(album) => setSheetSeed({
              id: album.id,
              slug: album.slug,
              title: album.title,
              status: album.status,
              rating: null,
              coverPath: album.coverPath,
              coverUrl: album.coverUrl,
            })}
            adds={adds} onAdd={add} saveToSpotify={saveToSpotify} onSaveToSpotify={setSaveToSpotify}
          />
        )}
      </div>

      {pickerOpen && (
        <RandomDialog
          selected={selectedAlbum} mode={mode} onClose={() => setPickerOpen(false)}
          onLocate={select} canLocate={(id) => albums.has(id)}
        />
      )}

      <AlbumSheetHost
        seed={sheetSeed}
        onClose={() => setSheetSeed(null)}
        onGraph={(slug) => {
          setSheetSeed(null);
          const match = data.nodes.find((n) => n.slug === slug);
          if (match) {
            select(match.id);
            window.history.replaceState(null, "", `/graph?album=${encodeURIComponent(slug)}`);
          }
        }}
      />
    </div>
  );
}
