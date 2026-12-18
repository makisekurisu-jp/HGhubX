import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  api,
  type InstalledSourceSummary,
  type TvBidirectionalSyncResult,
  type TvSyncData,
  type TvSyncEnvelope,
} from "../shared/api/api";
import { formatUserError } from "../shared/api/errorFormat";
import { N_, tr, trDynamic } from "../shared/i18n";
import type {
  LanCatalogItem,
  LanCatalogStatus,
  LanDiscoveredPeer,
} from "../shared/lan/types";
import { useLanInterconnect } from "../shared/lan/useLanInterconnect";
import { isDemoOfflineSource } from "../shared/lib/demoSource";
import { notifySourceChanged } from "../shared/lib/sourceEvents";
import { useContentPreferences } from "../shared/model/contentPreferences";
import { autoLineEnabled } from "../shared/network/autoLine";
import QrCode from "../shared/ui/QrCode";
import { usePlaybackPreferences } from "./preferences";
import { useRemoteScope, type RemoteKey } from "./remote";
import { useTv } from "./TvProvider";
import { applyTvSyncEnvelope } from "./tvSync";
import { TvModal } from "./ui";
import LanSpace, { DeviceGlyph, deviceKindLabel } from "./lan/LanSpace";

type Props = {
  compact?: boolean;
  onImported?: () => void;
  onMessage?: (msg: string) => void;
  onError?: (msg: string) => void;
};

type SessionSubView = "actions" | "more" | "pull";

/** Show the network hint only after discovery stays empty this long. */
const QUIET_HINT_MS = 8000;

const MANUAL_KEYS = [
  "1", "2", "3", ".",
  "4", "5", "6", ":",
  "7", "8", "9", "del",
  "0", ":17656", "clear",
] as const;

const LEGACY_CODE_KEYS = [
  "1", "2", "3",
  "4", "5", "6",
  "7", "8", "9",
  "clear", "0", "del",
] as const;

const NAME_KEYS = [
  "A", "B", "C", "D", "E", "F", "G", "H", "I",
  "J", "K", "L", "M", "N", "O", "P", "Q", "R",
  "S", "T", "U", "V", "W", "X", "Y", "Z", "0",
  "1", "2", "3", "4", "5", "6", "7", "8", "9",
  "-", "_", " ", "del", "clear",
] as const;

const isDigitKey = (key: RemoteKey): key is "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" =>
  key.length === 1 && key >= "0" && key <= "9";

function catalogStatusLabel(status: LanCatalogStatus): string {
  switch (status) {
    case "new": return tr("lan.statusNew");
    case "upgrade": return tr("lan.statusUpgrade");
    case "same": return tr("lan.statusSame");
    case "older": return tr("lan.statusOlder");
    case "conflict": return tr("lan.statusConflict");
  }
}

function formatSyncTime(ts?: number | null): string {
  if (!ts) return "";
  const secs = ts > 1_000_000_000_000 ? Math.floor(ts / 1000) : ts;
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - secs));
  if (diff < 60) return tr("tv.justNow");
  if (diff < 3600) return tr("tv.syncedMAgo", Math.floor(diff / 60));
  if (diff < 86400) return tr("tv.syncedHAgo", Math.floor(diff / 3600));
  return tr("tv.syncedDAgo", Math.floor(diff / 86400));
}

function formatLanError(err: unknown): string {
  return formatUserError(err, N_("common.failed"));
}

function subnetPrefixOf(ip?: string | null): string {
  if (!ip) return "";
  const parts = ip.trim().split(".");
  if (parts.length === 4 && parts.every((p) => /^\d+$/.test(p))) {
    return `${parts[0]}.${parts[1]}.${parts[2]}.`;
  }
  return "";
}

function formatCodeDigits(code: string): string {
  return code.trim().split("").join(" ");
}

export default function TvLanInterconnect({
  compact = false,
  onImported,
  onMessage,
  onError,
}: Props) {
  const tv = useTv();
  const prefs = useContentPreferences();
  const playback = usePlaybackPreferences();

  const [refreshing, setRefreshing] = useState(false);
  const [bgBusy, setBgBusy] = useState(false);
  const [rememberIncoming, setRememberIncoming] = useState(true);
  const [sessionModalOpen, setSessionModalOpen] = useState(false);
  const [sessionSubView, setSessionSubView] = useState<SessionSubView>("actions");
  const [sessionStatus, setSessionStatus] = useState("");
  const [sessionError, setSessionError] = useState("");
  const [overwriteConflicts, setOverwriteConflicts] = useState(false);
  const [includeCookies, setIncludeCookies] = useState(false);
  const [offlinePeer, setOfflinePeer] = useState<LanDiscoveredPeer | null>(null);
  const [pendingUnpair, setPendingUnpair] = useState<{ pairId: string; name: string } | null>(null);
  const [unpairBusy, setUnpairBusy] = useState(false);
  const [legacyPinPeer, setLegacyPinPeer] = useState<LanDiscoveredPeer | null>(null);
  const [legacyPinDigits, setLegacyPinDigits] = useState("");
  const [legacyPinError, setLegacyPinError] = useState("");
  const [manualOpen, setManualOpen] = useState(false);
  const [manualField, setManualField] = useState<"addr" | "code">("addr");
  const [manualAddr, setManualAddr] = useState("");
  const [manualCode, setManualCode] = useState("");
  const [manualError, setManualError] = useState("");
  const [editNameOpen, setEditNameOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [nameBusy, setNameBusy] = useState(false);
  const [nameError, setNameError] = useState("");
  const [legacyNotice, setLegacyNotice] = useState("");
  const [quiet, setQuiet] = useState(false);

  const onImportedRef = useRef(onImported);
  const onMessageRef = useRef(onMessage);
  const onErrorRef = useRef(onError);
  onImportedRef.current = onImported;
  onMessageRef.current = onMessage;
  onErrorRef.current = onError;

  const tvRef = useRef(tv);
  tvRef.current = tv;
  const prefsRef = useRef(prefs.preferences);
  prefsRef.current = prefs.preferences;
  const playbackRef = useRef(playback);
  playbackRef.current = playback;
  const lastOpenedSessionIdRef = useRef("");
  const lastLegacyPushKeyRef = useRef("");

  useEffect(() => {
    tv.setLanUiActive(true);
    return () => {
      tv.setLanUiActive(false);
    };
  }, [tv.setLanUiActive]);

  const buildLegacySyncData = useCallback((): TvSyncData => {
    const favs: number[] = [];
    const postFavs: number[] = [];
    const history: { id: number; ep: number; t: number; dur: number; at: number }[] = [];
    for (const item of tvRef.current.library) {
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
    return {
      favs,
      postFavs,
      history,
      contentPreferences: {
        blockedTags: prefsRef.current.blockedTags,
        pinnedTags: prefsRef.current.pinnedTags.map(tag => tag.name),
        paused: prefsRef.current.paused,
        hideUntagged: prefsRef.current.hideUntagged,
      },
      preferHevc: playbackRef.current.quality === "hevc",
      autoLine: autoLineEnabled(),
      lineBase: null,
    };
  }, []);

  const applyLegacySyncResult = useCallback(async (res: TvBidirectionalSyncResult): Promise<string> => {
    const summary = await applyTvSyncEnvelope({
      syncId: Date.now(),
      source: res.importedSourceFromTv ?? null,
      sync: res.tvSync,
      peerName: res.tvName,
    });
    await tvRef.current.reload();
    notifySourceChanged();
    const full = res.tvName ? `${trDynamic(res.tvName)} · ${summary}` : summary;
    tvRef.current.notifySyncNotice(full);
    onMessageRef.current?.(full);
    if (res.importedSourceFromTv) onImportedRef.current?.();
    return full;
  }, []);

  const lan = useLanInterconnect({
    enabled: true,
    edition: "tv",
    deviceKind: "tv",
    defaultDeviceName: "HGhubX TV",
    getLocalSnapshot: tv.buildLanSyncSnapshot,
    applyIncomingSync: async (payload, meta) => {
      const summary = await tvRef.current.applyIncomingLanSync(payload, meta);
      onMessageRef.current?.(summary);
      return summary;
    },
    onSourcesChanged: ({ importedCount, fromName } = { importedCount: 0 }) => {
      notifySourceChanged();
      onImportedRef.current?.();
      if (importedCount > 0) {
        const summary = tr("lan.sourcesImported", importedCount);
        const full = fromName ? `${trDynamic(fromName)} · ${summary}` : summary;
        tvRef.current.notifySyncNotice(full);
        onMessageRef.current?.(full);
      }
    },
    onCookiesReceived: (ev) => {
      const label = ev.sourceName?.trim() || ev.sourceId?.trim() || "";
      if (label && ev.cookieCount > 0) {
        const msg = tr("lan.cookiesReceivedToast", label, ev.cookieCount);
        setSessionStatus(msg);
        onMessageRef.current?.(msg);
      }
    },
    legacy: {
      buildLegacySyncData,
      applyLegacySyncResult,
      hasActiveSource: () => Boolean(tvRef.current.activeSource && !isDemoOfflineSource(tvRef.current.activeSource)),
    },
  });

  // Preserve compatibility with legacy browser HTML push (POST /push) and legacy v1 phone sync while this panel is open.
  useEffect(() => {
    let alive = true;
    let unlistenPush: UnlistenFn | null = null;

    const onLegacySyncApplied = (ev: Event) => {
      if (!alive) return;
      const detail = (ev as CustomEvent<{ env: TvSyncEnvelope; summary: string }>).detail;
      if (!detail) return;
      if (detail.env.source) {
        lastLegacyPushKeyRef.current = `${detail.env.source.id}@${detail.env.source.version}:${detail.env.source.installedAt}`;
      }
      const msg = detail.env.peerName ? `${trDynamic(detail.env.peerName)} · ${detail.summary}` : detail.summary;
      setLegacyNotice(msg);
      onMessageRef.current?.(msg);
      onImportedRef.current?.();
    };
    window.addEventListener("hg:tv-sync-applied", onLegacySyncApplied);

    void listen<InstalledSourceSummary>("hg:source-pushed", (e) => {
      if (!alive || !e.payload) return;
      const s = e.payload;
      const key = `${s.id}@${s.version}:${s.installedAt}`;
      if (lastLegacyPushKeyRef.current === key) return;
      lastLegacyPushKeyRef.current = key;
      notifySourceChanged();
      const msg = tr("common.importedV", s.name, s.version);
      setLegacyNotice(msg);
      tvRef.current.notifySyncNotice(msg);
      onMessageRef.current?.(msg);
      onImportedRef.current?.();
    })
      .then((fn) => {
        if (alive) unlistenPush = fn;
        else fn();
      })
      .catch(() => {});

    return () => {
      alive = false;
      window.removeEventListener("hg:tv-sync-applied", onLegacySyncApplied);
      unlistenPush?.();
    };
  }, []);

  // Sync background setting changes back into TvProvider so background snapshot updates stay aligned.
  useEffect(() => {
    if (lan.config) {
      tv.setLanBackgroundEnabled(lan.config.allowBackground);
    }
  }, [lan.config?.allowBackground, tv.setLanBackgroundEnabled]);

  // Surface the network hint only when discovery stays empty for a while.
  const peerCount = lan.peers.length;
  useEffect(() => {
    if (peerCount > 0) {
      setQuiet(false);
      return;
    }
    const timer = window.setTimeout(() => setQuiet(true), QUIET_HINT_MS);
    return () => window.clearTimeout(timer);
  }, [peerCount]);

  // Reset remember checkbox whenever a fresh incoming request arrives.
  useEffect(() => {
    if (lan.incomingRequest) {
      setRememberIncoming(lan.incomingRequest.wantRemember !== false);
    }
  }, [lan.incomingRequest?.reqId]);

  // Auto-open the Connected Peer Action Modal whenever a new session establishes.
  useEffect(() => {
    const sid = lan.activeSession?.sessionId ?? "";
    if (!sid) {
      lastOpenedSessionIdRef.current = "";
      setSessionModalOpen(false);
      setSessionSubView("actions");
      setSessionStatus("");
      setSessionError("");
      return;
    }
    if (lastOpenedSessionIdRef.current !== sid) {
      lastOpenedSessionIdRef.current = sid;
      setSessionModalOpen(true);
      setSessionSubView("actions");
      setSessionStatus("");
      setSessionError("");
      setOverwriteConflicts(false);
      setIncludeCookies(false);
    }
  }, [lan.activeSession?.sessionId]);

  // Remote digit entry for Manual Connect modal.
  useRemoteScope({
    id: "tv-lan-manual",
    priority: 120,
    onKey: (key) => {
      if (!manualOpen) return false;
      if (isDigitKey(key)) {
        setManualError("");
        if (manualField === "addr") {
          setManualAddr((prev) => (prev.length < 32 ? prev + key : prev));
        } else {
          setManualCode((prev) => (prev.length < 4 ? prev + key : prev));
        }
        return true;
      }
      return false;
    },
  });

  // Remote digit entry for Legacy v1 PIN modal.
  useRemoteScope({
    id: "tv-lan-legacy-code",
    priority: 120,
    onKey: (key) => {
      if (!legacyPinPeer) return false;
      if (isDigitKey(key)) {
        setLegacyPinError("");
        setLegacyPinDigits((prev) => (prev.length < 4 ? prev + key : prev));
        return true;
      }
      return false;
    },
  });

  // Remote digit entry for Edit Device Name modal.
  useRemoteScope({
    id: "tv-lan-edit-name",
    priority: 120,
    onKey: (key) => {
      if (!editNameOpen) return false;
      if (isDigitKey(key)) {
        setNameError("");
        setNameDraft((prev) => (prev.length < 32 ? prev + key : prev));
        return true;
      }
      return false;
    },
  });

  const deviceName = lan.sessionInfo?.deviceName || lan.config?.deviceName || "HGhubX TV";
  const allowBackground = lan.config?.allowBackground ?? tv.lanBackgroundEnabled;
  const qrUrl = lan.sessionInfo?.qrUrl || "";
  const pairCode = lan.sessionInfo?.pairCode || "";
  const localAddress = lan.sessionInfo?.ip
    ? `${lan.sessionInfo.ip}${lan.sessionInfo.port ? `:${lan.sessionInfo.port}` : ""}`
    : "";

  const { pairedOnline, nearbyOnline, pairedOffline } = useMemo(() => {
    const po: LanDiscoveredPeer[] = [];
    const no: LanDiscoveredPeer[] = [];
    const pf: LanDiscoveredPeer[] = [];
    for (const peer of lan.peers) {
      if (peer.paired && peer.online) po.push(peer);
      else if (!peer.paired && peer.online) no.push(peer);
      else if (peer.paired && !peer.online) pf.push(peer);
    }
    return { pairedOnline: po, nearbyOnline: no, pairedOffline: pf };
  }, [lan.peers]);

  const installedNonDemoSources = useMemo(() => {
    if (!tv.sourceState || tv.sourceState === "unsupported") return [];
    return tv.sourceState.sources.filter((s) => !isDemoOfflineSource(s));
  }, [tv.sourceState]);

  const localSendableIds = useMemo(() => {
    if (lan.catalog?.localSources?.length) {
      return lan.catalog.localSources.filter((s) => !s.isDemo).map((s) => s.id);
    }
    return installedNonDemoSources.map((s) => s.id);
  }, [lan.catalog?.localSources, installedNonDemoSources]);

  const activeSendableSourceId = useMemo(() => {
    if (tv.activeSource && !isDemoOfflineSource(tv.activeSource)) return tv.activeSource.id;
    const catActive = lan.catalog?.localSources?.find((s) => s.active && !s.isDemo);
    return catActive?.id ?? null;
  }, [tv.activeSource, lan.catalog?.localSources]);

  // Sources the peer lacks or holds an older version of; null until the catalog arrives.
  const recommendedPushIds = useMemo(() => {
    const local = lan.catalog?.localSources;
    if (!local) return null;
    return local
      .filter((s) => !s.isDemo && (s.statusWithPeer === "new" || s.statusWithPeer === "upgrade"))
      .map((s) => s.id);
  }, [lan.catalog?.localSources]);

  const peerSources: LanCatalogItem[] = useMemo(
    () => (lan.catalog?.peerSources ?? []).filter((s) => !s.isDemo),
    [lan.catalog?.peerSources],
  );

  const recommendedPullIds = useMemo(
    () =>
      peerSources
        .filter((s) =>
          s.statusWithPeer === "new" ||
          s.statusWithPeer === "upgrade" ||
          (overwriteConflicts && s.statusWithPeer === "conflict"),
        )
        .map((s) => s.id),
    [peerSources, overwriteConflicts],
  );

  const hasConflictPeerSource = useMemo(
    () => peerSources.some((s) => s.statusWithPeer === "conflict"),
    [peerSources],
  );

  const isPeerConnected = (peer: LanDiscoveredPeer): boolean => {
    const active = lan.activeSession?.peer;
    if (!active) return false;
    if (active.deviceId && peer.deviceId && active.deviceId === peer.deviceId) return true;
    return active.ip === peer.ip && active.port === peer.port;
  };

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    lan.clearError();
    try {
      await lan.refresh();
    } finally {
      setRefreshing(false);
    }
  };

  const handleToggleBackground = async () => {
    if (bgBusy) return;
    setBgBusy(true);
    try {
      const next = await lan.updateConfig({ allowBackground: !allowBackground });
      tv.setLanBackgroundEnabled(next.allowBackground);
    } catch (e) {
      onErrorRef.current?.(formatLanError(e));
    } finally {
      setBgBusy(false);
    }
  };

  const handleConnectPeer = async (peer: LanDiscoveredPeer) => {
    if (lan.busy) return;
    if (isPeerConnected(peer)) {
      setSessionModalOpen(true);
      setSessionSubView("actions");
      void lan.loadCatalog().catch(() => {});
      return;
    }
    if (peer.paired && !peer.online) {
      setOfflinePeer(peer);
      return;
    }
    if (peer.protocolVersion === 1 && !peer.paired) {
      setLegacyPinPeer(peer);
      setLegacyPinDigits("");
      setLegacyPinError("");
      return;
    }
    try {
      const res = await lan.connectPeer(peer, { wantRemember: true });
      if (res.status === "rejected") {
        const msg = tr("lan.connectRejected");
        onErrorRef.current?.(msg);
        setLegacyNotice(msg);
      } else if (res.status === "timeout") {
        const msg = tr("lan.connectTimeout");
        onErrorRef.current?.(msg);
        setLegacyNotice(msg);
      } else if (res.status === "connected" && res.sessionId) {
        setSessionModalOpen(true);
        setSessionSubView("actions");
      }
    } catch (e) {
      onErrorRef.current?.(formatLanError(e));
    }
  };

  const handleLegacyCodeSubmit = async () => {
    if (!legacyPinPeer || legacyPinDigits.length !== 4 || lan.busy) return;
    const target = legacyPinPeer;
    const code = legacyPinDigits;
    setLegacyPinError("");
    try {
      await lan.connectPeer(target, { code, wantRemember: true });
      setLegacyPinPeer(null);
      setLegacyPinDigits("");
    } catch (e) {
      setLegacyPinError(formatLanError(e));
    }
  };

  const openManualModal = () => {
    setManualAddr((prev) => prev || subnetPrefixOf(lan.sessionInfo?.ip));
    setManualCode("");
    setManualField("addr");
    setManualError("");
    setManualOpen(true);
  };

  const handleManualKey = (token: (typeof MANUAL_KEYS)[number]) => {
    setManualError("");
    if (token === "clear") {
      if (manualField === "addr") setManualAddr("");
      else setManualCode("");
      return;
    }
    if (token === "del") {
      if (manualField === "addr") setManualAddr((p) => p.slice(0, -1));
      else setManualCode((p) => p.slice(0, -1));
      return;
    }
    if (manualField === "addr") {
      if (token === ":17656") {
        setManualAddr((prev) => {
          const hostOnly = prev.replace(/:\d*$/, "");
          return `${hostOnly}:17656`;
        });
      } else {
        setManualAddr((prev) => (prev.length < 32 ? prev + token : prev));
      }
      return;
    }
    if (/^\d$/.test(token)) {
      setManualCode((prev) => (prev.length < 4 ? prev + token : prev));
    }
  };

  const handleManualConnect = async () => {
    const raw = manualAddr.trim();
    if (!raw || lan.busy) return;
    setManualError("");
    try {
      const res = await lan.connectManualOrQr(raw, {
        code: manualCode.trim() || undefined,
        wantRemember: true,
      });
      if (res.status === "rejected") {
        setManualError(tr("lan.connectRejected"));
        return;
      }
      if (res.status === "timeout") {
        setManualError(tr("lan.connectTimeout"));
        return;
      }
      if (res.status === "connected") {
        setManualOpen(false);
        if (res.sessionId) {
          setSessionModalOpen(true);
          setSessionSubView("actions");
        }
      }
    } catch (e) {
      setManualError(formatLanError(e));
    }
  };

  const handleSendSources = async (ids: string[]) => {
    if (!ids.length || lan.busy) return;
    setSessionError("");
    setSessionStatus("");
    try {
      const report = await lan.pushSources(ids, { activateFirstIfNone: true, includeCookies });
      const sentCount = report.imported.length;
      if (report.failed.length > 0 && sentCount === 0) {
        setSessionError(formatLanError(report.failed[0].error));
        return;
      }
      const msg = tr("lan.sourcesSent", sentCount > 0 ? sentCount : ids.length);
      setSessionStatus(msg);
      onMessageRef.current?.(msg);
    } catch (e) {
      setSessionError(formatLanError(e));
    }
  };

  const handlePushActiveCookies = async () => {
    if (!activeSendableSourceId || lan.busy) return;
    setSessionError("");
    setSessionStatus("");
    try {
      const report = await lan.pushSourceCookies(activeSendableSourceId);
      const peerName = lan.activeSession?.peer.name ? trDynamic(lan.activeSession.peer.name) : "";
      const msg = tr("lan.cookiesPushed", peerName, report.cookieCount);
      setSessionStatus(msg);
      onMessageRef.current?.(msg);
    } catch (e) {
      setSessionError(formatLanError(e));
    }
  };

  const handlePullSources = async (ids: string[], allowOverwrite = overwriteConflicts) => {
    if (!ids.length || lan.busy) return;
    setSessionError("");
    setSessionStatus("");
    try {
      const report = await lan.pullSources(ids, { overwriteConflicts: allowOverwrite });
      if (report.failed.length > 0 && report.imported.length === 0) {
        setSessionError(formatLanError(report.failed[0].error));
        return;
      }
      const msg = tr("lan.sourcesImported", report.imported.length);
      setSessionStatus(msg);
      onMessageRef.current?.(msg);
    } catch (e) {
      setSessionError(formatLanError(e));
    }
  };

  const handleSyncData = async () => {
    if (lan.busy) return;
    setSessionError("");
    setSessionStatus("");
    try {
      await lan.syncSelected({
        libraries: true,
        contentPrefs: true,
        sourceOrg: true,
        playbackPrefs: true,
      });
      const msg = tr("lan.syncComplete");
      setSessionStatus(msg);
      onMessageRef.current?.(msg);
    } catch (e) {
      setSessionError(formatLanError(e));
    }
  };

  const handleConfirmUnpair = async () => {
    if (!pendingUnpair || unpairBusy) return;
    setUnpairBusy(true);
    try {
      await lan.unpairPeer(pendingUnpair.pairId);
      setPendingUnpair(null);
      setOfflinePeer(null);
      const msg = tr("tv.unpaired");
      setSessionStatus(msg);
      onMessageRef.current?.(msg);
    } catch (e) {
      const err = formatLanError(e);
      setSessionError(err);
      onErrorRef.current?.(err);
      setPendingUnpair(null);
    } finally {
      setUnpairBusy(false);
    }
  };

  const openEditNameModal = () => {
    setNameDraft(deviceName);
    setNameError("");
    setEditNameOpen(true);
  };

  const handleNameKey = (token: (typeof NAME_KEYS)[number]) => {
    setNameError("");
    if (token === "clear") {
      setNameDraft("");
      return;
    }
    if (token === "del") {
      setNameDraft((p) => p.slice(0, -1));
      return;
    }
    setNameDraft((p) => (p.length < 32 ? p + token : p));
  };

  const handleSaveName = async () => {
    const trimmed = nameDraft.trim();
    if (!trimmed || nameBusy) return;
    setNameBusy(true);
    setNameError("");
    try {
      await lan.updateConfig({ deviceName: trimmed });
      setEditNameOpen(false);
      onMessageRef.current?.(tr("common.saved"));
    } catch (e) {
      setNameError(formatLanError(e));
    } finally {
      setNameBusy(false);
    }
  };

  const activePairId = lan.activeSession?.pairId ?? lan.activeSession?.peer.pairId ?? null;
  const statusBanner = lan.notice || legacyNotice;
  // Sync becomes the lead action once there is nothing worth sending.
  const syncLeads = recommendedPushIds ? recommendedPushIds.length === 0 : !activeSendableSourceId;
  const onlinePeers = useMemo(() => [...pairedOnline, ...nearbyOnline], [pairedOnline, nearbyOnline]);

  return (
    <div className={`tv-lan-root${compact ? " is-compact" : ""}`}>
      {(lan.sessionInfo?.localNetworkError || lan.error || statusBanner) && (
        <div className="tv-lan-banners">
          {lan.sessionInfo?.localNetworkError && (
            <p role="alert" className="tv-lan-alert">{tr("lan.localNetworkRestricted")}</p>
          )}
          {lan.error && (
            <div role="alert" className="tv-lan-alert">
              <p>{formatLanError(lan.error)}</p>
              <small>{tr("lan.apIsolationHint")}</small>
            </div>
          )}
          {statusBanner && <p role="status" className="tv-lan-status-banner">{statusBanner}</p>}
        </div>
      )}

      <div className="tv-lan-grid">
        <div className="tv-lan-left">
          <LanSpace
            peers={onlinePeers}
            offline={pairedOffline}
            selfName={deviceName}
            selfIp={lan.sessionInfo?.ip || ""}
            isConnected={isPeerConnected}
            onPeer={(peer) => void handleConnectPeer(peer)}
            onSelf={openEditNameModal}
            busy={lan.busy}
          />
          {quiet && !lan.error && lan.peers.length === 0 && (
            <div className="tv-lan-quiet" data-tv-region="lan-quiet">
              <p>{tr("lan.apIsolationHint")}</p>
              <button
                type="button"
                data-tv-focus="lan-refresh"
                disabled={refreshing}
                onClick={() => void handleRefresh()}
              >
                {tr("lan.refresh")}
              </button>
            </div>
          )}
        </div>

        <div className="tv-lan-connect" data-tv-region="lan-qr" data-tv-columns="1">
          <span className="tv-lan-connect-label">{tr("lan.pairCode")}</span>
          <strong className="tv-lan-code" aria-live="polite">
            {pairCode ? formatCodeDigits(pairCode) : "– – – –"}
          </strong>
          {localAddress ? (
            <span className="tv-lan-addr">{localAddress}</span>
          ) : lan.sessionInfo?.port ? (
            <span className="tv-lan-addr">{tr("lan.portOnlyLabel", lan.sessionInfo.port)}</span>
          ) : null}
          {qrUrl ? (
            <>
              <span className="tv-lan-qr">
                <QrCode value={qrUrl} size={160} quietZone={2} ariaLabel={tr("lan.myQrCode")} />
              </span>
              <p className="tv-lan-browser-hint">{tr("lan.browserPushHint")}</p>
            </>
          ) : !lan.sessionInfo ? (
            <>
              <span className="tv-lan-qr is-pending" role="status">{tr("common.loadingPending")}</span>
              <p className="tv-lan-browser-hint">{tr("lan.browserPushHint")}</p>
            </>
          ) : (
            <>
              <p className="tv-lan-browser-hint is-missing-ip" role="status">{tr("lan.noLanIpHint")}</p>
              <button
                type="button"
                className="tv-lan-retry-btn"
                data-tv-focus="lan-qr-refresh"
                disabled={refreshing || lan.busy}
                onClick={() => void handleRefresh()}
              >
                {tr("lan.refresh")}
              </button>
            </>
          )}
          <button
            type="button"
            className="tv-lan-manual-btn"
            data-tv-focus="lan-manual-connect"
            disabled={lan.busy}
            onClick={openManualModal}
          >
            {tr("lan.manualConnect")}
          </button>
        </div>
      </div>

      {!compact && (
        <div className="tv-pref-card tv-pref-toggle-row tv-lan-bg-row" data-tv-region="lan-bg-toggle">
          <div className="tv-pref-toggle-copy">
            <h3 id="tv-lan-bg-label">{tr("lan.backgroundSyncTitle")}</h3>
            <p className="tv-pref-effect">{tr("lan.backgroundSyncHint")}</p>
          </div>
          <button
            type="button"
            role="switch"
            aria-labelledby="tv-lan-bg-label"
            aria-checked={allowBackground}
            data-tv-focus="lan-bg-sync"
            disabled={bgBusy}
            onClick={() => void handleToggleBackground()}
          >
            {allowBackground ? tr("common.enabled") : tr("common.disabled")}
          </button>
        </div>
      )}

      {/* Zero-typing Incoming SAS Confirmation Modal */}
      {lan.incomingRequest && (
        <TvModal
          id="tv-lan-incoming"
          title={tr("lan.incomingRequestTitle", trDynamic(lan.incomingRequest.fromName))}
          hideClose
          compact
          onClose={() => void lan.respondIncoming(false, false)}
        >
          <div className="tv-lan-sas-meta">
            <span className="tv-lan-kind-chip">
              <DeviceGlyph kind={lan.incomingRequest.fromKind} />
              {deviceKindLabel(lan.incomingRequest.fromKind)}
            </span>
            <span>{lan.incomingRequest.ip}</span>
          </div>
          <div className="tv-lan-sas-box">
            <span className="tv-lan-sas-label">{tr("lan.verifyCode")}</span>
            <strong className="tv-lan-sas-digits">{formatCodeDigits(lan.incomingRequest.sas)}</strong>
            <p className="tv-lan-sas-hint">{tr("lan.verifyCodeHint")}</p>
          </div>
          <div className="tv-lan-modal-stack" data-tv-region="lan-incoming-remember" data-tv-columns="1">
            <button
              type="button"
              role="checkbox"
              aria-checked={rememberIncoming}
              data-tv-focus="lan-inc-remember"
              onClick={() => setRememberIncoming((v) => !v)}
            >
              {tr("lan.rememberDevice")}
            </button>
          </div>
          <div className="tv-options tv-lan-modal-actions" data-tv-region="lan-incoming-actions">
            <button
              type="button"
              className="tv-primary"
              data-tv-initial=""
              data-tv-focus="lan-inc-allow"
              onClick={() => void lan.respondIncoming(true, rememberIncoming)}
            >
              {tr("lan.allow")}
            </button>
            <button
              type="button"
              data-tv-focus="lan-inc-reject"
              onClick={() => void lan.respondIncoming(false, false)}
            >
              {tr("lan.reject")}
            </button>
          </div>
        </TvModal>
      )}

      {/* Outgoing SAS Waiting Modal */}
      {lan.outgoingSas && (
        <TvModal
          id="tv-lan-outgoing"
          title={tr("lan.waitingConfirmation")}
          hideClose
          compact
          onClose={() => void lan.cancelConnect()}
        >
          <p className="tv-lan-muted">{trDynamic(lan.outgoingSas.peerName)}</p>
          <div className="tv-lan-sas-box">
            <span className="tv-lan-sas-label">{tr("lan.verifyCode")}</span>
            <strong className="tv-lan-sas-digits">{formatCodeDigits(lan.outgoingSas.sas)}</strong>
            <p className="tv-lan-sas-hint">{tr("lan.verifyCodeHint")}</p>
          </div>
          <div className="tv-options tv-lan-modal-actions" data-tv-region="lan-outgoing-actions">
            <button
              type="button"
              data-tv-initial=""
              data-tv-focus="lan-out-cancel"
              onClick={() => void lan.cancelConnect()}
            >
              {tr("lan.cancel")}
            </button>
          </div>
        </TvModal>
      )}

      {/* Connected Peer Action Modal (1-press remote actions + Pull Sources subview) */}
      {lan.activeSession && sessionModalOpen && !pendingUnpair && (
        <TvModal
          id="tv-lan-session"
          title={
            sessionSubView === "pull"
              ? tr("lan.pullSources")
              : sessionSubView === "more"
                ? tr("lan.moreActions")
                : tr("lan.connectedTo", trDynamic(lan.activeSession.peer.name))
          }
          compact={sessionSubView !== "pull"}
          onClose={() => {
            if (sessionSubView === "pull") {
              setSessionSubView("more");
              return;
            }
            if (sessionSubView === "more") {
              setSessionSubView("actions");
              return;
            }
            setSessionModalOpen(false);
          }}
        >
          <div className="tv-lan-sas-meta">
            <span className="tv-lan-kind-chip">
              <DeviceGlyph kind={lan.activeSession.peer.kind} />
              {deviceKindLabel(lan.activeSession.peer.kind)}
            </span>
            <span>{lan.activeSession.peer.ip}</span>
          </div>

          {sessionError && <p role="alert" className="tv-lan-alert">{sessionError}</p>}
          {sessionStatus && <p role="status" className="tv-lan-status-banner">{sessionStatus}</p>}

          {sessionSubView === "actions" ? (
            <div className="tv-lan-action-list" data-tv-region="lan-session-actions" data-tv-columns="1">
              {recommendedPushIds === null ? (
                <button
                  type="button"
                  className={activeSendableSourceId ? "tv-primary" : undefined}
                  data-tv-initial={activeSendableSourceId ? "" : undefined}
                  data-tv-focus="lan-act-send-active"
                  disabled={lan.busy || !activeSendableSourceId}
                  onClick={() => activeSendableSourceId && void handleSendSources([activeSendableSourceId])}
                >
                  {tr("lan.sendActiveSource")}
                </button>
              ) : recommendedPushIds.length > 0 ? (
                <button
                  type="button"
                  className="tv-primary"
                  data-tv-initial=""
                  data-tv-focus="lan-act-send-missing"
                  disabled={lan.busy}
                  onClick={() => void handleSendSources(recommendedPushIds)}
                >
                  {tr("lan.sendMissingSources", recommendedPushIds.length)}
                </button>
              ) : (
                <p className="tv-lan-action-note" role="status">{tr("lan.sourcesUpToDate")}</p>
              )}
              <button
                type="button"
                data-tv-focus="lan-act-send-all"
                disabled={lan.busy || localSendableIds.length === 0}
                onClick={() => void handleSendSources(localSendableIds)}
              >
                {tr("lan.sendAllSources", localSendableIds.length)}
              </button>
              {localSendableIds.length > 0 && (
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={includeCookies}
                  data-tv-focus="lan-act-include-cookies"
                  disabled={lan.busy}
                  onClick={() => setIncludeCookies((v) => !v)}
                >
                  {tr("lan.includeSiteCookies")}
                </button>
              )}
              <i className="tv-lan-action-rule" aria-hidden="true" />
              <button
                type="button"
                className={syncLeads ? "tv-primary" : undefined}
                data-tv-initial={syncLeads ? "" : undefined}
                data-tv-focus="lan-act-sync"
                disabled={lan.busy}
                onClick={() => void handleSyncData()}
              >
                {lan.busy ? tr("lan.syncing") : tr("lan.syncData")}
              </button>
              <i className="tv-lan-action-rule" aria-hidden="true" />
              <button
                type="button"
                data-tv-focus="lan-act-more"
                onClick={() => {
                  setSessionError("");
                  setSessionStatus("");
                  setSessionSubView("more");
                }}
              >
                {tr("lan.moreActions")}
              </button>
            </div>
          ) : sessionSubView === "more" ? (
            <div className="tv-lan-action-list" data-tv-region="lan-session-more" data-tv-columns="1">
              <button
                type="button"
                data-tv-initial=""
                data-tv-focus="lan-act-pull"
                disabled={lan.busy}
                onClick={() => {
                  setSessionError("");
                  setSessionStatus("");
                  setSessionSubView("pull");
                  void lan.loadCatalog().catch(() => {});
                }}
              >
                {tr("lan.pullSources")}
              </button>
              {activeSendableSourceId && (
                <button
                  type="button"
                  data-tv-focus="lan-act-push-cookies"
                  disabled={lan.busy}
                  onClick={() => void handlePushActiveCookies()}
                >
                  {tr("lan.pushSiteCookies")}
                </button>
              )}
              <button
                type="button"
                data-tv-focus="lan-act-disconnect"
                disabled={lan.busy}
                onClick={() => {
                  setSessionModalOpen(false);
                  void lan.disconnect();
                }}
              >
                {tr("lan.disconnect")}
              </button>
              {activePairId && (
                <button
                  type="button"
                  className="tv-danger-btn"
                  data-tv-focus="lan-act-unpair"
                  disabled={lan.busy}
                  onClick={() => setPendingUnpair({
                    pairId: activePairId,
                    name: trDynamic(lan.activeSession!.peer.name),
                  })}
                >
                  {tr("lan.unpair")}
                </button>
              )}
              <i className="tv-lan-action-rule" aria-hidden="true" />
              <button
                type="button"
                data-tv-focus="lan-more-return"
                onClick={() => setSessionSubView("actions")}
              >
                {tr("common.back")}
              </button>
            </div>
          ) : (
            <div className="tv-lan-pull-view">
              {peerSources.length === 0 ? (
                <p className="tv-lan-muted">{tr("lan.noSourcesAvailable")}</p>
              ) : (
                <>
                  <div className="tv-options tv-lan-pull-top" data-tv-region="lan-pull-top">
                    {recommendedPullIds.length > 0 && (
                      <button
                        type="button"
                        className="tv-primary"
                        data-tv-initial=""
                        data-tv-focus="lan-pull-recommended"
                        disabled={lan.busy}
                        onClick={() => void handlePullSources(recommendedPullIds, overwriteConflicts)}
                      >
                        {tr("lan.pullSelectedSources", recommendedPullIds.length)}
                      </button>
                    )}
                    {hasConflictPeerSource && (
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={overwriteConflicts}
                        data-tv-focus="lan-pull-overwrite"
                        disabled={lan.busy}
                        onClick={() => setOverwriteConflicts((v) => !v)}
                      >
                        {tr("lan.overwriteConflicts")}
                      </button>
                    )}
                  </div>
                  <div className="tv-lan-peer-list" data-tv-region="lan-pull-list" data-tv-columns="1">
                    {peerSources.map((src, idx) => (
                      <button
                        key={src.id}
                        type="button"
                        className="tv-lan-peer-btn"
                        data-tv-focus={`lan-pull-src-${src.id}`}
                        data-tv-initial={recommendedPullIds.length === 0 && idx === 0 ? "" : undefined}
                        disabled={lan.busy}
                        onClick={() =>
                          void handlePullSources(
                            [src.id],
                            src.statusWithPeer === "conflict" ? true : overwriteConflicts,
                          )
                        }
                      >
                        <span className="tv-lan-peer-copy">
                          <strong>{src.name}</strong>
                          <small>v{src.version}</small>
                        </span>
                        <span className={`tv-lan-pill is-cat-${src.statusWithPeer}`}>
                          {catalogStatusLabel(src.statusWithPeer)}
                        </span>
                      </button>
                    ))}
                  </div>
                </>
              )}
              <div className="tv-options tv-lan-modal-actions" data-tv-region="lan-pull-back">
                <button
                  type="button"
                  data-tv-focus="lan-pull-return"
                  data-tv-initial={peerSources.length === 0 ? "" : undefined}
                  onClick={() => setSessionSubView("more")}
                >
                  {tr("common.back")}
                </button>
              </div>
            </div>
          )}
        </TvModal>
      )}

      {/* Offline Paired Peer Modal */}
      {offlinePeer && !pendingUnpair && (
        <TvModal
          id="tv-lan-offline-peer"
          title={trDynamic(offlinePeer.name)}
          compact
          onClose={() => setOfflinePeer(null)}
        >
          <div className="tv-lan-sas-meta">
            <span className="tv-lan-kind-chip">
              <DeviceGlyph kind={offlinePeer.kind} />
              {deviceKindLabel(offlinePeer.kind)}
            </span>
            <span>{[offlinePeer.ip, formatSyncTime(offlinePeer.lastSyncedAt)].filter(Boolean).join(" · ")}</span>
          </div>
          <div className="tv-lan-action-list" data-tv-region="lan-offline-actions" data-tv-columns="1">
            {offlinePeer.ip && (
              <button
                type="button"
                className="tv-primary"
                data-tv-initial=""
                data-tv-focus="lan-offline-connect"
                disabled={lan.busy}
                onClick={() => {
                  const target = offlinePeer;
                  setOfflinePeer(null);
                  void lan.connectPeer({ ...target, online: true }, { wantRemember: true }).then((res) => {
                    if (res.status === "connected" && res.sessionId) {
                      setSessionModalOpen(true);
                      setSessionSubView("actions");
                    }
                  }).catch((e) => onErrorRef.current?.(formatLanError(e)));
                }}
              >
                {tr("lan.connect")}
              </button>
            )}
            {offlinePeer.pairId && (
              <button
                type="button"
                className="tv-danger-btn"
                data-tv-initial={!offlinePeer.ip ? "" : undefined}
                data-tv-focus="lan-offline-unpair"
                onClick={() => setPendingUnpair({
                  pairId: offlinePeer.pairId!,
                  name: offlinePeer.name,
                })}
              >
                {tr("lan.unpair")}
              </button>
            )}
            <button
              type="button"
              data-tv-focus="lan-offline-cancel"
              onClick={() => setOfflinePeer(null)}
            >
              {tr("lan.cancel")}
            </button>
          </div>
        </TvModal>
      )}

      {/* Confirm Unpair Modal */}
      {pendingUnpair && (
        <TvModal
          id="tv-lan-unpair-confirm"
          title={tr("lan.unpair")}
          hideClose
          compact
          onClose={() => { if (!unpairBusy) setPendingUnpair(null); }}
        >
          <p>{tr("lan.unpairConfirm", trDynamic(pendingUnpair.name))}</p>
          <div className="tv-options tv-lan-modal-actions" data-tv-region="lan-unpair-confirm">
            <button
              type="button"
              data-tv-initial=""
              data-tv-focus="lan-unpair-cancel"
              disabled={unpairBusy}
              onClick={() => setPendingUnpair(null)}
            >
              {tr("lan.cancel")}
            </button>
            <button
              type="button"
              className="tv-danger-btn"
              data-tv-focus="lan-unpair-ok"
              disabled={unpairBusy}
              onClick={() => void handleConfirmUnpair()}
            >
              {tr("lan.unpair")}
            </button>
          </div>
        </TvModal>
      )}

      {/* Legacy v1 TV 4-Digit Code Modal */}
      {legacyPinPeer && (
        <TvModal
          id="tv-lan-legacy-code"
          title={trDynamic(legacyPinPeer.name)}
          compact
          onClose={() => { if (!lan.busy) setLegacyPinPeer(null); }}
        >
          <p className="tv-lan-muted">{tr("lan.legacyCodePrompt")}</p>
          <div className="tv-pin-dots" role="status" aria-live="polite">
            {[0, 1, 2, 3].map((idx) => (
              <span
                key={idx}
                className={`tv-pin-dot${idx < legacyPinDigits.length ? " is-filled" : ""}${idx === legacyPinDigits.length ? " is-current" : ""}`}
              >
                {legacyPinDigits[idx] ?? ""}
              </span>
            ))}
          </div>
          {legacyPinError && <p role="alert" className="tv-lan-alert">{legacyPinError}</p>}
          <div className="tv-pin-keypad tv-lan-keypad-center" data-tv-region="lan-legacy-keypad" data-tv-columns="3">
            {LEGACY_CODE_KEYS.map((item) => (
              <button
                key={item}
                type="button"
                data-tv-focus={`lan-legacy-key-${item}`}
                data-tv-initial={item === "1" ? "" : undefined}
                disabled={lan.busy}
                onClick={() => {
                  setLegacyPinError("");
                  if (item === "clear") setLegacyPinDigits("");
                  else if (item === "del") setLegacyPinDigits((p) => p.slice(0, -1));
                  else setLegacyPinDigits((p) => (p.length < 4 ? p + item : p));
                }}
              >
                {item === "clear" ? tr("common.clearShort") : item === "del" ? tr("common.delete") : item}
              </button>
            ))}
          </div>
          <div className="tv-options tv-lan-modal-actions" data-tv-region="lan-legacy-actions">
            <button
              type="button"
              data-tv-focus="lan-legacy-cancel"
              disabled={lan.busy}
              onClick={() => setLegacyPinPeer(null)}
            >
              {tr("lan.cancel")}
            </button>
            <button
              type="button"
              className="tv-primary"
              data-tv-focus="lan-legacy-submit"
              disabled={lan.busy || legacyPinDigits.length !== 4}
              onClick={() => void handleLegacyCodeSubmit()}
            >
              {tr("lan.connect")}
            </button>
          </div>
        </TvModal>
      )}

      {/* Manual Connect Modal (D-pad native IP:Port + 4-digit code keypad) */}
      {manualOpen && (
        <TvModal
          id="tv-lan-manual"
          title={tr("lan.manualConnect")}
          onClose={() => { if (!lan.busy) setManualOpen(false); }}
          footer={
            <div className="tv-options" data-tv-region="lan-manual-footer">
              <button
                type="button"
                data-tv-focus="lan-manual-cancel"
                disabled={lan.busy}
                onClick={() => setManualOpen(false)}
              >
                {tr("lan.cancel")}
              </button>
              <button
                type="button"
                className="tv-primary"
                data-tv-focus="lan-manual-submit"
                disabled={lan.busy || !manualAddr.trim()}
                onClick={() => void handleManualConnect()}
              >
                {lan.busy ? tr("common.loadingPending") : tr("lan.connect")}
              </button>
            </div>
          }
        >
          <div className="tv-lan-manual-fields" data-tv-region="lan-manual-fields" data-tv-columns="2">
            <button
              type="button"
              className={`tv-lan-field-btn${manualField === "addr" ? " is-selected" : ""}`}
              data-tv-focus="lan-manual-addr-field"
              aria-pressed={manualField === "addr"}
              onClick={() => setManualField("addr")}
            >
              <small>{tr("lan.addressPlaceholder")}</small>
              <strong>{manualAddr || "—"}</strong>
            </button>
            <button
              type="button"
              className={`tv-lan-field-btn${manualField === "code" ? " is-selected" : ""}`}
              data-tv-focus="lan-manual-code-field"
              aria-pressed={manualField === "code"}
              onClick={() => setManualField("code")}
            >
              <small>{tr("lan.pairCodePlaceholder")}</small>
              <strong>{manualCode ? formatCodeDigits(manualCode) : "—"}</strong>
            </button>
          </div>
          {manualError && <p role="alert" className="tv-lan-alert">{manualError}</p>}
          <div className="tv-lan-manual-keypad" data-tv-region="lan-manual-keypad" data-tv-columns="4">
            {MANUAL_KEYS.map((token) => (
              <button
                key={token}
                type="button"
                data-tv-focus={`lan-manual-key-${token}`}
                data-tv-initial={token === "1" ? "" : undefined}
                disabled={lan.busy || (manualField === "code" && (token === "." || token === ":" || token === ":17656"))}
                onClick={() => handleManualKey(token)}
              >
                {token === "del"
                  ? tr("common.delete")
                  : token === "clear"
                    ? tr("common.clearShort")
                    : token}
              </button>
            ))}
          </div>
        </TvModal>
      )}

      {/* Edit Device Name Modal (D-pad native keypad) */}
      {editNameOpen && (
        <TvModal
          id="tv-lan-edit-name"
          title={tr("lan.deviceName")}
          onClose={() => { if (!nameBusy) setEditNameOpen(false); }}
          footer={
            <div className="tv-options" data-tv-region="lan-name-footer">
              <button
                type="button"
                data-tv-focus="lan-name-cancel"
                disabled={nameBusy}
                onClick={() => setEditNameOpen(false)}
              >
                {tr("lan.cancel")}
              </button>
              <button
                type="button"
                className="tv-primary"
                data-tv-initial={nameDraft.trim() ? "" : undefined}
                data-tv-focus="lan-name-save"
                disabled={nameBusy || !nameDraft.trim()}
                onClick={() => void handleSaveName()}
              >
                {tr("lan.save")}
              </button>
            </div>
          }
        >
          <div className="tv-lan-name-preview" role="status">
            {nameDraft || "—"}
          </div>
          {nameError && <p role="alert" className="tv-lan-alert">{nameError}</p>}
          <div className="tv-lan-name-keypad" data-tv-region="lan-name-keypad" data-tv-columns="9">
            {NAME_KEYS.map((token) => (
              <button
                key={token === " " ? "space" : token}
                type="button"
                data-tv-focus={`lan-name-key-${token === " " ? "space" : token}`}
                disabled={nameBusy}
                onClick={() => handleNameKey(token)}
              >
                {token === "del"
                  ? tr("common.delete")
                  : token === "clear"
                    ? tr("common.clearShort")
                    : token === " "
                      ? "␣"
                      : token}
              </button>
            ))}
          </div>
        </TvModal>
      )}
    </div>
  );
}
