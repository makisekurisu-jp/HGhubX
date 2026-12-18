import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import {
  api,
  isMobile,
  platform,
  type DiscoveredTv,
  type PairedPeerSummary,
  type SubscriptionPreview,
  type TvBidirectionalSyncResult,
  type TvSyncData,
} from "../../shared/api/api";
import { formatSourceImportError } from "../../shared/api/errorFormat";
import { decodeQrFromFile, decodeQrFromVideo, hasNativeBarcodeDetector, parseLanQrTarget, parseTvLanTarget } from "../../shared/lib/qrDecode";
import { registerOverlayBack } from "../../shared/lib/back";
import { notifySourceChanged } from "../../shared/lib/sourceEvents";
import { retainDarkSystemBarSurface } from "../../shared/lib/systemTheme";
import { useContentPreferences, mergeContentPreferences } from "../../shared/model/contentPreferences";
import { useAccount, useHistory, usePreferences, useToast } from "../../shared/model/store";
import { autoLineEnabled } from "../../shared/network/autoLine";
import { tr, trDynamic } from "../../shared/i18n";
import { ICheck, IClose, IRefresh, IScan } from "../../shared/ui/icons";
import { Button, Input, Surface } from "../../shared/ui/ios/controls";
import { useDialogFocusTrap } from "../../shared/ui/ios/dialogFocus";
import { Loader } from "../../shared/ui/ios/effects";
import { Modal, Sheet } from "../../shared/ui/ui";
import { LiveSourceTransferProgress } from "../../shared/ui/SourceTransferProgressCard";
import "./tv-qr-sync.css";

function defaultPhoneName() {
  if (platform === "ios") return "iPhone";
  if (platform === "android") return tr("tvSync.androidPhone");
  if (platform === "harmony") return "HarmonyOS";
  if (platform === "macos") return "Mac";
  if (platform === "windows") return "Windows";
  return "Linux";
}

function formatLastSync(ts?: number | null): string {
  if (!ts) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (diff < 60) return tr("tv.justNow");
  if (diff < 3600) return tr("tvSync.mAgo", Math.floor(diff / 60));
  if (diff < 86400) return tr("tvSync.hAgo", Math.floor(diff / 3600));
  return tr("tvSync.dAgo", Math.floor(diff / 86400));
}

function isAuxRearLensLabel(label: string): boolean {
  return /(?:ultra|wide|0\.[56]|macro|tele|depth|mono|\bir\b|tof|bokeh|广角|微距|长焦|景深)/i.test(label);
}

function isFrontCameraLabel(label: string): boolean {
  return /(?:front|user|selfie|facetime|前置)/i.test(label);
}

function pickPreferredRearCameraId(devices: MediaDeviceInfo[]): { mainId: string | null; rearIds: string[] } {
  const videos = devices.filter((d) => d.kind === "videoinput" && d.deviceId);
  const rears = videos.filter((d) => !isFrontCameraLabel(d.label));
  const rearIds = rears.map((d) => d.deviceId);
  if (!rears.length) return { mainId: null, rearIds: videos.map((d) => d.deviceId) };
  const ranked = [...rears].sort((a, b) => {
    const score = (d: MediaDeviceInfo) => {
      let s = 0;
      if (!isAuxRearLensLabel(d.label)) s += 100;
      if (/(?:back|rear|main|environment|后置|主摄)/i.test(d.label)) s += 20;
      if (/\bcamera\s*0\b|camera2\s*0\b/i.test(d.label)) s += 10;
      return s;
    };
    return score(b) - score(a);
  });
  return { mainId: ranked[0]?.deviceId ?? null, rearIds };
}

async function tuneCameraTrack(track: MediaStreamTrack): Promise<void> {
  try {
    const caps = (track.getCapabilities?.() ?? {}) as Record<string, unknown>;
    const adv: Record<string, unknown> = {};
    if (Array.isArray(caps.focusMode)) {
      if (caps.focusMode.includes("continuous")) adv.focusMode = "continuous";
      else if (caps.focusMode.includes("single-shot")) adv.focusMode = "single-shot";
    }
    if (Array.isArray(caps.exposureMode) && caps.exposureMode.includes("continuous")) {
      adv.exposureMode = "continuous";
    }
    if (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes("continuous")) {
      adv.whiteBalanceMode = "continuous";
    }
    if (Object.keys(adv).length > 0 && typeof track.applyConstraints === "function") {
      await track.applyConstraints({ advanced: [adv as MediaTrackConstraintSet] });
    }
  } catch { /* ignore unsupported advanced constraints */ }
}

function getErrorName(error: unknown): string {
  return error && typeof error === "object" && "name" in error && typeof (error as { name?: unknown }).name === "string"
    ? (error as { name: string }).name
    : "";
}

function isTerminalCameraError(error: unknown): boolean {
  const name = getErrorName(error);
  if (
    name === "NotAllowedError"
    || name === "PermissionDeniedError"
    || name === "SecurityError"
    || name === "NotFoundError"
    || name === "DevicesNotFoundError"
  ) {
    return true;
  }
  const msg = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /permission\s*denied|not\s*allowed/i.test(msg);
}

async function acquireCameraStream(
  preferredDeviceId: string | undefined,
  isAlive: () => boolean,
): Promise<MediaStream | null> {
  const mediaDevices = navigator.mediaDevices;
  const attempts: MediaTrackConstraints[] = preferredDeviceId
    ? [
        { deviceId: { exact: preferredDeviceId }, width: { ideal: 1920, min: 1280 }, height: { ideal: 1080, min: 720 }, frameRate: { ideal: 30 } },
        { deviceId: { exact: preferredDeviceId }, width: { ideal: 1280, min: 640 }, height: { ideal: 720, min: 480 } },
        { deviceId: { exact: preferredDeviceId } },
      ]
    : [
        { facingMode: { ideal: "environment" }, width: { ideal: 1920, min: 1280 }, height: { ideal: 1080, min: 720 }, frameRate: { ideal: 30 } },
        { facingMode: { ideal: "environment" }, width: { ideal: 1280, min: 960 }, height: { ideal: 720, min: 540 }, frameRate: { ideal: 30 } },
        { facingMode: { ideal: "environment" } },
      ];
  let lastError: unknown;
  for (const video of attempts) {
    if (!isAlive()) return null;
    try {
      const stream = await mediaDevices.getUserMedia({ video, audio: false });
      if (!isAlive()) {
        stream.getTracks().forEach((track) => track.stop());
        return null;
      }
      return stream;
    } catch (error) {
      lastError = error;
      if (!isAlive() || isTerminalCameraError(error)) {
        throw error;
      }
    }
  }
  if (!preferredDeviceId) {
    if (!isAlive()) return null;
    const stream = await mediaDevices.getUserMedia({ video: true, audio: false });
    if (!isAlive()) {
      stream.getTracks().forEach((track) => track.stop());
      return null;
    }
    return stream;
  }
  throw lastError;
}

type MergedTvItem = {
  key: string;
  name: string;
  ip: string;
  port: number;
  online: boolean;
  pairing: boolean;
  pairId?: string | null;
  lastSyncedAt?: number | null;
};

type SyncDoneBanner = {
  title: string;
  badges: string[];
};

export default function TvQrSyncModal({
  open,
  onClose,
  onSuccess,
  onSubscription,
  onLanTarget,
  initialView = "scan",
}: {
  open: boolean;
  onClose: () => void;
  onSuccess?: (importedIds?: string[]) => void;
  /** 扫到订阅清单时交给调用方展示订阅选择器；未提供时提示到「视频源」导入。 */
  onSubscription?: (preview: SubscriptionPreview) => void;
  /** 扫到局域网互联目标（v2 或兼容 v1）时转交统一「局域网互联」处理。 */
  onLanTarget?: (raw: string) => void;
  initialView?: "scan" | "hub";
}) {
  const { favs, postFavs, mergePeerLibrary } = useAccount();
  const { preferHevc } = usePreferences();
  const toast = useToast();
  const history = useHistory(open);
  const { preferences } = useContentPreferences();

  const [view, setView] = useState<"scan" | "hub">(initialView);
  const [pairedPeers, setPairedPeers] = useState<PairedPeerSummary[]>([]);
  const [discovered, setDiscovered] = useState<DiscoveredTv[]>([]);
  const [discovering, setDiscovering] = useState(false);

  const [cameraState, setCameraState] = useState<"starting" | "ready" | "error">("starting");
  const [cameraRetrySeq, setCameraRetrySeq] = useState(0);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualText, setManualText] = useState("");
  const [codeTarget, setCodeTarget] = useState<{ name: string; ip: string; port: number } | null>(null);
  const [pinCode, setPinCode] = useState("");
  const [status, setStatus] = useState<"idle" | "syncing" | "done" | "error">("idle");
  const [doneBanner, setDoneBanner] = useState<SyncDoneBanner | null>(null);
  const [error, setError] = useState("");
  const [busyPairId, setBusyPairId] = useState<string | null>(null);
  const [rearCameraIds, setRearCameraIds] = useState<string[]>([]);
  const [selectedCameraId, setSelectedCameraId] = useState<string | undefined>(undefined);
  const [focusPulse, setFocusPulse] = useState<{ x: number; y: number } | null>(null);
  const focusTimerRef = useRef(0);

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const decodingRef = useRef(false);
  const lineBaseRef = useRef("");
  const hasActiveSourceRef = useRef(false);
  const autoCloseRef = useRef(0);
  const busyRef = useRef(false);
  const scanTimerRef = useRef(0);
  const cameraPausedByHiddenRef = useRef(false);
  const cameraInFlightCountRef = useRef(0);
  const cameraDeniedRef = useRef(false);

  const stopCamera = useCallback(() => {
    window.clearTimeout(scanTimerRef.current);
    scanTimerRef.current = 0;
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const refreshDevices = useCallback(async () => {
    setDiscovering(true);
    try {
      const [peers, found] = await Promise.all([
        api.tvPeerList().catch(() => [] as PairedPeerSummary[]),
        api.tvPeerDiscover().catch(() => [] as DiscoveredTv[]),
      ]);
      setPairedPeers(peers);
      setDiscovered(found);
    } finally {
      setDiscovering(false);
    }
  }, []);

  useEffect(() => {
    if (!open) {
      window.clearTimeout(autoCloseRef.current);
      window.clearTimeout(focusTimerRef.current);
      stopCamera();
      setManualOpen(false);
      setManualText("");
      setCodeTarget(null);
      setPinCode("");
      setStatus("idle");
      setDoneBanner(null);
      setError("");
      setBusyPairId(null);
      setRearCameraIds([]);
      setSelectedCameraId(undefined);
      setFocusPulse(null);
      busyRef.current = false;
      cameraPausedByHiddenRef.current = false;
      cameraDeniedRef.current = false;
      return;
    }
    setView(initialView);
    void refreshDevices();
    void api.sourceState().then((s) => {
      hasActiveSourceRef.current = s.sources.some((x) => x.active);
    }).catch(() => {});
    void api.lineState().then((l) => {
      lineBaseRef.current = l.base || "";
    }).catch(() => {
      lineBaseRef.current = "";
    });
  }, [open, initialView, refreshDevices, stopCamera]);

  const scanRootRef = useRef<HTMLDivElement>(null);
  const isBusy = Boolean(busyPairId) || status === "syncing";
  const handleClose = useCallback(() => {
    if (busyRef.current || isBusy) return;
    onClose();
  }, [isBusy, onClose]);

  const scanBackRef = useRef({ manualOpen, codeTarget, onClose, isBusy });
  scanBackRef.current = { manualOpen, codeTarget, onClose, isBusy };
  const handleScanBack = useCallback(() => {
    const cur = scanBackRef.current;
    if (busyRef.current || cur.isBusy) return;
    if (cur.manualOpen) {
      setManualOpen(false);
      setError("");
      return;
    }
    if (cur.codeTarget) {
      setCodeTarget(null);
      setPinCode("");
      setError("");
      return;
    }
    cur.onClose();
  }, []);

  useEffect(() => {
    if (!open || view !== "scan") return undefined;
    return registerOverlayBack(() => {
      handleScanBack();
      return true;
    });
  }, [open, view, handleScanBack]);

  useDialogFocusTrap(open && view === "scan", scanRootRef, handleScanBack);

  const buildSyncPayload = useCallback((): TvSyncData => ({
    favs,
    postFavs,
    history: history.map((h) => ({ id: h.id, ep: h.ep, t: h.t, dur: h.dur, at: h.at })),
    contentPreferences: {
      blockedTags: preferences.blockedTags,
      pinnedTags: preferences.pinnedTags.map(tag => tag.name),
      paused: preferences.paused,
      hideUntagged: preferences.hideUntagged,
    },
    preferHevc,
    autoLine: autoLineEnabled(),
    lineBase: lineBaseRef.current || null,
  }), [favs, postFavs, history, preferences, preferHevc]);

  const finishBidirectionalSync = useCallback((res: TvBidirectionalSyncResult, autoClose: boolean) => {
    const merged = mergePeerLibrary({
      favs: res.tvSync.favs,
      postFavs: res.tvSync.postFavs,
      history: res.tvSync.history,
    });
    if (res.tvSync.contentPreferences) {
      mergeContentPreferences(res.tvSync.contentPreferences);
    }
    if (res.importedSourceFromTv) {
      notifySourceChanged();
    }

    const pushed = res.pushedFavs + res.pushedPostFavs + res.pushedHistory;
    const pulled = merged.addedFavs + merged.addedPostFavs + merged.updatedHistory;
    const badges: string[] = [];
    if (res.importedSourceFromTv) badges.push(res.importedSourceFromTv.name);
    else if (res.sourceName) badges.push(res.sourceName);
    if (pushed > 0) badges.push(tr("tvSync.pushed", pushed));
    if (pulled > 0) badges.push(tr("tvSync.pulled", pulled));

    const title = res.legacySourceOnly
      ? tr("tvSync.sourceConfiguredOlderTvDoesntSupport")
      : tr("tvSync.syncedWith", trDynamic(res.tvName));
    setDoneBanner({ title, badges });
    setStatus("done");
    toast(badges.length ? `${title} · ${badges.join(" · ")}` : title, res.legacySourceOnly ? "info" : "ok");
    onSuccess?.();
    void refreshDevices();

    if (autoClose) {
      window.clearTimeout(autoCloseRef.current);
      autoCloseRef.current = window.setTimeout(() => onClose(), 1050);
    }
  }, [mergePeerLibrary, toast, onSuccess, refreshDevices, onClose]);

  const handleDecodedRaw = useCallback(async (rawText: string) => {
    const raw = rawText.trim();
    if (!raw || busyRef.current) return;
    busyRef.current = true;
    stopCamera();
    setManualOpen(false);
    setCodeTarget(null);
    setError("");
    setStatus("syncing");

    try {
      const lanTarget = parseLanQrTarget(raw);
      if (lanTarget) {
        if (onLanTarget) {
          setStatus("idle");
          onLanTarget(raw);
          onClose();
          return;
        }
        if (lanTarget.protocolVersion === 2) {
          setStatus("idle");
          window.dispatchEvent(new CustomEvent("hg:open-lan-interconnect", { detail: { initialTarget: raw } }));
          onClose();
          return;
        }
      }
      const target = parseTvLanTarget(raw);
      if (target) {
        const res = await api.tvPeerPairQr(
          target.url,
          defaultPhoneName(),
          hasActiveSourceRef.current,
          buildSyncPayload(),
        );
        finishBidirectionalSync(res, true);
      } else {
        const res = await api.sourceResolveImport(raw, true);
        if (res.kind === "subscription") {
          if (!onSubscription) throw new Error(tr("tvSync.thisIsASubscriptionListImport"));
          setStatus("idle");
          onSubscription(res.preview);
          onClose();
          return;
        }
        if (res.kind === "bundleImported") {
          if (!res.imported.length) {
            throw new Error(res.failed[0] ? formatSourceImportError(res.failed[0].error).message : tr("common.failed"));
          }
          const msg = res.failed.length > 0
            ? tr("app.importedVideoSourcesFailed", res.imported.length, res.failed.length)
            : tr("app.importedVideoSources", res.imported.length);
          notifySourceChanged();
          setDoneBanner({ title: msg, badges: [] });
          setStatus("done");
          toast(msg, res.failed.length > 0 ? "info" : "ok");
          onSuccess?.(res.imported.map((s) => s.id));
          window.clearTimeout(autoCloseRef.current);
          autoCloseRef.current = window.setTimeout(() => onClose(), 900);
          return;
        }
        const summary = res.summary;
        notifySourceChanged();
        setDoneBanner({ title: tr("common.importedV", summary.name, summary.version), badges: [] });
        setStatus("done");
        toast(tr("common.importedV", summary.name, summary.version), "ok");
        onSuccess?.([summary.id]);
        window.clearTimeout(autoCloseRef.current);
        autoCloseRef.current = window.setTimeout(() => onClose(), 900);
      }
    } catch (e) {
      setStatus("error");
      setError(formatSourceImportError(e).message);
    } finally {
      busyRef.current = false;
    }
  }, [stopCamera, buildSyncPayload, finishBidirectionalSync, toast, onSuccess, onSubscription, onLanTarget, onClose]);

  const syncWithPairedTv = useCallback(async (tv: MergedTvItem) => {
    if (!tv.pairId || busyRef.current) return;
    busyRef.current = true;
    setBusyPairId(tv.pairId);
    setError("");
    if (view === "scan") {
      stopCamera();
      setStatus("syncing");
    }
    try {
      const res = await api.tvPeerSync(
        tv.pairId,
        tv.online ? tv.ip : null,
        tv.online ? tv.port : null,
        hasActiveSourceRef.current,
        buildSyncPayload(),
      );
      finishBidirectionalSync(res, view === "scan");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e || tr("common.failed"));
      setError(msg);
      if (view === "scan") setStatus("error");
      else toast(msg, "info");
      void refreshDevices();
    } finally {
      setBusyPairId(null);
      busyRef.current = false;
    }
  }, [view, stopCamera, buildSyncPayload, finishBidirectionalSync, toast, refreshDevices]);

  const submitPinPair = useCallback(async () => {
    if (!codeTarget || pinCode.trim().length !== 4 || busyRef.current) return;
    busyRef.current = true;
    setError("");
    if (view === "scan") {
      stopCamera();
      setStatus("syncing");
    }
    try {
      const res = await api.tvPeerPairCode(
        codeTarget.ip,
        codeTarget.port,
        pinCode.trim(),
        defaultPhoneName(),
        hasActiveSourceRef.current,
        buildSyncPayload(),
      );
      setCodeTarget(null);
      setPinCode("");
      finishBidirectionalSync(res, view === "scan");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e || tr("common.failed"));
      setError(msg);
      if (view === "scan") setStatus("idle");
    } finally {
      busyRef.current = false;
    }
  }, [codeTarget, pinCode, view, stopCamera, buildSyncPayload, finishBidirectionalSync]);

  const removePairedTv = async (pairId: string) => {
    if (busyRef.current) return;
    setBusyPairId(pairId);
    try {
      const next = await api.tvPeerRemove(pairId);
      setPairedPeers(next);
      toast(tr("tv.unpaired"), "info");
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "info");
    } finally {
      setBusyPairId(null);
    }
  };

  const scanActive = open && view === "scan" && !manualOpen && !codeTarget && status === "idle";

  // Suspend an already-running camera when backgrounded (or photo picker opens) and resume
  // when returning to foreground. Never abort an in-flight getUserMedia() permission request
  // or auto-retry a denied camera on visibilitychange, because Android's system permission
  // Activity pauses/resumes MainActivity and would otherwise form a tight 12 Hz loop.
  useEffect(() => {
    if (!scanActive || typeof document === "undefined") {
      cameraPausedByHiddenRef.current = false;
      return;
    }
    const syncVisibility = () => {
      if (document.hidden) {
        if (streamRef.current) {
          stopCamera();
          cameraPausedByHiddenRef.current = true;
        }
        return;
      }
      if (cameraPausedByHiddenRef.current && cameraInFlightCountRef.current === 0 && !cameraDeniedRef.current) {
        cameraPausedByHiddenRef.current = false;
        setCameraRetrySeq((seq) => seq + 1);
      }
    };
    document.addEventListener("visibilitychange", syncVisibility);
    return () => document.removeEventListener("visibilitychange", syncVisibility);
  }, [scanActive, stopCamera]);

  // Camera viewfinder loop when in full-screen "scan" mode and idle
  useEffect(() => {
    if (!scanActive) {
      stopCamera();
      return;
    }
    if (cameraDeniedRef.current) {
      stopCamera();
      setCameraState("error");
      return;
    }
    if (typeof document !== "undefined" && document.hidden) {
      stopCamera();
      cameraPausedByHiddenRef.current = true;
      return;
    }
    let alive = true;
    cameraPausedByHiddenRef.current = false;
    setCameraState("starting");

    const start = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        if (alive) setCameraState("error");
        return;
      }
      cameraInFlightCountRef.current += 1;
      let stream: MediaStream | null = null;
      try {
        stream = await acquireCameraStream(selectedCameraId, () => alive);
        if (!stream) return;
        if (!alive || document.hidden) {
          stream.getTracks().forEach((track) => track.stop());
          if (alive && document.hidden) cameraPausedByHiddenRef.current = true;
          return;
        }
        let track = stream.getVideoTracks()[0];
        if (track) await tuneCameraTrack(track);
        if (!alive || document.hidden) {
          stream.getTracks().forEach((t) => t.stop());
          if (alive && document.hidden) cameraPausedByHiddenRef.current = true;
          return;
        }

        if (navigator.mediaDevices.enumerateDevices) {
          try {
            const devices = await navigator.mediaDevices.enumerateDevices();
            if (!alive || document.hidden) {
              stream.getTracks().forEach((t) => t.stop());
              if (alive && document.hidden) cameraPausedByHiddenRef.current = true;
              return;
            }
            const { mainId, rearIds } = pickPreferredRearCameraId(devices);
            setRearCameraIds(rearIds);
            const activeId = track?.getSettings?.().deviceId;
            const activeHeight = track?.getSettings?.().height ?? 0;
            const activeLabel = track?.label ?? "";
            if (!selectedCameraId && mainId && mainId !== activeId && (activeHeight < 720 || isAuxRearLensLabel(activeLabel))) {
              try {
                const better = await acquireCameraStream(mainId, () => alive);
                if (!better) {
                  stream.getTracks().forEach((t) => t.stop());
                  return;
                }
                if (!alive || document.hidden) {
                  better.getTracks().forEach((t) => t.stop());
                  stream.getTracks().forEach((t) => t.stop());
                  if (alive && document.hidden) cameraPausedByHiddenRef.current = true;
                  return;
                }
                stream.getTracks().forEach((t) => t.stop());
                stream = better;
                track = stream.getVideoTracks()[0];
                if (track) await tuneCameraTrack(track);
                if (!alive || document.hidden) {
                  stream.getTracks().forEach((t) => t.stop());
                  if (alive && document.hidden) cameraPausedByHiddenRef.current = true;
                  return;
                }
                setSelectedCameraId(mainId);
              } catch { /* keep initial stream */ }
            }
          } catch { /* ignore device enumeration error */ }
        }

        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => {});
        }
        if (!alive || document.hidden) {
          stopCamera();
          if (alive && document.hidden) cameraPausedByHiddenRef.current = true;
          return;
        }
        setCameraState("ready");

        const intervalMs = hasNativeBarcodeDetector() ? 180 : 260;
        const tick = async () => {
          if (!alive || document.hidden) return;
          if (!decodingRef.current && videoRef.current) {
            decodingRef.current = true;
            try {
              if (!canvasRef.current) canvasRef.current = document.createElement("canvas");
              const val = await decodeQrFromVideo(videoRef.current, canvasRef.current);
              if (val && alive) {
                void handleDecodedRaw(val);
                return;
              }
            } catch { /* retry next frame */ }
            finally {
              decodingRef.current = false;
            }
          }
          if (alive && !document.hidden) scanTimerRef.current = window.setTimeout(() => void tick(), intervalMs);
        };
        scanTimerRef.current = window.setTimeout(() => void tick(), 200);
      } catch (err) {
        if (isTerminalCameraError(err)) {
          cameraDeniedRef.current = true;
        }
        if (alive) {
          cameraPausedByHiddenRef.current = false;
          setCameraState("error");
        }
      } finally {
        cameraInFlightCountRef.current = Math.max(0, cameraInFlightCountRef.current - 1);
      }
    };

    void start();
    return () => {
      alive = false;
      stopCamera();
    };
  }, [scanActive, selectedCameraId, cameraRetrySeq, handleDecodedRaw, stopCamera]);

  const cycleRearCamera = () => {
    if (rearCameraIds.length < 2) return;
    const activeId = streamRef.current?.getVideoTracks()[0]?.getSettings?.().deviceId ?? selectedCameraId;
    const idx = activeId ? rearCameraIds.indexOf(activeId) : 0;
    const nextId = rearCameraIds[(idx + 1) % rearCameraIds.length];
    if (nextId) setSelectedCameraId(nextId);
  };

  const triggerTapFocus = (event: ReactMouseEvent<HTMLDivElement>) => {
    const target = event.target instanceof Element ? event.target : (event.target as Node | null)?.parentElement;
    if (target?.closest("button, input, textarea, a, [role='button']")) return;
    if (cameraState !== "ready" || status !== "idle" || manualOpen || codeTarget) return;
    const rect = event.currentTarget.getBoundingClientRect();
    setFocusPulse({ x: event.clientX - rect.left, y: event.clientY - rect.top });
    window.clearTimeout(focusTimerRef.current);
    focusTimerRef.current = window.setTimeout(() => setFocusPulse(null), 550);
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || typeof track.applyConstraints !== "function") return;
    const caps = (track.getCapabilities?.() ?? {}) as { focusMode?: string[] };
    if (!Array.isArray(caps.focusMode)) return;
    if (caps.focusMode.includes("single-shot")) {
      void track.applyConstraints({ advanced: [{ focusMode: "single-shot" } as MediaTrackConstraintSet] })
        .then(() => {
          if (caps.focusMode?.includes("continuous")) {
            window.setTimeout(() => {
              void track.applyConstraints({ advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet] }).catch(() => {});
            }, 350);
          }
        })
        .catch(() => {});
    } else if (caps.focusMode.includes("continuous")) {
      void track.applyConstraints({ advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet] }).catch(() => {});
    }
  };

  const onFilePick = async (file: File | undefined) => {
    if (!file) return;
    setError("");
    try {
      const val = await decodeQrFromFile(file);
      if (!val) {
        toast(tr("tvSync.noQrCodeDetectedInImage"), "info");
        return;
      }
      await handleDecodedRaw(val);
    } catch {
      toast(tr("tvSync.noQrCodeDetectedInImage"), "info");
    } finally {
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const mergedTvs = useMemo<MergedTvItem[]>(() => {
    const out: MergedTvItem[] = [];
    const matchedPairIds = new Set<string>();
    for (const d of discovered) {
      if (d.pairId) matchedPairIds.add(d.pairId);
      out.push({
        key: `disc:${d.deviceId}`,
        name: d.name,
        ip: d.ip,
        port: d.port,
        online: true,
        pairing: d.pairing,
        pairId: d.pairId,
        lastSyncedAt: d.lastSyncedAt,
      });
    }
    for (const p of pairedPeers) {
      if (matchedPairIds.has(p.pairId)) continue;
      out.push({
        key: `pair:${p.pairId}`,
        name: p.name,
        ip: p.lastIp,
        port: p.lastPort,
        online: false,
        pairing: false,
        pairId: p.pairId,
        lastSyncedAt: p.lastSyncedAt,
      });
    }
    return out;
  }, [discovered, pairedPeers]);

  const fileInput = (
    <input
      ref={fileRef}
      type="file"
      accept="image/*"
      className="hidden"
      onChange={(e) => void onFilePick(e.target.files?.[0])}
    />
  );

  useLayoutEffect(() => {
    if (!open || view !== "scan") return;
    return retainDarkSystemBarSurface();
  }, [open, view]);

  if (!open) return null;

  if (view === "scan") {
    const scanOverlay = (
      <div
        ref={scanRootRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={tr("account.scanQr")}
        className="tv-sync-camera fixed inset-0 z-[290] bg-black text-white flex flex-col select-none"
        style={{ paddingBottom: "max(16px, var(--native-sab, 0px), env(safe-area-inset-bottom, 0px), var(--native-ime-overlap, 0px))" }}
      >
        {fileInput}
        <video
          ref={videoRef}
          playsInline
          muted
          autoPlay
          className={`absolute inset-0 w-full h-full object-cover transition-opacity duration-200 ${cameraState === "ready" && status === "idle" && !manualOpen && !codeTarget ? "opacity-100" : "opacity-25"}`}
        />

        {/* Top bar */}
        <div
          className="relative z-10 flex items-center justify-between gap-3 px-4 pb-3"
          style={{ paddingTop: "max(14px, var(--native-sat, 0px), env(safe-area-inset-top, 0px))" }}
        >
          <Button onClick={handleClose} disabled={isBusy} aria-label={tr("common.close")} className="ios-icon-button">
            <IClose size={18} />
          </Button>

          <div className="flex flex-wrap items-center justify-end gap-2">
            {rearCameraIds.length > 1 && (
              <Button
                variant="secondary"
                onClick={cycleRearCamera}
                className="tv-sync-action"
              >
                {tr("tvSync.switchLens")}
              </Button>
            )}
            <Button
              variant="secondary"
              onClick={() => fileRef.current?.click()}
              className="tv-sync-action"
            >
              {tr("tvSync.photo")}
            </Button>
            <Button
              variant="secondary"
              aria-expanded={status === "idle" && manualOpen}
              onClick={() => { setError(""); setCodeTarget(null); setManualOpen((v) => !v); }}
              className="tv-sync-action"
            >
              {tr("tvSync.manual")}
            </Button>
          </div>
        </div>

        {/* Center viewport */}
        <div className="relative z-10 flex-1 min-h-0 overflow-y-auto flex items-center justify-center px-6" onClick={triggerTapFocus}>
          {focusPulse && (
            <span
              aria-hidden
              className="pointer-events-none absolute w-14 h-14 -ml-7 -mt-7 rounded-full border-2 border-primary/90 animate-ping"
              style={{ left: focusPulse.x, top: focusPulse.y }}
            />
          )}
          <LiveSourceTransferProgress
            kind="import"
            active={status === "syncing"}
            surface="overlay"
            className="max-w-[320px]"
            fallback={(
              <div className="w-full max-w-[300px] rounded-2xl bg-black/85 border border-white/15 p-6 flex flex-col items-center gap-3 text-center">
                <Loader />
                <div className="text-[14px] font-medium text-white">{tr("tvSync.connectingAndSyncing")}</div>
              </div>
            )}
          />

          {status === "done" && doneBanner && (
            <div className="w-full max-w-[320px] rounded-2xl bg-black/85 border border-mint/40 p-6 flex flex-col items-center gap-3 text-center">
              <div className="w-11 h-11 rounded-full bg-mint/20 border border-mint/50 flex items-center justify-center text-mint">
                <ICheck size={22} />
              </div>
              <div className="text-[15px] font-bold text-white">{doneBanner.title}</div>
              {doneBanner.badges.length > 0 && (
                <div className="flex flex-wrap items-center justify-center gap-1.5">
                  {doneBanner.badges.map((b, i) => (
                    <span key={i} className="text-[12px] px-2.5 py-0.5 rounded-full bg-white/10 text-white/90">{b}</span>
                  ))}
                </div>
              )}
            </div>
          )}

          {status === "error" && (
            <div className="w-full max-w-[320px] rounded-2xl bg-black/85 border border-danger/40 p-5 flex flex-col items-center gap-3 text-center">
              <p role="alert" className="text-[13px] text-danger break-words">{error}</p>
              <Button
                variant="primary"
                onClick={() => { setError(""); setStatus("idle"); }}
                className="tv-sync-action"
              >
                {tr("common.retry")}
              </Button>
            </div>
          )}

          {status === "idle" && manualOpen && (
            <div className="w-full max-w-[340px] rounded-2xl bg-black/85 border border-white/15 p-4 space-y-3">
              <Input
                aria-label={tr("common.importSource")}
                placeholder={tr("tvSync.manualInputPlaceholder")}
                value={manualText}
                onChange={(e) => setManualText(e.target.value)}
                className="tv-sync-input"
                autoFocus
              />
              {error && <p role="alert" className="text-[12px] text-danger break-words">{error}</p>}
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  onClick={() => { setError(""); setManualOpen(false); }}
                  className="tv-sync-action"
                >
                  {tr("common.cancel")}
                </Button>
                <Button
                  variant="primary"
                  disabled={!manualText.trim()}
                  onClick={() => void handleDecodedRaw(manualText)}
                  className="tv-sync-action flex-1"
                >
                  {tr("tvSync.confirm")}
                </Button>
              </div>
            </div>
          )}

          {status === "idle" && !manualOpen && codeTarget && (
            <div className="w-full max-w-[320px] rounded-2xl bg-black/85 border border-white/15 p-5 space-y-3 text-center">
              <div className="text-[15px] font-bold text-white">{codeTarget.name}</div>
              <Input
                inputMode="numeric"
                maxLength={4}
                value={pinCode}
                onChange={(e) => setPinCode(e.target.value.replace(/\D/g, "").slice(0, 4))}
                placeholder={tr("tvSync.enter4DigitTvPin")}
                className="tv-sync-input tv-sync-pin"
                autoFocus
              />
              {error && <p role="alert" className="text-[12px] text-danger break-words">{error}</p>}
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  onClick={() => { setError(""); setPinCode(""); setCodeTarget(null); }}
                  className="tv-sync-action"
                >
                  {tr("common.cancel")}
                </Button>
                <Button
                  variant="primary"
                  disabled={pinCode.length !== 4}
                  onClick={() => void submitPinPair()}
                  className="tv-sync-action flex-1"
                >
                  {tr("tvSync.pairAndSync")}
                </Button>
              </div>
            </div>
          )}

          {status === "idle" && !manualOpen && !codeTarget && (
            cameraState === "error" ? (
              <div className="w-full max-w-[300px] rounded-2xl bg-white/5 border border-white/10 p-5 text-center space-y-3">
                <IScan size={28} className="mx-auto text-primary/80" />
                <p className="text-[13px] text-white/75">{tr("tvSync.cameraUnavailableTapATvBelow")}</p>
                <Button
                  variant="secondary"
                  onClick={() => {
                    cameraDeniedRef.current = false;
                    cameraPausedByHiddenRef.current = false;
                    setCameraRetrySeq((seq) => seq + 1);
                  }}
                  className="tv-sync-action"
                >
                  {tr("common.retry")}
                </Button>
              </div>
            ) : (
              <div className="relative w-[248px] h-[248px] max-w-[70vw] max-h-[70vw]">
                <span aria-hidden className="absolute left-0 top-0 w-7 h-7 border-t-[3px] border-l-[3px] border-primary rounded-tl-xl" />
                <span aria-hidden className="absolute right-0 top-0 w-7 h-7 border-t-[3px] border-r-[3px] border-primary rounded-tr-xl" />
                <span aria-hidden className="absolute left-0 bottom-0 w-7 h-7 border-b-[3px] border-l-[3px] border-primary rounded-bl-xl" />
                <span aria-hidden className="absolute right-0 bottom-0 w-7 h-7 border-b-[3px] border-r-[3px] border-primary rounded-br-xl" />
                <span aria-hidden className="absolute inset-x-4 top-1/2 h-[2px] bg-gradient-to-r from-transparent via-primary to-transparent opacity-80" />
              </div>
            )
          )}
        </div>

        {/* Bottom LAN discovery tray */}
        <div className="relative z-10 shrink-0 mx-auto w-full max-w-[480px] px-4 pt-2">
          <div className="rounded-2xl bg-black/82 border border-white/12 p-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] font-semibold text-white/80">{tr("tvSync.tvsOnSameWiFi")}</span>
              <Button
                disabled={discovering}
                onClick={() => void refreshDevices()}
                aria-label={tr("common.refresh")}
                className="ios-icon-button"
              >
                <IRefresh size={16} className={discovering ? "animate-spin" : ""} />
              </Button>
            </div>

            {mergedTvs.length === 0 ? (
              <div className="text-[12px] text-white/80 py-1">
                {discovering ? tr("tvSync.searchingForTvsOnWiFi") : tr("tvSync.noTvFoundYetPointCamera")}
              </div>
            ) : (
              <div className="space-y-1.5 max-h-[144px] overflow-y-auto">
                {mergedTvs.map((tv) => (
                  <div key={tv.key} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-white/8 px-3 py-2">
                    <div className="tv-sync-device">
                      <div className="flex items-center gap-1.5 text-[13px] font-semibold text-white truncate">
                        <span className={`w-2 h-2 rounded-full shrink-0 ${tv.online ? "bg-mint" : "bg-white/30"}`} />
                        <span className="truncate">{tv.name}</span>
                      </div>
                      <div className="text-[11px] text-white/80 truncate">
                        {tv.ip}{tv.lastSyncedAt ? ` · ${formatLastSync(tv.lastSyncedAt)}` : ""}
                      </div>
                    </div>

                    {tv.pairId ? (
                      <Button
                        variant="primary"
                        disabled={Boolean(busyPairId)}
                        onClick={() => void syncWithPairedTv(tv)}
                        className="tv-sync-action"
                      >
                        {busyPairId === tv.pairId ? tr("tvSync.syncing") : tr("tvSync.sync")}
                      </Button>
                    ) : tv.pairing ? (
                      <Button
                        variant="primary"
                        onClick={() => { setError(""); setPinCode(""); setCodeTarget({ name: tv.name, ip: tv.ip, port: tv.port }); }}
                        className="tv-sync-action"
                      >
                        {tr("tvSync.pair")}
                      </Button>
                    ) : (
                      <span className="text-[11px] text-white/80">{tr("tvSync.openTvScanPage")}</span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    );
    const portalRoot = typeof document !== "undefined" ? (document.getElementById("root") ?? document.body) : null;
    return portalRoot ? createPortal(scanOverlay, portalRoot) : scanOverlay;
  }

  // "hub" view: Paired & discovered TVs inside Settings Sheet/Modal
  const hubBody = (
    <div data-sheet-body="" className={`flex flex-col min-h-0 ${isMobile ? "max-h-full" : "max-h-[82dvh]"}`}>
      {fileInput}
      <div className="shrink-0 flex items-center justify-between gap-2 px-4 py-3.5 border-b border-s3">
        <div className="flex items-center gap-2 min-w-0">
          <IScan size={16} className="text-primary shrink-0" />
          <h2 className="text-[16px] font-bold text-on truncate">{tr("settings.connectTv")}</h2>
        </div>
        <div className="flex items-center gap-1.5">
          <Button onClick={() => void refreshDevices()} aria-label={tr("common.refresh")} className="ios-icon-button">
            <IRefresh size={16} className={discovering ? "animate-spin" : ""} />
          </Button>
          <Button onClick={handleClose} disabled={isBusy} aria-label={tr("common.close")} className="ios-icon-button"><IClose size={18} /></Button>
        </div>
      </div>

      <div className="flex-1 min-h-0 scroll-y overflow-y-auto p-4 space-y-3">
        {codeTarget && (
          <Surface className="rounded-(--r-md) bg-s2 p-3.5 space-y-2.5">
            <div className="text-[13px] font-semibold text-on">{tr("tvSync.enter4DigitPinOn", codeTarget.name)}</div>
            <Input
              aria-label={tr("tvSync.enter4DigitPinOn", codeTarget.name)}
              inputMode="numeric"
              maxLength={4}
              value={pinCode}
              onChange={(e) => setPinCode(e.target.value.replace(/\D/g, "").slice(0, 4))}
              placeholder="0000"
              className="tv-sync-input tv-sync-pin"
              autoFocus
            />
            {error && <p role="alert" className="text-[12px] text-danger break-words">{error}</p>}
            <div className="flex items-center gap-2">
              <Button variant="secondary" onClick={() => { setCodeTarget(null); setPinCode(""); setError(""); }} className="tv-sync-action">{tr("common.cancel")}</Button>
              <Button variant="primary" disabled={pinCode.length !== 4 || Boolean(busyPairId)} onClick={() => void submitPinPair()} className="tv-sync-action flex-1">{tr("tvSync.pairAndSync")}</Button>
            </div>
          </Surface>
        )}

        {!mergedTvs.length ? (
          <Surface className="rounded-(--r-md) bg-s2 p-5 text-center text-[13px] text-mut">
            {discovering ? tr("tvSync.searchingForTvsOnWiFi") : tr("tvSync.noTvFoundOnWiFi")}
          </Surface>
        ) : (
          <div className="space-y-2">
            {mergedTvs.map((tv) => (
              <Surface key={tv.key} className="rounded-(--r-md) bg-s2 p-3.5 flex flex-wrap items-center justify-between gap-2">
                <div className="tv-sync-device">
                  <div className="flex items-center gap-1.5 text-[14px] font-semibold text-on truncate">
                    <span className={`w-2 h-2 rounded-full shrink-0 ${tv.online ? "bg-mint" : "bg-dim"}`} />
                    <span className="truncate">{tv.name}</span>
                  </div>
                  <div className="text-[12px] text-mut truncate">
                    {tv.ip}{tv.lastSyncedAt ? ` · ${formatLastSync(tv.lastSyncedAt)}` : ""}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {tv.pairId ? (
                    <>
                      <Button
                        variant="primary"
                        disabled={Boolean(busyPairId)}
                        onClick={() => void syncWithPairedTv(tv)}
                        className="tv-sync-action"
                      >
                        {busyPairId === tv.pairId ? tr("tvSync.syncing") : tr("tvSync.sync")}
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={Boolean(busyPairId)}
                        onClick={() => void removePairedTv(tv.pairId!)}
                        className="tv-sync-action tv-sync-remove"
                      >
                        {tr("tvSync.remove")}
                      </Button>
                    </>
                  ) : tv.pairing ? (
                    <Button
                      variant="primary"
                      onClick={() => { setError(""); setPinCode(""); setCodeTarget({ name: tv.name, ip: tv.ip, port: tv.port }); }}
                      className="tv-sync-action"
                    >
                      {tr("tvSync.pair")}
                    </Button>
                  ) : (
                    <span className="text-[12px] text-mut">{tr("tvSync.pairingOff")}</span>
                  )}
                </div>
              </Surface>
            ))}
          </div>
        )}

        <Button
          variant="primary"
          onClick={() => { setError(""); setCodeTarget(null); setView("scan"); }}
          className="tv-sync-action w-full inline-flex items-center justify-center gap-2"
        >
          <IScan size={15} /> {tr("tvSync.scanToPairOrSync")}
        </Button>
      </div>
    </div>
  );

  return isMobile
    ? <Sheet open={open} onClose={handleClose} label={tr("settings.connectTv")} avoidNativeKeyboard>{hubBody}</Sheet>
    : <Modal open={open} onClose={handleClose} label={tr("settings.connectTv")} width={460}>{hubBody}</Modal>;
}
