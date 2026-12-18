import { api } from "../../shared/api/api";
import type { Paged, UserProfile, VideoCard } from "../../shared/api/types";

export const CREATOR_FETCH_CONCURRENCY = 4;

const USER_CACHE_TTL_MS = 60_000;
const MAX_PROFILE_ENTRIES = 48;
const MAX_STATS_ENTRIES = 32;
const MAX_VIDEOS_ENTRIES = 16;
const MAX_FOLLOWING_ENTRIES = 4;

type UserStats = Awaited<ReturnType<typeof api.userStats>>;

type CacheEntry<T> = {
  value: T;
  at: number;
};

let cacheEpoch = 0;

/**
 * Bounded TTL LRU + single-flight request deduplicator for creator and following views.
 */
class ScopedTtlCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly inFlight = new Map<string, Promise<T>>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor(maxEntries: number, ttlMs: number) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
  }

  peek(key: string): T | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (Date.now() - entry.at >= this.ttlMs) {
      this.entries.delete(key);
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  private write(key: string, value: T): void {
    this.entries.delete(key);
    this.entries.set(key, { value, at: Date.now() });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  invalidate(key: string): void {
    this.entries.delete(key);
    this.inFlight.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
  }

  fetch(key: string, loader: () => Promise<T>, force = false): Promise<T> {
    if (!force) {
      const hit = this.peek(key);
      if (hit !== null) return Promise.resolve(hit);
      const pending = this.inFlight.get(key);
      if (pending) return pending;
    }
    const epoch = cacheEpoch;
    const req = loader()
      .then((res) => {
        if (epoch === cacheEpoch && res !== null && res !== undefined) {
          this.write(key, res);
        }
        return res;
      })
      .finally(() => {
        if (this.inFlight.get(key) === req) {
          this.inFlight.delete(key);
        }
      });
    this.inFlight.set(key, req);
    return req;
  }
}

const profileCache = new ScopedTtlCache<UserProfile>(MAX_PROFILE_ENTRIES, USER_CACHE_TTL_MS);
const statsCache = new ScopedTtlCache<UserStats>(MAX_STATS_ENTRIES, USER_CACHE_TTL_MS);
const videosPage1Cache = new ScopedTtlCache<Paged<VideoCard>>(MAX_VIDEOS_ENTRIES, USER_CACHE_TTL_MS);
const followingPage1Cache = new ScopedTtlCache<Paged<VideoCard>>(MAX_FOLLOWING_ENTRIES, USER_CACHE_TTL_MS);

/** Build the cache scope key isolating creator/following responses by source revision, account, and line epoch. */
export function buildUserCacheScope(sourceRev: string, accountScope: string, lineEpoch: number): string {
  return `${sourceRev}:${accountScope}:${lineEpoch}`;
}

/** Clear all in-memory user/following caches and bump epoch so in-flight responses from prior proxy/line epochs do not write back. */
export function clearUserCaches(): void {
  cacheEpoch += 1;
  profileCache.clear();
  statsCache.clear();
  videosPage1Cache.clear();
  followingPage1Cache.clear();
}

if (typeof window !== "undefined") {
  window.addEventListener("hg:proxy-changed", clearUserCaches);
}

/** Synchronously read a fresh cached creator profile for immediate UI hydration without a request. */
export function peekCachedUserProfile(scope: string, id: number): UserProfile | null {
  return profileCache.peek(`${scope}:${id}`);
}

/** Synchronously read fresh cached creator statistics for immediate UI hydration without a request. */
export function peekCachedUserStats(scope: string, id: number): UserStats | null {
  return statsCache.peek(`${scope}:${id}`);
}

/** Drop a creator's cached statistics entry (e.g. after follow/unfollow changes follower counts). */
export function invalidateUserStatsCache(scope: string, id: number): void {
  statsCache.invalidate(`${scope}:${id}`);
}

/** Fetch creator profile using a 60s scoped LRU cache and single-flight deduplication. */
export function fetchCachedUserProfile(scope: string, id: number, force = false): Promise<UserProfile> {
  return profileCache.fetch(`${scope}:${id}`, () => api.user(id), force);
}

/** Fetch creator statistics using a 60s scoped LRU cache and single-flight deduplication. */
export function fetchCachedUserStats(scope: string, id: number, force = false): Promise<UserStats> {
  return statsCache.fetch(`${scope}:${id}`, () => api.userStats(id), force);
}

/** Fetch page 1 of a creator's works using a 60s scoped LRU cache and single-flight deduplication; each server sort key caches separately. */
export function fetchCachedUserVideosPage1(scope: string, id: number, force = false, sort?: string): Promise<Paged<VideoCard>> {
  return videosPage1Cache.fetch(`${scope}:${id}:${sort ?? ""}`, () => api.userVideos(id, 1, 20, sort), force);
}

/** Fetch page 1 of the following feed using a 60s scoped LRU cache and single-flight deduplication. */
export function fetchCachedFollowingPage1(scope: string, force = false): Promise<Paged<VideoCard>> {
  return followingPage1Cache.fetch(scope, () => api.following(1, 20), force);
}
