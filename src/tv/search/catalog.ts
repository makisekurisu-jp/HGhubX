import { useSyncExternalStore } from "react";
import { api } from "../../shared/api/api";
import type { Post, VideoCard } from "../../shared/api/types";
import { N_ } from "../../shared/i18n";
import { blockReason } from "../../shared/model/contentPreferences";
import type { TvContent } from "../model";
import type { CatalogCheckpoint, CatalogQuery, CatalogStatus, SearchPreferences, WorkerCommand, WorkerResponse } from "./protocol";
import CatalogWorker from "./index.worker?worker";

const DAY = 24 * 60 * 60 * 1000;
const METADATA_BUFFER_LIMIT = 200;
export type CatalogChannelOptions = { videos?: boolean; posts?: boolean; search?: boolean };
const statuses = new Map<string, CatalogStatus>();
const originOptions = new Map<string, { videos: boolean; posts: boolean; search: boolean }>();
const listeners = new Set<() => void>();
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
const bufferedMetadata = new Map<string, TvContent>();
const channelRuntime = new Map<string, { seen: Set<number>; signatures: Set<string> }>();
let bufferedSource = "";
let pendingSyncRollback: (() => void) | null = null;
let worker: Worker | undefined, requestId = 0, source = "", generation = 0;
let paused = false, running = false, initialized = false, timer: ReturnType<typeof setTimeout> | undefined;
let lastInteraction = Date.now();

function optionsFor(origin: string) {
  return originOptions.get(origin) ?? { videos: true, posts: true, search: true };
}
function applyChannelOptions(origin: string, opts?: CatalogChannelOptions) {
  if (!opts) return;
  originOptions.set(origin, {
    videos: opts.videos !== false,
    posts: opts.posts !== false,
    search: opts.search !== false,
  });
}
const empty = (origin: string): CatalogStatus => ({
  source: origin, channels: [], count: 0, complete: false, updatedAt: 0,
  startedAt: 0, error: "", syncing: false, paused, initialized: false,
});
function snapshot(origin: string) {
  if (!statuses.has(origin)) statuses.set(origin, empty(origin));
  return statuses.get(origin)!;
}
function publish(origin: string, next: Partial<CatalogStatus>) {
  statuses.set(origin, { ...snapshot(origin), ...next }); listeners.forEach(listener => listener());
}
function getWorker() {
  if (worker) return worker;
  worker = new CatalogWorker();
  worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
    const promise = pending.get(event.data.requestId);
    if (!promise) return;
    pending.delete(event.data.requestId);
    if (event.data.error) promise.reject(new Error(event.data.error)); else promise.resolve(event.data.value);
  };
  worker.onerror = () => {
    for (const promise of pending.values()) promise.reject(new Error(N_("tv.searchIndexIsTemporarilyUnavailable")));
    pending.clear(); worker?.terminate(); worker = undefined;
  };
  worker.postMessage({ type: "activate", source, generation, requestId: 0 });
  return worker;
}
function request<T>(command: WorkerCommand): Promise<T> {
  return new Promise((resolve, reject) => {
    const id = ++requestId;
    try {
      const target = getWorker();
      pending.set(id, { resolve: value => resolve(value as T), reject });
      target.postMessage({ ...command, requestId: id });
    } catch (error) { pending.delete(id); reject(error); }
  });
}
function activate(origin: string) {
  if (pendingSyncRollback) {
    const rollback = pendingSyncRollback;
    pendingSyncRollback = null;
    rollback();
  }
  if (origin !== bufferedSource) {
    bufferedMetadata.clear();
    bufferedSource = origin;
  }
  if (origin !== source) channelRuntime.clear();
  source = origin; generation++;
  if (worker) void request({ type: "activate", source, generation }).catch(() => {});
}
function checkpoint(origin: string): CatalogCheckpoint {
  const value = snapshot(origin);
  return {
    source: origin, channels: value.channels, count: value.count, complete: value.complete,
    updatedAt: value.updatedAt, startedAt: value.startedAt, error: value.error,
  };
}
function fresh(origin: string): CatalogCheckpoint {
  const opts = optionsFor(origin);
  channelRuntime.delete(`${origin}:videos`);
  channelRuntime.delete(`${origin}:posts`);
  const channels: CatalogCheckpoint["channels"] = [];
  if (opts.videos) channels.push({ key: "videos", kind: "video", nextPage: 1, pages: null, signatures: [], seenIds: [], complete: false });
  if (opts.posts) channels.push({ key: "posts", kind: "post", nextPage: 1, pages: null, signatures: [], seenIds: [], complete: false });
  return { source: origin, channels, count: snapshot(origin).count, complete: channels.length === 0, updatedAt: snapshot(origin).updatedAt, startedAt: Date.now(), error: "" };
}
function runtimeForChannel(origin: string, channel: CatalogCheckpoint["channels"][number]) {
  const key = `${origin}:${channel.key}`;
  let rt = channelRuntime.get(key);
  if (!rt || rt.seen.size !== channel.seenIds.length || rt.signatures.size !== channel.signatures.length) {
    rt = { seen: new Set(channel.seenIds), signatures: new Set(channel.signatures) };
    channelRuntime.set(key, rt);
  }
  return rt;
}
function filterCheckpointChannels(origin: string, cp: CatalogCheckpoint): CatalogCheckpoint {
  const opts = optionsFor(origin);
  const savedByKind = new Map(cp.channels.map(c => [c.kind, c]));
  const channels = fresh(origin).channels.map(def => savedByKind.get(def.kind) ?? def);
  const complete = channels.length === 0 ? (!opts.videos && !opts.posts) : channels.every(c => c.complete);
  return { ...cp, channels, complete };
}
function cancelScheduled() {
  if (timer !== undefined) {
    clearTimeout(timer);
    timer = undefined;
  }
}
function needsSync(origin: string) {
  if (!origin) return false;
  const current = snapshot(origin);
  if (!current.initialized || current.error) return false;
  const opts = optionsFor(origin);
  if (!opts.videos && !opts.posts) return false;
  if (current.complete && Date.now() - current.updatedAt < DAY) return false;
  return true;
}
function schedule(delay = 1200) {
  cancelScheduled();
  if (!canRun() || !needsSync(source)) return;
  timer = setTimeout(() => {
    timer = undefined;
    void sync();
  }, delay);
}
const canRun = () => !!source && initialized && !paused && document.visibilityState !== "hidden";
function stale(token: number, origin: string) { return token !== generation || origin !== source; }

/** The provider calls this on boot and on every source/proxy generation change. */
export function setCatalogSource(origin: string) {
  if (source !== origin) {
    cancelScheduled();
    if (source) publish(source, { syncing: false });
    activate(origin);
    if (initialized && origin) void loadStatus(origin, generation);
  }
}
/** An in-flight page may finish, but no new page is requested while paused or away from search. */
export function setCatalogPaused(value: boolean) {
  paused = value;
  if (value) cancelScheduled();
  if (source) publish(source, { paused: value || document.visibilityState === "hidden" });
  if (!value) {
    const opts = source ? optionsFor(source) : null;
    if (!opts || opts.videos || opts.posts) schedule();
  }
}
async function flushBufferedMetadata(origin: string, token: number) {
  if (bufferedSource !== origin || !bufferedMetadata.size) return;
  const items = Array.from(bufferedMetadata.values());
  bufferedMetadata.clear();
  await request<Partial<CatalogCheckpoint>>({ type: "metadata", source: origin, generation: token, items });
}
async function loadStatus(origin: string, token: number) {
  try {
    const opts = optionsFor(origin);
    const searchOnly = !opts.videos && !opts.posts;
    if (searchOnly) {
      publish(origin, {
        ...fresh(origin),
        complete: true,
        updatedAt: Date.now(),
        initialized: true,
        syncing: false,
        paused,
      });
      return;
    }
    await request({ type: "activate", source: origin, generation: token });
    await flushBufferedMetadata(origin, token);
    const saved = await request<CatalogCheckpoint | undefined>({ type: "status", source: origin });
    if (stale(token, origin)) return;
    const base = saved && saved.channels.length
      ? filterCheckpointChannels(origin, saved)
      : {
          ...fresh(origin),
          count: saved?.count ?? snapshot(origin).count,
          complete: false,
          updatedAt: 0,
        };
    publish(origin, { ...base, initialized: true, syncing: false, paused });
    schedule();
  } catch (error) {
    if (!stale(token, origin)) publish(origin, { initialized: true, syncing: false, error: message(error) });
  }
}
function installLifecycle() {
  const activity = () => { lastInteraction = Date.now(); };
  document.addEventListener("focusin", activity);
  document.addEventListener("pointerdown", activity, { passive: true });
  document.addEventListener("visibilitychange", () => {
    const hidden = document.visibilityState === "hidden";
    if (hidden) cancelScheduled();
    if (source) publish(source, { paused: paused || hidden });
    if (!hidden) schedule();
  });
  const invalidate = () => {
    cancelScheduled();
    const previous = source;
    activate(""); // Re-enable only after the provider has read the new actual origin.
    if (previous) publish(previous, { syncing: false });
  };
  window.addEventListener("hg:line-changed", invalidate);
  window.addEventListener("hg:proxy-changed", invalidate);
  window.addEventListener("hg:source-changed", invalidate);
}
/** First search entry opts this installation into catalog synchronization. */
export function startCatalog(origin: string, opts?: CatalogChannelOptions) {
  if (!origin) return;
  applyChannelOptions(origin, opts);
  const resolved = optionsFor(origin);
  if (!initialized) {
    initialized = true; installLifecycle(); activate(origin);
    void loadStatus(origin, generation);
  } else if (source !== origin) setCatalogSource(origin);
  else {
    const cur = snapshot(origin);
    if (cur.initialized) {
      const next = filterCheckpointChannels(origin, cur);
      publish(origin, !resolved.videos && !resolved.posts ? { ...next, updatedAt: cur.updatedAt || Date.now() } : next);
    }
    if (resolved.videos || resolved.posts) schedule();
  }
}
export function useCatalogStatus(origin: string) {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => snapshot(origin));
}
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
function videoMetadata(video: VideoCard): TvContent {
  return {
    kind: "video", id: video.id, title: video.title, cover: video.cover,
    ...(video.cover_fallbacks?.length ? { coverFallbacks: video.cover_fallbacks } : {}),
    tags: video.tags || [], hot: video.hot || 0,
    score: video.score, description: video.description, episodeCount: video.episode_count,
  };
}
function postMetadata(post: Post): TvContent {
  return {
    kind: "post", id: post.id, title: post.title, cover: post.cover,
    ...(post.cover_fallbacks?.length ? { coverFallbacks: post.cover_fallbacks } : {}),
    tags: post.tags || [], hot: post.hot ?? post.counts?.hot ?? 0, description: post.desc,
  };
}
async function sync() {
  if (running || !canRun()) return;
  const origin = source, token = generation;
  const current = snapshot(origin);
  if (!current.initialized || current.error) return;
  const opts = optionsFor(origin);
  if (!opts.videos && !opts.posts) {
    if (!current.complete || !current.updatedAt) {
      publish(origin, { channels: [], complete: true, updatedAt: current.updatedAt || Date.now(), syncing: false });
    }
    return;
  }
  if (current.complete && Date.now() - current.updatedAt < DAY) return;
  if (current.complete && Date.now() - lastInteraction < 30_000) { schedule(5000); return; }
  let next = current.complete ? fresh(origin) : checkpoint(origin);
  if (!next.channels.length) next = fresh(origin);
  running = true;
  let publishedSettled = false;
  publish(origin, { ...next, syncing: true, paused: false });
  try {
    const channelIndex = next.channels.findIndex(channel => !channel.complete);
    const channel = next.channels[channelIndex];
    if (!channel) return;
    const page = channel.nextPage;
    // There is one global runner, including source switches: never overlap pages.
    const response = channel.kind === "video" ? await api.feed(page, 50) : await api.posts(page, 50);
    if (stale(token, origin)) return;
    const paging = response.pagination;
    if (!paging || !Number.isFinite(paging.page) || paging.page !== page || !Number.isFinite(paging.pages)) {
      throw new Error(N_("tv.catalogPaginationStalledSyncStopped"));
    }
    const items = channel.kind === "video" ? (response.items as VideoCard[]).map(videoMetadata) : (response.items as Post[]).map(postMetadata);
    const signature = items.map(item => item.id).sort((a, b) => a - b).join(",");
    const rt = runtimeForChannel(origin, channel);
    const newIds: number[] = [];
    const pageSeen = new Set<number>();
    for (let i = 0; i < items.length; i++) {
      const id = items[i].id;
      if (!rt.seen.has(id) && !pageSeen.has(id)) {
        pageSeen.add(id);
        newIds.push(id);
      }
    }
    if (items.length && (rt.signatures.has(signature) || !newIds.length)) throw new Error(N_("tv.sourceReturnedADuplicateCatalogPage"));
    if (!items.length && page < paging.pages) throw new Error(N_("tv.emptyCatalogPageWithRemainingPages"));
    if (paging.pages < page && !(page === 1 && !items.length && paging.pages === 0)) throw new Error(N_("tv.catalogPaginationChangedSyncStopped"));
    const complete = page >= paging.pages;
    const prevSeenLen = channel.seenIds.length;
    const prevSigLen = channel.signatures.length;
    channel.signatures.push(signature);
    rt.signatures.add(signature);
    for (let i = 0; i < newIds.length; i++) {
      channel.seenIds.push(newIds[i]);
      rt.seen.add(newIds[i]);
    }
    next = {
      ...next,
      channels: next.channels.map((value, index) => index === channelIndex ? {
        ...value, nextPage: page + 1, pages: paging.pages, complete,
      } : value),
      error: "",
    };
    next.complete = next.channels.every(value => value.complete);
    if (next.complete) next.updatedAt = Date.now();
    let rolledBack = false;
    const rollback = () => {
      if (rolledBack) return;
      rolledBack = true;
      channel.seenIds.length = prevSeenLen;
      channel.signatures.length = prevSigLen;
      rt.signatures.delete(signature);
      for (let i = 0; i < newIds.length; i++) rt.seen.delete(newIds[i]);
    };
    pendingSyncRollback = rollback;
    let saved: CatalogCheckpoint;
    try {
      saved = await request<CatalogCheckpoint>({ type: "save", source: origin, generation: token, checkpoint: next, items });
      if (pendingSyncRollback === rollback) pendingSyncRollback = null;
    } catch (saveError) {
      if (pendingSyncRollback === rollback) pendingSyncRollback = null;
      rollback();
      throw saveError;
    }
    if (!stale(token, origin)) {
      publishedSettled = true;
      publish(origin, { ...saved, syncing: false });
    }
  } catch (error) {
    if (!stale(token, origin)) {
      const failed = { ...checkpoint(origin), complete: false, error: message(error) };
      publishedSettled = true;
      publish(origin, { ...failed, syncing: false });
      try { await request({ type: "save", source: origin, generation: token, checkpoint: failed, items: [] }); } catch { /* The visible error remains. */ }
    }
  } finally {
    running = false;
    if (!publishedSettled && !stale(token, origin)) publish(origin, { syncing: false });
    schedule();
  }
}
export async function retryCatalog(origin: string, restart = false, opts?: CatalogChannelOptions) {
  if (!origin) return;
  applyChannelOptions(origin, opts);
  // Retrying invalidates a page still in flight, including same-origin refreshes.
  activate(origin);
  const token = generation;
  const next = restart ? fresh(origin) : filterCheckpointChannels(origin, { ...checkpoint(origin), error: "" });
  if (!next.channels.length) Object.assign(next, fresh(origin));
  try {
    await request({ type: "activate", source: origin, generation: token });
    const saved = await request<CatalogCheckpoint>({ type: "save", source: origin, generation: token, checkpoint: next, items: [] });
    if (stale(token, origin)) return;
    publish(origin, { ...saved, initialized: true, syncing: false }); schedule(0);
  } catch (error) { if (!stale(token, origin)) publish(origin, { error: message(error), syncing: false }); }
}
/** Browsing/details supplement metadata without starting directory downloads or spawning the worker early. */
export async function indexMetadata(origin: string, items: TvContent[]) {
  if (!origin || !items.length || source !== origin) return;
  const opts = optionsFor(origin);
  if (!opts.videos && !opts.posts) return;
  if (!worker && !initialized) {
    if (bufferedSource !== origin) {
      bufferedMetadata.clear();
      bufferedSource = origin;
    }
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const key = `${item.kind}:${item.id}`;
      if (bufferedMetadata.has(key)) bufferedMetadata.delete(key);
      bufferedMetadata.set(key, item);
      while (bufferedMetadata.size > METADATA_BUFFER_LIMIT) {
        const oldest = bufferedMetadata.keys().next().value;
        if (oldest === undefined) break;
        bufferedMetadata.delete(oldest);
      }
    }
    return;
  }
  const token = generation;
  try {
    if (!worker) await request({ type: "activate", source: origin, generation: token });
    const saved = await request<Partial<CatalogCheckpoint>>({ type: "metadata", source: origin, generation: token, items });
    if (!stale(token, origin) && saved.count !== undefined) publish(origin, { count: saved.count });
  } catch (error) { if (!stale(token, origin)) publish(origin, { error: message(error) }); }
}
export async function queryCatalog(origin: string, query: string, offset: number, preferences: SearchPreferences): Promise<CatalogQuery> {
  if (!origin) return { items: [], total: 0, nextOffset: 0, hasMore: false };
  const opts = optionsFor(origin);
  if (!opts.videos && !opts.posts) {
    if (!opts.search) return { items: [], total: 0, nextOffset: 0, hasMore: false };
    const trimmed = query.trim();
    if (!trimmed) return { items: [], total: 0, nextOffset: 0, hasMore: false };
    const pageSize = 20;
    const pageNum = Math.floor(Math.max(0, offset) / pageSize) + 1;
    const res = await api.search(trimmed, pageNum, pageSize, "video");
    const items = res.items
      .map(videoMetadata)
      .filter((item) => !blockReason(item.tags, { ...preferences, pinnedTags: [], pinnedTopics: [] }));
    const paging = res.pagination;
    const curPage = paging?.page ?? pageNum;
    const totalPages = paging?.pages ?? curPage;
    return {
      items,
      total: paging?.total ?? (offset + items.length),
      nextOffset: curPage * pageSize,
      hasMore: curPage < totalPages && res.items.length > 0,
    };
  }
  return request<CatalogQuery>({ type: "query", source: origin, query, offset, limit: 20, preferences });
}
