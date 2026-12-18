import { useSyncExternalStore } from "react";
import { tr } from "../i18n";
import { mergeContentTagLists } from "../lan/merge";

/**
 * A pinned tag, scoped to the source it was pinned in: tag names collide
 * across sources, so a pin must never drive another source's home feed.
 * `sourceId: ""` marks a legacy pin saved before scoping existed; it stays
 * visible/manageable on the tags page but no longer takes over any home feed.
 */
export type PinnedTag = { name: string; sourceId: string };
export type ContentPreferences = { blockedTags: string[]; pinnedTags: PinnedTag[]; paused: boolean; hideUntagged: boolean };
export const CONTENT_PREFERENCES_KEY = "hghubx_content_preferences_v1";
export const MAX_BLOCKED_TAGS = 200;
export const MAX_PINNED_TAGS = 24;
export const MAX_TAG_LENGTH = 64;

const displayTag = (value: unknown): string => typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
/** Exact tag identity only: punctuation and neighbouring words are not fuzzy matched. */
export const normalizeTag = (value: string): string => displayTag(value).toLowerCase();
function tagList(value: unknown, max = MAX_BLOCKED_TAGS): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>(), result: string[] = [];
  for (const candidate of value) {
    const name = displayTag(candidate), key = normalizeTag(name);
    if (!name || name.length > MAX_TAG_LENGTH || seen.has(key)) continue;
    seen.add(key); result.push(name);
    if (result.length >= max) break;
  }
  return result;
}
const pinnedTagKey = (sourceId: string, name: string): string => `${sourceId}\0${normalizeTag(name)}`;
/** Accepts the current `{name, sourceId}` shape and legacy bare names (unscoped). Caps each source at MAX_PINNED_TAGS. */
export function pinnedTagList(value: unknown): PinnedTag[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>(), counts = new Map<string, number>(), result: PinnedTag[] = [];
  for (const candidate of value) {
    const raw = candidate && typeof candidate === "object" ? candidate as Partial<PinnedTag> : null;
    const name = displayTag(raw ? raw.name : candidate);
    const sourceId = raw && typeof raw.sourceId === "string" ? raw.sourceId.trim().slice(0, 200) : "";
    if (!name || name.length > MAX_TAG_LENGTH) continue;
    const key = pinnedTagKey(sourceId, name);
    if (seen.has(key) || (counts.get(sourceId) ?? 0) >= MAX_PINNED_TAGS) continue;
    seen.add(key);
    counts.set(sourceId, (counts.get(sourceId) ?? 0) + 1);
    result.push({ name, sourceId });
  }
  return result;
}
/** Pin names that apply to one source's home feed / tags page. Legacy unscoped pins never apply. */
export function pinnedTagNamesForSource(preferences: ContentPreferences, sourceId: string): string[] {
  if (!sourceId) return [];
  return preferences.pinnedTags.filter(tag => tag.sourceId === sourceId).map(tag => tag.name);
}
function normalizePreferences(value: unknown): ContentPreferences {
  const data = value && typeof value === "object" ? value as Partial<ContentPreferences> : {};
  return {
    blockedTags: tagList(data.blockedTags),
    pinnedTags: pinnedTagList(data.pinnedTags),
    paused: data.paused === true,
    hideUntagged: data.hideUntagged === true,
  };
}
function readPreferences(): ContentPreferences {
  try { return normalizePreferences(JSON.parse(localStorage.getItem(CONTENT_PREFERENCES_KEY) || "null")); }
  catch { return normalizePreferences(null); }
}

// Preference snapshots are replaced on every edit. Reuse their normalized index
// across cards; WeakMap releases obsolete snapshots without retaining tag history.
const tagIndexes = new WeakMap<ContentPreferences, Map<string, number>>();
function tagIndex(preferences: ContentPreferences) {
  let index = tagIndexes.get(preferences);
  if (!index) {
    index = new Map();
    preferences.blockedTags.forEach((tag, rank) => {
      const key = normalizeTag(tag);
      if (key && !index!.has(key)) index!.set(key, rank);
    });
    tagIndexes.set(preferences, index);
  }
  return index;
}

const pinnedSets = new WeakMap<ContentPreferences, ReadonlySet<string>>();
function pinnedSet(preferences: ContentPreferences): ReadonlySet<string> {
  let set = pinnedSets.get(preferences);
  if (!set) {
    const next = new Set<string>();
    for (const tag of preferences.pinnedTags) next.add(pinnedTagKey(tag.sourceId, tag.name));
    pinnedSets.set(preferences, next);
    set = next;
  }
  return set;
}

export function blockReason(tags: readonly string[] | undefined, preferences: ContentPreferences): string | null {
  if (preferences.paused || (!preferences.hideUntagged && !preferences.blockedTags.length)) return null;
  const index = tagIndex(preferences);
  let hasTags = false, first = Infinity;
  for (const tag of Array.isArray(tags) ? tags : []) {
    const key = normalizeTag(tag);
    if (!key) continue;
    hasTags = true;
    const rank = index.get(key);
    if (rank !== undefined && rank < first) first = rank;
  }
  if (!hasTags) return preferences.hideUntagged ? tr("content.noTagsProvided") : null;
  return first < Infinity ? tr("content.blockedTag", preferences.blockedTags[first]) : null;
}

type Snapshot = { preferences: ContentPreferences; revision: number; storageError: string | null };
let snapshot: Snapshot = { preferences: readPreferences(), revision: 0, storageError: null };
const listeners = new Set<() => void>();
const same = (a: ContentPreferences, b: ContentPreferences) => JSON.stringify(a) === JSON.stringify(b);
const emit = () => listeners.forEach(listener => listener());
function setSnapshot(next: Snapshot) {
  snapshot = next;
  combinedSnapshot = { ...snapshot, ...actions };
}
function update(next: ContentPreferences) {
  const preferences = normalizePreferences(next);
  if (same(snapshot.preferences, preferences) && !snapshot.storageError) return;
  let storageError: string | null = null;
  try { localStorage.setItem(CONTENT_PREFERENCES_KEY, JSON.stringify(preferences)); }
  catch { storageError = tr("content.preferenceAppliedForThisSessionBut"); }
  setSnapshot({ preferences, revision: snapshot.revision + 1, storageError });
  emit();
}
function onStorage(event: StorageEvent) {
  if (event.key !== CONTENT_PREFERENCES_KEY && event.key !== null) return;
  const preferences = readPreferences();
  if (same(snapshot.preferences, preferences) && !snapshot.storageError) return;
  setSnapshot({ preferences, revision: snapshot.revision + 1, storageError: null });
  emit();
}
function subscribe(listener: () => void) {
  if (!listeners.size) window.addEventListener("storage", onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener("storage", onStorage);
  };
}
const actions = {
  blockTags(tags: string[]) { update({ ...snapshot.preferences, blockedTags: [...snapshot.preferences.blockedTags, ...(Array.isArray(tags) ? tags : [])] }); },
  unblockTag(tag: string) { update({ ...snapshot.preferences, blockedTags: snapshot.preferences.blockedTags.filter(name => normalizeTag(name) !== normalizeTag(tag)) }); },
  togglePinnedTag(tag: string, sourceId = "") {
    const name = displayTag(tag), key = normalizeTag(name);
    if (!name || !key || name.length > MAX_TAG_LENGTH) return;
    const scope = sourceId.trim();
    // A legacy unscoped pin of the same name counts as pinned here, so
    // toggling removes it instead of stacking a scoped copy beside it.
    const exists = pinnedSet(snapshot.preferences).has(pinnedTagKey(scope, name))
      || (scope !== "" && pinnedSet(snapshot.preferences).has(pinnedTagKey("", name)));
    update({
      ...snapshot.preferences,
      pinnedTags: exists
        ? snapshot.preferences.pinnedTags.filter(item =>
            normalizeTag(item.name) !== key || (item.sourceId !== scope && item.sourceId !== ""))
        : [{ name, sourceId: scope }, ...snapshot.preferences.pinnedTags],
    });
  },
  setPaused(paused: boolean) { if (typeof paused === "boolean") update({ ...snapshot.preferences, paused }); },
  setHideUntagged(hideUntagged: boolean) { if (typeof hideUntagged === "boolean") update({ ...snapshot.preferences, hideUntagged }); },
  clearBlockedTags() { update({ ...snapshot.preferences, blockedTags: [] }); },
  isTagBlocked(tag: string) { return tagIndex(snapshot.preferences).has(normalizeTag(tag)); },
  isTagPinned(tag: string, sourceId = "") {
    const set = pinnedSet(snapshot.preferences);
    return set.has(pinnedTagKey(sourceId.trim(), tag))
      || (sourceId.trim() !== "" && set.has(pinnedTagKey("", tag)));
  },
  blockReason(tags: readonly string[] | undefined) { return blockReason(tags, snapshot.preferences); },
};

type ContentPreferencesHookValue = Snapshot & typeof actions;
let combinedSnapshot: ContentPreferencesHookValue = { ...snapshot, ...actions };
const getCombinedSnapshot = () => combinedSnapshot;

export function mergeContentPreferences(
  incoming: (Partial<Omit<ContentPreferences, "pinnedTags">> & { pinnedTags?: readonly (string | PinnedTag)[] }) | null | undefined,
  options?: { overwriteBooleans?: boolean },
): void {
  if (!incoming || typeof incoming !== "object") return;
  const cur = snapshot.preferences;
  const merged = mergeContentTagLists(cur, incoming);
  update({
    ...merged,
    // Local pins keep their source scope; incoming bare names (LAN wire
    // format stays string[] for peer compatibility) land as legacy unscoped.
    pinnedTags: pinnedTagList([...cur.pinnedTags, ...(Array.isArray(incoming.pinnedTags) ? incoming.pinnedTags : [])]),
    paused: options?.overwriteBooleans === true && typeof incoming.paused === "boolean" ? incoming.paused : cur.paused,
    hideUntagged:
      options?.overwriteBooleans === true && typeof incoming.hideUntagged === "boolean"
        ? incoming.hideUntagged
        : cur.hideUntagged,
  });
}

/** A single stable external snapshot keeps settings, cards and the player in sync. */
export function useContentPreferences(): ContentPreferencesHookValue {
  return useSyncExternalStore(subscribe, getCombinedSnapshot, getCombinedSnapshot);
}
