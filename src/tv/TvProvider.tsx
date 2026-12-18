import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { api, APP_VERSION, type InstalledSourceSummary, type SourceStateSnapshot, type TvSyncEnvelope } from "../shared/api/api";
import { formatUserError } from "../shared/api/errorFormat";
import { N_, tr, trDynamic } from "../shared/i18n";
import { exportSourceOrganizationMap } from "../shared/lan/merge";
import {
  LAN_EVENTS,
  type LanHandoffEvent,
  type LanSourcesReceivedEvent,
  type LanSyncPayload,
  type LanSyncReceivedEvent,
  type SourceCookiesUpdatedEvent,
} from "../shared/lan/types";
import { TV_COOKIES_UPDATED_DOM_EVENT } from "./siteAccessError";
import { setStrictSecurity as setStrictSecurityMode } from "../shared/lib/securityMode";
import { applySourceCatalogChange, extractSourceChangedSnapshot, mergeSourceCatalogSnapshot, notifySourceChanged, SOURCE_CATALOG_CHANGED_EVENT } from "../shared/lib/sourceEvents";
import { useContentPreferences } from "../shared/model/contentPreferences";
import { autoLineEnabled, initAutoLine, setAutoLineSupported } from "../shared/network/autoLine";
import { setActiveCoverAspectSource } from "../shared/ui/coverFit";
import { readLanBgSync, writeLanBgSync } from "../shared/storage/storage";
import {
  clearHistory as clearLocalHistory,
  exportAllSourceSnapshots,
  initializeLibrary,
  listLibrary,
  saveProgress,
  setFavorite,
  setLibrarySource,
  subscribeLibrary,
  type LibraryChange,
} from "./library";
import { contentKey, type TvContent, type TvLibraryEntry, type TvProgress } from "./model";
import { usePlaybackPreferences } from "./preferences";
import { runSilentSourceUpdate } from "../shared/model/sourceAutoUpdate";
import { installAndroidBrowserFetchBridge } from "../shared/lib/sourceBrowserFetch";
import { setCatalogSource } from "./search/catalog";
import { applyTvLanSyncPayload, applyTvSyncEnvelope } from "./tvSync";

const TRANSIENT_ERROR_MS = 6000;
const LINE_RETRY_DELAYS_MS = [800, 2000, 5000] as const;
const PEER_SNAPSHOT_DEBOUNCE_MS = 250;
const PEER_SNAPSHOT_THROTTLE_MS = 30_000;
const LEGACY_ACCOUNT_STORAGE_KEY = "hghubx_accounts_v1";

function hasLegacyAccountStorage(): boolean {
  try {
    return localStorage.getItem(LEGACY_ACCOUNT_STORAGE_KEY) !== null;
  } catch {
    // Storage-denied must stay visible through initializeLibrary(identity), not be skipped.
    return true;
  }
}

function resolveActiveSourceId(snap: SourceStateSnapshot | null | "unsupported"): string | null {
  if (!snap || snap === "unsupported") return null;
  const active =
    snap.sources.find((s) => s.active) ??
    (snap.activeSourceId ? snap.sources.find((s) => s.id === snap.activeSourceId) ?? null : null);
  return active?.id?.trim() || null;
}

function formatTvError(err: unknown): string {
  return formatUserError(err, N_("common.loadFailed"));
}

function compareLibraryEntries(a: TvLibraryEntry, b: TvLibraryEntry): number {
  return (b.progress?.updatedAt ?? 0) - (a.progress?.updatedAt ?? 0) || a.key.localeCompare(b.key);
}

function patchLibraryEntry(current: TvLibraryEntry[], entry: TvLibraryEntry): TvLibraryEntry[] {
  const keep = entry.favorite || Boolean(entry.progress);
  const index = current.findIndex((item) => item.key === entry.key);
  if (!keep) {
    if (index < 0) return current;
    const next = current.slice();
    next.splice(index, 1);
    return next;
  }
  if (index === 0) {
    const second = current[1];
    if (!second || compareLibraryEntries(entry, second) <= 0) {
      const next = current.slice();
      next[0] = entry;
      return next;
    }
  }
  const next = index >= 0 ? current.slice() : [...current, entry];
  if (index >= 0) next[index] = entry;
  next.sort(compareLibraryEntries);
  return next;
}

export type TvSourceState = {
  source: string;
  sourceKey: string;
  sourceState: SourceStateSnapshot | null | "unsupported";
  activeSource: InstalledSourceSummary | null;
  strictSecurity: boolean;
  ready: boolean;
  error: string;
  syncNotice: string;
  incomingHandoff: LanHandoffEvent | null;
  lanBackgroundEnabled: boolean;
};

export type TvActionsState = {
  refreshSourceState: () => void;
  setStrictSecurity: (strict: boolean) => Promise<boolean>;
  clearIncomingHandoff: () => void;
  setLanBackgroundEnabled: (enabled: boolean) => void;
  setLanUiActive: (active: boolean) => void;
  buildLanSyncSnapshot: () => Promise<LanSyncPayload>;
  applyIncomingLanSync: (
    payload: LanSyncPayload,
    meta?: { fromDeviceId?: string; fromName?: string },
  ) => Promise<string>;
  notifySyncNotice: (msg: string) => void;
  retry: () => void;
  retryLineState: () => void;
  reload: () => Promise<void>;
  toggleFavorite: (content: TvContent) => Promise<void>;
  progress: (value: TvProgress, options?: { flushPeer?: boolean }) => Promise<void>;
  flushPeerSnapshot: () => void;
  clearHistory: () => Promise<void>;
};

type TvState = TvSourceState & TvActionsState & { library: TvLibraryEntry[] };

type TvLibraryStore = {
  getSnapshot: () => TvLibraryEntry[];
  subscribe: (listener: () => void) => () => void;
};

const TvSourceContext = createContext<TvSourceState | null>(null);
const TvActionsContext = createContext<TvActionsState | null>(null);
const TvLibraryContext = createContext<TvLibraryStore | null>(null);

export function TvProvider({ children }: { children: ReactNode }) {
  const [lineBase, setLineBase] = useState("");
  const [lineLoaded, setLineLoaded] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const [sourceState, setSourceState] = useState<SourceStateSnapshot | null | "unsupported">(null);
  const [sourceStateSynced, setSourceStateSynced] = useState(false);
  const [strictSecurity, setStrictSecurityState] = useState(true);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [syncNotice, setSyncNotice] = useState("");
  const [incomingHandoff, setIncomingHandoff] = useState<LanHandoffEvent | null>(null);
  const [lanBackgroundEnabled, setLanBackgroundEnabled] = useState<boolean>(readLanBgSync);
  const [lanUiActive, setLanUiActiveState] = useState(false);
  const [retryId, setRetry] = useState(0);

  const prefs = useContentPreferences();
  const playback = usePlaybackPreferences();

  const alive = useRef(false);
  const libraryRef = useRef<TvLibraryEntry[]>([]);
  const libraryListenersRef = useRef(new Set<() => void>());
  const libraryStore = useMemo<TvLibraryStore>(() => ({
    getSnapshot: () => libraryRef.current,
    subscribe: (listener) => {
      libraryListenersRef.current.add(listener);
      return () => { libraryListenersRef.current.delete(listener); };
    },
  }), []);
  const commitLibrary = useCallback((next: TvLibraryEntry[]) => {
    if (libraryRef.current === next) return;
    libraryRef.current = next;
    libraryListenersRef.current.forEach((listener) => listener());
  }, []);

  const readyRef = useRef(ready);
  readyRef.current = ready;
  const lineBaseRef = useRef(lineBase);
  lineBaseRef.current = lineBase;
  const lineLoadedRef = useRef(lineLoaded);
  lineLoadedRef.current = lineLoaded;
  const prefsRef = useRef(prefs.preferences);
  prefsRef.current = prefs.preferences;
  const playbackRef = useRef(playback);
  playbackRef.current = playback;
  const playbackQualityRef = useRef(playback.quality);
  playbackQualityRef.current = playback.quality;
  const lanBackgroundEnabledRef = useRef(lanBackgroundEnabled);
  lanBackgroundEnabledRef.current = lanBackgroundEnabled;
  const lanUiActiveRef = useRef(false);
  const buildLanSyncSnapshotRef = useRef<(() => Promise<LanSyncPayload>) | null>(null);
  const sourceGeneration = useRef(0);
  const sourceStateGeneration = useRef(0);
  const sourceStatePromiseRef = useRef<Promise<SourceStateSnapshot | "unsupported"> | null>(null);
  const reloadGeneration = useRef(0);
  const prevLibrarySourceRef = useRef<string | null | undefined>(undefined);
  const currentLibrarySourceRef = useRef<string | null>(null);
  const pendingFavorites = useRef(new Set<string>());
  const lastSyncIdRef = useRef(0);
  const noticeTimerRef = useRef(0);
  const errorTimerRef = useRef(0);
  const lineRetryTimerRef = useRef(0);
  const peerTimerRef = useRef(0);
  const peerTimerModeRef = useRef<"none" | "throttled" | "immediate">("none");
  const lastPeerSnapshotAtRef = useRef(0);
  const peerDirtyRef = useRef(false);
  const pendingImmediatePeerFlushCountRef = useRef(0);

  const clearError = useCallback(() => {
    window.clearTimeout(errorTimerRef.current);
    errorTimerRef.current = 0;
    setError("");
  }, []);

  const reportError = useCallback((err: unknown, persistent = false) => {
    window.clearTimeout(errorTimerRef.current);
    errorTimerRef.current = 0;
    const message = formatTvError(err);
    setError(message);
    if (!persistent) {
      errorTimerRef.current = window.setTimeout(() => {
        errorTimerRef.current = 0;
        if (alive.current) setError("");
      }, TRANSIENT_ERROR_MS);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      window.clearTimeout(noticeTimerRef.current);
      window.clearTimeout(errorTimerRef.current);
      window.clearTimeout(lineRetryTimerRef.current);
      window.clearTimeout(peerTimerRef.current);
    };
  }, []);

  const fetchSourceState = useCallback((): Promise<SourceStateSnapshot | "unsupported"> => {
    const req = ++sourceStateGeneration.current;
    setSourceStateSynced(false);
    const task: Promise<SourceStateSnapshot | "unsupported"> = api.sourceState()
      .then((snap): SourceStateSnapshot | "unsupported" =>
        snap && typeof snap === "object" && Array.isArray(snap.sources) ? snap : "unsupported",
      )
      .catch((): "unsupported" => "unsupported");
    sourceStatePromiseRef.current = task;
    void task.then((resolved) => {
      if (!alive.current || req !== sourceStateGeneration.current) return;
      setSourceState(prev => resolved === "unsupported" ? resolved : mergeSourceCatalogSnapshot(prev, resolved));
      setSourceStateSynced(true);
    });
    return task;
  }, []);

  const refreshSourceState = useCallback(() => {
    void fetchSourceState();
  }, [fetchSourceState]);

  const activeSource: InstalledSourceSummary | null =
    sourceState && sourceState !== "unsupported"
      ? (sourceState.sources.find((s) => s.active) ??
         (sourceState.activeSourceId ? sourceState.sources.find((s) => s.id === sourceState.activeSourceId) ?? null : null))
      : null;

  const effectiveSource =
    lineLoaded && sourceState !== null && sourceStateSynced
      ? (lineBase || (activeSource ? `source://${activeSource.id}` : sourceState === "unsupported" ? "unsupported" : ""))
      : "";
  const sourceKey = effectiveSource ? `${effectiveSource}@${activeSource?.id ?? ""}@${epoch}` : "";

  const pushPeerSnapshotNow = useCallback(() => {
    window.clearTimeout(peerTimerRef.current);
    peerTimerRef.current = 0;
    peerTimerModeRef.current = "none";
    if (!readyRef.current || (!lanBackgroundEnabledRef.current && !lanUiActiveRef.current)) return;
    peerDirtyRef.current = false;
    lastPeerSnapshotAtRef.current = Date.now();
    const buildSnap = buildLanSyncSnapshotRef.current;
    if (buildSnap) {
      void buildSnap()
        .then((snap) => {
          if (alive.current) void api.lanUpdateLocalSnapshot(snap).catch(() => {});
        })
        .catch(() => {});
    }
    const favs: number[] = [];
    const postFavs: number[] = [];
    const history: { id: number; ep: number; t: number; dur: number; at: number }[] = [];
    for (const item of libraryRef.current) {
      if (item.favorite) {
        if (item.content.kind === "video") favs.push(item.content.id);
        else postFavs.push(item.content.id);
      }
      if (item.progress && item.content.kind === "video") {
        history.push({
          id: item.content.id,
          ep: Math.max(1, Number(item.progress.part) || 1),
          t: item.progress.seconds,
          dur: item.progress.duration,
          at: item.progress.updatedAt,
        });
      }
    }
    const cp = prefsRef.current;
    void api.tvPeerUpdateSnapshot({
      favs,
      postFavs,
      history,
      contentPreferences: {
        blockedTags: cp.blockedTags,
        pinnedTags: cp.pinnedTags.map(tag => tag.name),
        paused: cp.paused,
        hideUntagged: cp.hideUntagged,
      },
      preferHevc: playbackQualityRef.current === "hevc",
      autoLine: autoLineEnabled(),
      lineBase: lineBaseRef.current || null,
    }).catch(() => {});
  }, []);

  const schedulePeerSnapshot = useCallback((throttled: boolean) => {
    if (!readyRef.current) return;
    peerDirtyRef.current = true;
    if (!throttled) {
      window.clearTimeout(peerTimerRef.current);
      peerTimerModeRef.current = "immediate";
      peerTimerRef.current = window.setTimeout(pushPeerSnapshotNow, PEER_SNAPSHOT_DEBOUNCE_MS);
      return;
    }
    if (peerTimerModeRef.current === "immediate") return;
    const elapsed = Date.now() - lastPeerSnapshotAtRef.current;
    if (elapsed >= PEER_SNAPSHOT_THROTTLE_MS) {
      window.clearTimeout(peerTimerRef.current);
      peerTimerModeRef.current = "immediate";
      peerTimerRef.current = window.setTimeout(pushPeerSnapshotNow, PEER_SNAPSHOT_DEBOUNCE_MS);
      return;
    }
    if (peerTimerRef.current) return;
    peerTimerModeRef.current = "throttled";
    peerTimerRef.current = window.setTimeout(
      pushPeerSnapshotNow,
      Math.max(PEER_SNAPSHOT_DEBOUNCE_MS, PEER_SNAPSHOT_THROTTLE_MS - elapsed),
    );
  }, [pushPeerSnapshotNow]);

  const reload = useCallback(async () => {
    const generation = ++reloadGeneration.current;
    const items = await listLibrary();
    if (alive.current && generation === reloadGeneration.current) {
      commitLibrary(items);
      schedulePeerSnapshot(false);
      if (readyRef.current) clearError();
    }
  }, [clearError, commitLibrary, schedulePeerSnapshot]);

  const loadLineState = useCallback((resetSource: boolean) => {
    window.clearTimeout(lineRetryTimerRef.current);
    lineRetryTimerRef.current = 0;
    const current = ++sourceGeneration.current;
    if (resetSource) {
      // Invalidate the old response eligibility before reading the actual source.
      setCatalogSource("");
      setLineBase("");
      setLineLoaded(false);
      setEpoch((e) => e + 1);
    }
    const attempt = (index: number) => {
      if (!alive.current || current !== sourceGeneration.current) return;
      void api.lineState().then((state) => {
        if (!alive.current || current !== sourceGeneration.current) return;
        window.clearTimeout(lineRetryTimerRef.current);
        lineRetryTimerRef.current = 0;
        setLineBase(state.base);
        setLineLoaded(true);
        clearError();
      }).catch((e) => {
        if (!alive.current || current !== sourceGeneration.current) return;
        reportError(e, false);
        if (index < LINE_RETRY_DELAYS_MS.length) {
          lineRetryTimerRef.current = window.setTimeout(() => {
            attempt(index + 1);
          }, LINE_RETRY_DELAYS_MS[index]);
        }
      });
    };
    attempt(0);
  }, [clearError, reportError]);

  const retryLineState = useCallback(() => {
    loadLineState(false);
  }, [loadLineState]);

  const setStrictSecurity = useCallback(async (strict: boolean) => {
    const applied = await api.securitySet(strict);
    const confirmed = typeof applied === "boolean" ? applied : strict;
    setStrictSecurityMode(confirmed);
    if (alive.current) {
      setStrictSecurityState(confirmed);
      clearError();
    }
    return confirmed;
  }, [clearError]);

  // Start sourceState before boot so boot awaits the same in-flight snapshot once
  // and scopes its single cold-start listLibrary() scan directly to the active source.
  useEffect(() => {
    void fetchSourceState();
    const onSource = (event: Event) => {
      const snapshot = extractSourceChangedSnapshot(event);
      if (snapshot) {
        sourceStateGeneration.current++;
        sourceStatePromiseRef.current = Promise.resolve(snapshot);
        setSourceState(snapshot);
        setSourceStateSynced(true);
        return;
      }
      void fetchSourceState();
    };
    const onCatalogChanged = (event: Event) => setSourceState(prev => applySourceCatalogChange(prev, event));
    window.addEventListener("hg:source-changed", onSource);
    window.addEventListener(SOURCE_CATALOG_CHANGED_EVENT, onCatalogChanged);
    return () => {
      sourceStateGeneration.current++;
      sourceStatePromiseRef.current = null;
      window.removeEventListener("hg:source-changed", onSource);
      window.removeEventListener(SOURCE_CATALOG_CHANGED_EVENT, onCatalogChanged);
    };
  }, [fetchSourceState]);

  useEffect(() => {
    let disposed = false;
    void (async () => {
      try {
        clearError();
        const generation = sourceGeneration.current;
        const sourceSnapPromise = sourceStatePromiseRef.current ?? fetchSourceState();
        let boot: Awaited<ReturnType<typeof api.boot>>;
        let sourceSnap: SourceStateSnapshot | "unsupported";
        if (hasLegacyAccountStorage()) {
          [boot, sourceSnap] = await Promise.all([api.boot(), sourceSnapPromise]);
          if (disposed) return;
          const strict = boot.strict_security !== false;
          setStrictSecurityState(strict);
          setStrictSecurityMode(strict);
          await initializeLibrary(boot.pending_migration_identity);
        } else {
          [boot, , sourceSnap] = await Promise.all([api.boot(), initializeLibrary(), sourceSnapPromise]);
          if (disposed) return;
          const strict = boot.strict_security !== false;
          setStrictSecurityState(strict);
          setStrictSecurityMode(strict);
          if (boot.pending_migration_identity) {
            await initializeLibrary(boot.pending_migration_identity);
          }
        }
        if (disposed) return;
        const latestSnap = sourceStatePromiseRef.current
          ? await sourceStatePromiseRef.current
          : sourceSnap;
        if (disposed) return;
        const nextSourceId = resolveActiveSourceId(latestSnap);
        currentLibrarySourceRef.current = nextSourceId;
        setLibrarySource(nextSourceId);
        await reload();
        if (disposed) return;
        prevLibrarySourceRef.current = nextSourceId;
        if (generation === sourceGeneration.current) {
          setLineBase(boot.base);
          setLineLoaded(true);
        }
        setReady(true);
        clearError();
      } catch (err) {
        if (!disposed) reportError(err, true);
      }
    })();
    return () => {
      disposed = true;
      reloadGeneration.current++;
      window.clearTimeout(noticeTimerRef.current);
    };
  }, [retryId, fetchSourceState, reload, clearError, reportError]);

  const sourceStateRef = useRef(sourceState);
  sourceStateRef.current = sourceState;
  const activeSourceRef = useRef(activeSource);
  activeSourceRef.current = activeSource;
  const tvSourceReady = ready && sourceState !== null && sourceState !== "unsupported";

  const setLanUiActive = useCallback((active: boolean) => {
    lanUiActiveRef.current = active;
    setLanUiActiveState(active);
  }, []);

  const clearIncomingHandoff = useCallback(() => {
    setIncomingHandoff(null);
  }, []);

  const notifySyncNotice = useCallback((msg: string) => {
    if (!alive.current || !msg) return;
    setSyncNotice(msg);
    window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => {
      if (alive.current) setSyncNotice("");
    }, 4200);
  }, []);

  const buildLanSyncSnapshot = useCallback(async (): Promise<LanSyncPayload> => {
    const snap = sourceStateRef.current;
    const installedIds =
      snap && snap !== "unsupported" ? snap.sources.map((s) => s.id) : undefined;
    const libraries = await exportAllSourceSnapshots(installedIds);
    const activeSid = activeSourceRef.current?.id?.trim();
    const currentLine = lineBaseRef.current;
    const lineBySource = activeSid && currentLine ? { [activeSid]: currentLine } : undefined;
    const sourceOrg = exportSourceOrganizationMap(installedIds);
    return {
      libraries,
      contentPrefs: {
        blockedTags: prefsRef.current.blockedTags,
        pinnedTags: prefsRef.current.pinnedTags.map(tag => tag.name),
      },
      ...(Object.keys(sourceOrg).length > 0 ? { sourceOrg } : {}),
      playbackPrefs: {
        preferHevc: playbackRef.current.quality === "hevc",
        autoLine: autoLineEnabled(),
        ...(lineBySource ? { lineBySource } : {}),
      },
    };
  }, []);
  buildLanSyncSnapshotRef.current = buildLanSyncSnapshot;

  const applyIncomingLanSync = useCallback(async (
    payload: LanSyncPayload,
    meta?: { fromDeviceId?: string; fromName?: string },
  ): Promise<string> => {
    const snap = sourceStateRef.current;
    const installedSourceIds =
      snap && snap !== "unsupported" ? snap.sources.map((s) => s.id) : undefined;
    const result = await applyTvLanSyncPayload(payload, {
      installedSourceIds,
      activeSourceId: activeSourceRef.current?.id ?? null,
    });
    if (!alive.current) return result.summary;
    await reload();
    if (!alive.current) return result.summary;
    clearError();
    if (payload.playbackPrefs) {
      window.dispatchEvent(new Event("hg:line-changed"));
    }
    const msg = meta?.fromName ? `${trDynamic(meta.fromName)} · ${result.summary}` : result.summary;
    notifySyncNotice(msg);
    return result.summary;
  }, [reload, clearError, notifySyncNotice]);

  useEffect(() => installAndroidBrowserFetchBridge(), []);

  useEffect(() => {
    if (!tvSourceReady) return;
    const timer = window.setTimeout(() => {
      void runSilentSourceUpdate(sourceStateRef.current, { force: true });
    }, 800);
    return () => window.clearTimeout(timer);
  }, [tvSourceReady]);

  useEffect(() => {
    if (!ready) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void runSilentSourceUpdate(sourceStateRef.current);
        if (!lineLoadedRef.current) retryLineState();
      }
    };
    const onOnline = () => {
      if (!lineLoadedRef.current) retryLineState();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
    };
  }, [ready, retryLineState]);

  useEffect(() => {
    setCatalogSource(effectiveSource);
  }, [effectiveSource]);

  useEffect(() => {
    if (!sourceStateSynced) return;
    setActiveCoverAspectSource(activeSource?.id?.trim() || null, activeSource?.coverAspect ?? null);
  }, [sourceStateSynced, activeSource?.id, activeSource?.coverAspect]);

  useEffect(() => {
    if (!ready || !sourceStateSynced) return;
    const nextSourceId = activeSource?.id?.trim() || null;
    if (prevLibrarySourceRef.current === nextSourceId) return;
    const switched = prevLibrarySourceRef.current !== undefined;
    prevLibrarySourceRef.current = nextSourceId;
    currentLibrarySourceRef.current = nextSourceId;
    setLibrarySource(nextSourceId);
    if (switched) commitLibrary([]);
    void reload().catch((e) => {
      if (!alive.current) return;
      if (switched) commitLibrary([]);
      reportError(e, false);
    });
  }, [ready, sourceStateSynced, activeSource?.id, commitLibrary, reload, reportError]);

  const tvAutoLineSupported =
    ready && Boolean(effectiveSource) && (sourceState === "unsupported" || Boolean(activeSource?.capabilities.lines));

  useEffect(() => {
    setAutoLineSupported(tvAutoLineSupported);
    if (tvAutoLineSupported) {
      initAutoLine();
    }
  }, [tvAutoLineSupported]);

  useEffect(() => subscribeLibrary((change: LibraryChange) => {
    if (!readyRef.current) return;
    if (change.kind === "upsert") {
      if (change.sourceId !== currentLibrarySourceRef.current) return;
      const next = patchLibraryEntry(libraryRef.current, change.entry);
      if (next !== libraryRef.current) {
        commitLibrary(next);
        const throttled = change.reason === "progress" && pendingImmediatePeerFlushCountRef.current === 0;
        schedulePeerSnapshot(throttled);
      }
      return;
    }
    void reload().catch((e) => { if (alive.current) reportError(e, false); });
  }), [commitLibrary, reload, reportError, schedulePeerSnapshot]);

  useEffect(() => {
    const changed = () => loadLineState(true);
    window.addEventListener("hg:line-changed", changed);
    window.addEventListener("hg:proxy-changed", changed);
    window.addEventListener("hg:source-changed", changed);
    return () => {
      sourceGeneration.current++;
      window.clearTimeout(lineRetryTimerRef.current);
      lineRetryTimerRef.current = 0;
      window.removeEventListener("hg:line-changed", changed);
      window.removeEventListener("hg:proxy-changed", changed);
      window.removeEventListener("hg:source-changed", changed);
    };
  }, [loadLineState]);

  // Opt-in paired-only background LAN listener (default OFF) + global sync/handoff listeners
  useEffect(() => {
    if (!ready) return;
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];

    const register = <T,>(eventName: string, handler: (payload: T) => void) => {
      void listen<T>(eventName, (e) => {
        if (!disposed && e.payload !== undefined) handler(e.payload);
      })
        .then((fn) => {
          if (disposed) fn();
          else unlisteners.push(fn);
        })
        .catch(() => {});
    };

    const handleLegacySync = async (env: TvSyncEnvelope) => {
      if (disposed || !env || env.syncId <= lastSyncIdRef.current) return;
      lastSyncIdRef.current = env.syncId;
      try {
        const summary = await applyTvSyncEnvelope(env);
        if (disposed) return;
        await reload();
        if (disposed) return;
        clearError();
        notifySourceChanged();
        window.dispatchEvent(new CustomEvent("hg:tv-sync-applied", { detail: { env, summary } }));
        const msg = env.peerName ? `${trDynamic(env.peerName)} · ${summary}` : summary;
        notifySyncNotice(msg);
      } catch (e) {
        if (!disposed) reportError(e, false);
      }
    };

    register<TvSyncEnvelope>("hg:tv-sync-pushed", (env) => {
      void handleLegacySync(env);
    });

    register<LanSyncReceivedEvent>(LAN_EVENTS.syncReceived, (ev) => {
      if (lanUiActiveRef.current) return;
      void applyIncomingLanSync(ev.payload, {
        fromDeviceId: ev.fromDeviceId,
        fromName: ev.fromName,
      }).catch((e) => {
        if (!disposed) reportError(e, false);
      });
    });

    register<LanSourcesReceivedEvent>(LAN_EVENTS.sourcesReceived, (ev) => {
      if (lanUiActiveRef.current) return;
      const importedCount = Array.isArray(ev.imported) ? ev.imported.length : 0;
      if (importedCount <= 0) return;
      notifySourceChanged();
      const summary = tr("lan.sourcesImported", importedCount);
      notifySyncNotice(ev.fromName ? `${trDynamic(ev.fromName)} · ${summary}` : summary);
    });

    register<LanHandoffEvent>(LAN_EVENTS.handoff, (ev) => {
      setIncomingHandoff(ev);
    });

    register<SourceCookiesUpdatedEvent>(LAN_EVENTS.sourceCookiesUpdated, (ev) => {
      const sid = ev.sourceId?.trim() || "";
      const snap = sourceStateRef.current;
      const matched =
        sid && snap && snap !== "unsupported"
          ? snap.sources.find((s) => s.id === sid) ?? null
          : null;
      const label = ev.sourceName?.trim() || matched?.name || sid;
      const domEvent = new CustomEvent<SourceCookiesUpdatedEvent>(TV_COOKIES_UPDATED_DOM_EVENT, {
        detail: ev,
        cancelable: true,
      });
      window.dispatchEvent(domEvent);
      if (ev.fromLan && ev.cookieCount > 0) {
        const msg = domEvent.defaultPrevented
          ? tr("tv.cookiesReceivedAutoRetry", label, ev.cookieCount)
          : tr("lan.cookiesReceivedToast", label, ev.cookieCount);
        notifySyncNotice(msg);
      }
    });

    void (async () => {
      const cfg = await api.lanGetConfig().catch(() => null);
      if (disposed) return;
      const allowBg = cfg ? Boolean(cfg.allowBackground) : readLanBgSync();
      writeLanBgSync(allowBg);
      setLanBackgroundEnabled(allowBg);
      if (!allowBg) return;

      try {
        await api.lanSessionStart({
          deviceName: null,
          deviceKind: "tv",
          edition: "tv",
          appVersion: APP_VERSION,
          discoverable: false,
          allowBackground: true,
        });
        if (disposed) return;
        const snap = await buildLanSyncSnapshot();
        if (disposed) return;
        await api.lanUpdateLocalSnapshot(snap).catch(() => {});
        const st = await api.sourceLanPushStatus().catch(() => null);
        if (!disposed && st?.lastSync && st.lastSync.syncId > lastSyncIdRef.current) {
          void handleLegacySync(st.lastSync);
        }
      } catch {
        // Keep TV playback functional if local network is unavailable on boot.
      }
    })();

    return () => {
      disposed = true;
      for (const fn of unlisteners) {
        try { fn(); } catch { /* ignore */ }
      }
    };
  }, [ready, reload, clearError, reportError, refreshSourceState, notifySyncNotice, buildLanSyncSnapshot, applyIncomingLanSync]);

  // Keep Rust's in-memory LAN snapshot up to date ONLY when background sync or LAN UI is active.
  useEffect(() => {
    if (!ready || (!lanBackgroundEnabled && !lanUiActive)) return;
    schedulePeerSnapshot(false);
    const onOrgChanged = () => schedulePeerSnapshot(false);
    window.addEventListener("hg:source-org-changed", onOrgChanged);
    return () => window.removeEventListener("hg:source-org-changed", onOrgChanged);
  }, [ready, lanBackgroundEnabled, lanUiActive, lineBase, prefs.preferences, playback.quality, sourceState, schedulePeerSnapshot]);

  useEffect(() => {
    if (!ready) return;
    const flushIfDirty = () => {
      if (peerDirtyRef.current) pushPeerSnapshotNow();
    };
    const ensureBgSession = () => {
      if (!lanBackgroundEnabledRef.current || lanUiActiveRef.current) return;
      void api.lanSessionStart({
        deviceName: null,
        deviceKind: "tv",
        edition: "tv",
        appVersion: APP_VERSION,
        discoverable: false,
        allowBackground: true,
      }).catch(() => {});
    };
    const onVisibility = () => {
      if (document.hidden) flushIfDirty();
      else ensureBgSession();
    };
    window.addEventListener("pagehide", flushIfDirty);
    window.addEventListener("online", ensureBgSession);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flushIfDirty);
      window.removeEventListener("online", ensureBgSession);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [ready, pushPeerSnapshotNow]);

  // DetailPage and PlayerPage surface favorite/progress failures locally; avoid duplicating into global tv.error.
  const toggleFavorite = useCallback(async (content: TvContent) => {
    const key = contentKey(content);
    if (pendingFavorites.current.has(key)) return;
    pendingFavorites.current.add(key);
    try {
      const entry = libraryRef.current.find((item) => item.key === key);
      await setFavorite(content, !entry?.favorite);
    } finally {
      pendingFavorites.current.delete(key);
    }
  }, []);

  const progress = useCallback(async (value: TvProgress, options?: { flushPeer?: boolean }) => {
    const immediate = Boolean(options?.flushPeer);
    if (immediate) pendingImmediatePeerFlushCountRef.current++;
    try {
      await saveProgress(value.content, value);
    } finally {
      if (immediate) pendingImmediatePeerFlushCountRef.current = Math.max(0, pendingImmediatePeerFlushCountRef.current - 1);
    }
    if (immediate) pushPeerSnapshotNow();
  }, [pushPeerSnapshotNow]);

  const clearHistory = useCallback(async () => {
    await clearLocalHistory();
    clearError();
  }, [clearError]);

  const retry = useCallback(() => {
    if (readyRef.current && !lineLoadedRef.current) {
      retryLineState();
      return;
    }
    setRetry((r) => r + 1);
  }, [retryLineState]);

  const sourceValue = useMemo<TvSourceState>(() => ({
    source: effectiveSource,
    sourceKey,
    sourceState,
    activeSource,
    strictSecurity,
    ready,
    error,
    syncNotice,
    incomingHandoff,
    lanBackgroundEnabled,
  }), [
    effectiveSource,
    sourceKey,
    sourceState,
    activeSource,
    strictSecurity,
    ready,
    error,
    syncNotice,
    incomingHandoff,
    lanBackgroundEnabled,
  ]);

  const actionsValue = useMemo<TvActionsState>(() => ({
    refreshSourceState,
    setStrictSecurity,
    clearIncomingHandoff,
    setLanBackgroundEnabled,
    setLanUiActive,
    buildLanSyncSnapshot,
    applyIncomingLanSync,
    notifySyncNotice,
    retry,
    retryLineState,
    reload,
    toggleFavorite,
    progress,
    flushPeerSnapshot: pushPeerSnapshotNow,
    clearHistory,
  }), [
    refreshSourceState,
    setStrictSecurity,
    clearIncomingHandoff,
    setLanUiActive,
    buildLanSyncSnapshot,
    applyIncomingLanSync,
    notifySyncNotice,
    retry,
    retryLineState,
    reload,
    toggleFavorite,
    progress,
    pushPeerSnapshotNow,
    clearHistory,
  ]);

  return (
    <TvSourceContext.Provider value={sourceValue}>
      <TvActionsContext.Provider value={actionsValue}>
        <TvLibraryContext.Provider value={libraryStore}>
          {children}
        </TvLibraryContext.Provider>
      </TvActionsContext.Provider>
    </TvSourceContext.Provider>
  );
}

export function useTvSource(): TvSourceState {
  const value = useContext(TvSourceContext);
  if (!value) throw new Error("TvProvider missing");
  return value;
}

export function useTvActions(): TvActionsState {
  const value = useContext(TvActionsContext);
  if (!value) throw new Error("TvProvider missing");
  return value;
}

export function useTvLibrary(active = true): TvLibraryEntry[] {
  const store = useContext(TvLibraryContext);
  if (!store) throw new Error("TvProvider missing");
  const frozenRef = useRef<TvLibraryEntry[] | null>(null);
  const subscribe = useCallback((listener: () => void) => {
    if (!active) return () => {};
    return store.subscribe(listener);
  }, [store, active]);
  const getSnapshot = useCallback(() => {
    if (active || frozenRef.current === null) {
      frozenRef.current = store.getSnapshot();
    }
    return frozenRef.current;
  }, [store, active]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useTvFavorite(key: string | null): boolean {
  const store = useContext(TvLibraryContext);
  if (!store) throw new Error("TvProvider missing");
  const getSnapshot = useCallback(() => {
    if (!key) return false;
    return Boolean(store.getSnapshot().find((item) => item.key === key)?.favorite);
  }, [store, key]);
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}

export function useTvLibraryEntry(key: string | null): TvLibraryEntry | undefined {
  const store = useContext(TvLibraryContext);
  if (!store) throw new Error("TvProvider missing");
  const getSnapshot = useCallback(() => {
    if (!key) return undefined;
    return store.getSnapshot().find((item) => item.key === key);
  }, [store, key]);
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}

export function useTv(): TvState {
  const source = useTvSource();
  const actions = useTvActions();
  const library = useTvLibrary(true);
  return useMemo(() => ({ ...source, ...actions, library }), [source, actions, library]);
}
