import { useSyncExternalStore } from "react";
import { tr } from "../i18n";
import { mergeContentTagLists } from "../lan/merge";

export type PinnedTag = { name: string; sourceId: string };
/** A pinned collection (topic). Scoped to its source: slugs collide across sources. */
export type PinnedTopic = { slug: string; title: string; cover?: string; video_count?: number; sourceId: string };
export type ContentPreferences = { blockedTags: string[]; pinnedTags: PinnedTag[]; pinnedTopics: PinnedTopic[]; paused: boolean; hideUntagged: boolean };
export const CONTENT_PREFERENCES_KEY = "hghubx_content_preferences_v1";
export const MAX_BLOCKED_TAGS = 200;
export const MAX_PINNED_TAGS = 24;
export const MAX_PINNED_TOPICS = 24;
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
const topicText = (value: unknown, max: number): string => typeof value === "string" ? value.trim().slice(0, max) : "";
export const pinnedTopicKey = (sourceId: string, slug: string): string => `${sourceId}\0${slug}`;
/** Normalizes pinned collections and caps each source independently at MAX_PINNED_TOPICS. */
export function pinnedTopicList(value: unknown): PinnedTopic[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>(), counts = new Map<string, number>(), result: PinnedTopic[] = [];
  for (const candidate of value) {
    if (!candidate || typeof candidate !== "object") continue;
    const data = candidate as Partial<PinnedTopic>;
    const slug = topicText(data.slug, 200), title = topicText(data.title, 200), sourceId = topicText(data.sourceId, 200);
    if (!slug || !title || !sourceId) continue;
    const key = pinnedTopicKey(sourceId, slug);
    if (seen.has(key) || (counts.get(sourceId) ?? 0) >= MAX_PINNED_TOPICS) continue;
    seen.add(key);
    counts.set(sourceId, (counts.get(sourceId) ?? 0) + 1);
    const cover = topicText(data.cover, 2048);
    const count = typeof data.video_count === "number" && Number.isFinite(data.video_count) && data.video_count >= 0
      ? Math.floor(data.video_count) : undefined;
    result.push({ slug, title, sourceId, ...(cover ? { cover } : {}), ...(count !== undefined ? { video_count: count } : {}) });
  }
  return result;
}
/** Pinned collections scoped to one sourceId. */
export function pinnedTopicsForSource(preferences: ContentPreferences, sourceId: string): PinnedTopic[] {
  if (!sourceId) return [];
  return preferences.pinnedTopics.filter(topic => topic.sourceId === sourceId);
}
function normalizePreferences(value: unknown): ContentPreferences {
  const data = value && typeof value === "object" ? value as Partial<ContentPreferences> : {};
  return {
    blockedTags: tagList(data.blockedTags),
    pinnedTags: pinnedTagList(data.pinnedTags),
    pinnedTopics: pinnedTopicList(data.pinnedTopics),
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

const pinnedTopicSets = new WeakMap<ContentPreferences, ReadonlySet<string>>();
function pinnedTopicSet(preferences: ContentPreferences): ReadonlySet<string> {
  let set = pinnedTopicSets.get(preferences);
  if (!set) {
    const next = new Set<string>();
    for (const topic of preferences.pinnedTopics) next.add(pinnedTopicKey(topic.sourceId, topic.slug));
    pinnedTopicSets.set(preferences, next);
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
  togglePinnedTopic(topic: PinnedTopic) {
    const [normalized] = pinnedTopicList([topic]);
    if (!normalized) return;
    const key = pinnedTopicKey(normalized.sourceId, normalized.slug);
    const exists = pinnedTopicSet(snapshot.preferences).has(key);
    update({
      ...snapshot.preferences,
      pinnedTopics: exists
        ? snapshot.preferences.pinnedTopics.filter(item => pinnedTopicKey(item.sourceId, item.slug) !== key)
        : [normalized, ...snapshot.preferences.pinnedTopics],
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
  isTopicPinned(sourceId: string, slug: string) { return pinnedTopicSet(snapshot.preferences).has(pinnedTopicKey(sourceId, slug)); },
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
    pinnedTopics: pinnedTopicList([...cur.pinnedTopics, ...(Array.isArray(incoming.pinnedTopics) ? incoming.pinnedTopics : [])]),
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
