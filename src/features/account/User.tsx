import { Button, Surface } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, catalogSortDefaultKey, fmt } from "../../shared/api/api";
import type { Paged, UserProfile, VideoCard } from "../../shared/api/types";
import { useAccount, useAccountScope, useNavigationActions, useSourceState, useToast } from "../../shared/model/store";
import { useContentPreferences } from "../../shared/model/contentPreferences";
import { usePaginatedList } from "../../shared/lib/usePaginatedList";
import { useAutoLoadMore } from "../../shared/lib/useAutoLoadMore";
import { Masonry } from "../../shared/ui/cards";
import { VideoSortMenu, type ServerSortOption } from "../../shared/ui/VideoSortMenu";
import { resolveCatalogSortTab, sortVideosByMetric, type VideoSortDirection, type VideoSortMetric } from "../../shared/model/videoSort";
import { WorkStatusMenu, type WorkStatus } from "./WorkStatusMenu";
import { InplaceSearch, useInplaceSearchShortcut } from "../search/InplaceSearch";
import { Avatar, Empty, PosterGridSkeleton } from "../../shared/ui/ui";
import { ErrorRecoveryActions } from "../../shared/ui/ErrorRecoveryActions";
import { HorizontalShelf } from "../../shared/ui/HorizontalShelf";
import { ScrollEdgeButtons } from "../../shared/ui/ScrollEdgeButtons";
import { IBack, IChevronDown, IGrid, IHeart, ISearch, IUser } from "../../shared/ui/icons";
import { formatI18nList, tr, useLocale } from "../../shared/i18n";
import {
  CREATOR_FETCH_CONCURRENCY,
  buildUserCacheScope,
  fetchCachedFollowingPage1,
  fetchCachedUserProfile,
  fetchCachedUserStats,
  fetchCachedUserVideosPage1,
  invalidateUserStatsCache,
  peekCachedUserProfile,
  peekCachedUserStats,
} from "./userCache";

/** Keep pagination local to the scrolling page and reject responses from an old account/author. */
function useUserVideos(enabled: boolean, resetKey: string | number, request: (page: number) => Promise<Paged<VideoCard>>) {
  const { preferences, blockReason } = useContentPreferences();
  const filtering = !preferences.paused && (preferences.blockedTags.length > 0 || preferences.hideUntagged);
  return usePaginatedList<VideoCard>({
    enabled,
    filtering,
    isVisible: (item) => !blockReason(item.tags),
    resetKey,
    rootMargin: "200px",
    getId: (item) => item.id,
    request,
  });
}

type VideoState = ReturnType<typeof useUserVideos>;
function PaginationFeedback({ state }: { state: VideoState }) {
  if (!state.items.length) return null;
  return <>
    {state.err && <div role="status" className="mt-3 rounded-(--r-md) bg-s2 p-3 text-[13px]">
      <p className="font-semibold">{tr("account.failedToLoadMore")}</p><p className="mt-1 break-words text-mut">{state.err}</p>
      <Button onClick={() => void state.loadMore()} className="mt-2 px-4 text-primary">{tr("common.retry")}</Button>
    </div>}
    {state.loading ? <div className="flex justify-center py-3"><Loader label={tr("account.loadMoreWorks")} /></div>
      : !state.err && state.hasMore && state.autoLoadPaused ? <Button variant="secondary" onClick={() => void state.loadMore()} className="mt-3 w-full text-[13px]">{tr("common.loadMore")}</Button>
      : !state.err && !state.hasMore && <p className="py-3 text-center text-[12px] text-mut">{tr("account.allWorksShown")}</p>}
    <div ref={state.sentinel} className="h-8" aria-hidden="true" />
  </>;
}
const countLabel = ({ items, total }: VideoState) => tr("account.loadedTitles", items.length, total === null ? "" : ` / ${total}`);
const USER_METRIC_PAGE_SIZE = 100;
const USER_METRIC_MAX_PAGES = 30;
const sourceRevision = (activeSource: ReturnType<typeof useSourceState>["activeSource"]): string =>
  activeSource ? `${activeSource.id}@${activeSource.version}@${activeSource.installedAt}` : "";

export function FollowingPage({ onBack, wide }: { onBack: () => void; wide: boolean }) {
  const { accountScope } = useAccountScope();
  const { lineEpoch, activeSource } = useSourceState();
  return <FollowingContent key={`${sourceRevision(activeSource)}:${accountScope}:${lineEpoch}`} onBack={onBack} wide={wide} />;
}

function FollowingContent({ onBack, wide }: { onBack: () => void; wide: boolean }) {
  const { push, setTab } = useNavigationActions();
  const { user, follows, setLoginOpen, accountScope } = useAccount();
  const { capabilities, lineEpoch, activeSource } = useSourceState();
  const cacheScope = buildUserCacheScope(sourceRevision(activeSource), accountScope, lineEpoch);
  const followSlice = follows.slice(0, 24);
  const followKey = followSlice.join(",");
  const [searching, setSearching] = useState(false);
  const [creators, setCreators] = useState<Record<number, UserProfile>>(() => {
    if (!user || !followSlice.length) return {};
    const initial: Record<number, UserProfile> = {};
    for (const uid of followSlice) {
      const hit = peekCachedUserProfile(cacheScope, uid);
      if (hit) initial[uid] = hit;
    }
    return initial;
  });
  const creatorsRef = useRef(creators);
  creatorsRef.current = creators;
  const forceFollowingRef = useRef(false);
  // Identity belongs in the dependency list: switching accounts discards the previous feed.
  const request = useCallback((page: number) => {
    if (page === 1) {
      const force = forceFollowingRef.current;
      forceFollowingRef.current = false;
      return fetchCachedFollowingPage1(cacheScope, force);
    }
    return api.following(page, 20);
  }, [cacheScope]);
  const state = useUserVideos(!!user, cacheScope, request);
  const retryFollowing = useCallback(() => {
    forceFollowingRef.current = true;
    void state.loadMore(true);
  }, [state.loadMore]);

  useEffect(() => {
    if (!user || !followSlice.length) return;
    let alive = true;
    const cached: Record<number, UserProfile> = {};
    const missing: number[] = [];
    for (const uid of followSlice) {
      if (creatorsRef.current[uid]) continue;
      const hit = peekCachedUserProfile(cacheScope, uid);
      if (hit) cached[uid] = hit;
      else missing.push(uid);
    }
    if (Object.keys(cached).length) setCreators(prev => ({ ...prev, ...cached }));
    if (!missing.length) return;
    void (async () => {
      for (let start = 0; start < missing.length; start += CREATOR_FETCH_CONCURRENCY) {
        if (!alive) return;
        const chunk = missing.slice(start, start + CREATOR_FETCH_CONCURRENCY);
        const results = await Promise.allSettled(chunk.map(uid => fetchCachedUserProfile(cacheScope, uid)));
        if (!alive) return;
        const loaded: Record<number, UserProfile> = {};
        results.forEach((r, idx) => {
          if (r.status === "fulfilled" && r.value) loaded[chunk[idx]] = r.value;
        });
        if (Object.keys(loaded).length) setCreators(prev => ({ ...prev, ...loaded }));
      }
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheScope, user?.id, followKey]);

  useInplaceSearchShortcut(capabilities.search && !searching, () => setSearching(true), state.scroller);

  return <div className="ios-page absolute inset-0 bg-bg flex flex-col">
    <div className="ios-subpage-header shrink-0" style={{ paddingTop: "var(--sat, 0px)" }}>
      <div className="ios-subpage-bar">
        <Button aria-label={tr("common.back")} onClick={onBack} className="ios-nav-btn"><IBack size={20} /></Button>
        <span className="w-9 h-9 rounded-[12px] bg-pc text-on-pc flex items-center justify-center shrink-0"><IHeart size={18} /></span>
        <div className="min-w-0 flex-1">
          <h1 className="text-[17px] font-bold text-on leading-tight">{tr("account.following")}</h1>
          {user && <p className="text-[12px] text-mut leading-tight mt-0.5" role="status">{follows.length > 0 ? tr("account.followingWithValue", follows.length) : ""}{countLabel(state)}</p>}
        </div>
        {capabilities.search && <Button onClick={() => setSearching(true)} aria-label={tr("common.search")} className="ios-nav-btn"><ISearch size={18} /></Button>}
      </div>
    </div>
    <div ref={state.scroller} className="flex-1 scroll-y pt-3.5 pb-8">
      {!user ? <Empty icon={<IUser size={26} />} title={tr("account.signInToViewYourFollowing")} action={tr("account.signIn")} onAction={() => setLoginOpen(true)} /> : <>
        {followSlice.length > 0 && (
          <Surface role="region" aria-label={tr("account.followedCreators")} className="mb-4 rounded-(--r-md) bg-s1 p-3.5 a-rise">
            <div className="flex items-center justify-between mb-2.5">
              <h2 className="text-[13px] font-semibold text-on/90">{tr("account.followedCreators")}</h2>
              <span className="text-[12px] text-mut">{tr("account.creators", follows.length)}</span>
            </div>
            <HorizontalShelf bleed={false} label={tr("account.followedCreators")} itemCount={followSlice.length} railClassName="gap-3">
              {followSlice.map(uid => {
                const info = creators[uid];
                const label = info?.nickname || tr("account.user", uid);
                return (
                  <Button key={uid} onClick={() => push({ kind: "user", id: uid, name: info?.nickname })}
                    className="w-[68px] shrink-0 flex flex-col items-center gap-1.5 snap-start pressable"
                    aria-label={tr("account.openSProfile", label)}>
                    <Avatar size={48} name={label} hue={(uid * 47) % 360} ring />
                    <span className="w-full text-[12px] text-on/85 text-center truncate">{label}</span>
                  </Button>
                );
              })}
            </HorizontalShelf>
          </Surface>
        )}
        {state.loading && !state.items.length ? <PosterGridSkeleton count={wide ? 10 : 6} wide={wide} />
          : state.err && !state.items.length ? (
            <Empty icon={<IGrid size={26} />} title={tr("account.failedToLoadFollowingFeed")} sub={state.err} action={tr("common.retry")} onAction={retryFollowing}>
              <ErrorRecoveryActions variant="surface" error={state.err} onRetry={retryFollowing} className="mt-3" />
            </Empty>
          )
          : state.items.length ? <>
            {followSlice.length > 0 && <h2 className="mb-2.5 text-[14px] font-bold text-on">{tr("account.latestUpdates")}</h2>}
            <Masonry videos={state.items} scopeKey={`following:${accountScope}`} wide={wide} onOpen={(video, visible) => push({ kind: "feed", videoIds: visible.map(item => item.id), index: visible.findIndex(item => item.id === video.id), title: tr("account.following") })} />
          </>
          : follows.length > 0 ? <Empty icon={<IGrid size={26} />} title={tr("account.followedCreatorsHaventPostedNewContent")} sub={tr("account.tapAnAvatarAboveToView")} action={tr("account.browseCategories")} onAction={() => setTab("category")} />
          : <Empty icon={<IGrid size={26} />} title={tr("account.noFollowedCreatorsYet")} sub={tr("account.discoverWorksInCategoriesAndFollow")} action={tr("account.browseCategories")} onAction={() => setTab("category")} />}
        <PaginationFeedback state={state} />
      </>}
    </div>
    <ScrollEdgeButtons target={state.scroller} inset="page" active={!searching} />
    {searching && capabilities.search && <InplaceSearch kind="video" wide={wide} onClose={() => setSearching(false)} onOpenVideo={(v, list, kw) => push({ kind: "feed", videoIds: list.map(x => x.id), index: list.findIndex(x => x.id === v.id), title: kw ? tr("common.searchWithValue", kw) : tr("common.search") })} />}
  </div>;
}

export function UserPage({ id, name, onBack, wide }: { id: number; name?: string; onBack: () => void; wide: boolean }) {
  const { accountScope } = useAccountScope();
  const { lineEpoch, activeSource } = useSourceState();
  return <UserContent key={`${sourceRevision(activeSource)}:${accountScope}:${lineEpoch}:${id}`} id={id} name={name} onBack={onBack} wide={wide} />;
}

function UserContent({ id, name, onBack, wide }: { id: number; name?: string; onBack: () => void; wide: boolean }) {
  const locale = useLocale();
  const { push } = useNavigationActions();
  const toast = useToast();
  const { followSet, setFollowing, toggleFollowLocal, actionPending, accountScope, user, setLoginOpen } = useAccount();
  const { capabilities, accountFeatures, lineEpoch, activeSource } = useSourceState();
  const cacheScope = buildUserCacheScope(sourceRevision(activeSource), accountScope, lineEpoch);
  const [searching, setSearching] = useState(false);
  const [profile, setProfile] = useState<UserProfile | null>(() => peekCachedUserProfile(cacheScope, id));
  const [stats, setStats] = useState<Awaited<ReturnType<typeof api.userStats>> | null>(() => peekCachedUserStats(cacheScope, id));
  const [infoError, setInfoError] = useState("");
  const [infoLoading, setInfoLoading] = useState(() => !(profile && stats));
  const [infoReload, setInfoReload] = useState(0);
  const [followBusy, setFollowBusy] = useState(false);
  const [followError, setFollowError] = useState("");
  const followPending = useRef(false);
  const context = useRef({ id, accountScope });
  context.current = { id, accountScope };
  const mounted = useRef(false);
  const followVersion = useRef(0);
  const forceWorksRef = useRef(false);
  // Server list sorts (catalog.sorts): when the source declares them, the
  // profile offers them next to the local metric menu (TagPage pattern).
  const listSorts = useMemo<ServerSortOption[]>(
    () => (activeSource?.catalog?.sorts ?? []).map((sort) => resolveCatalogSortTab(sort, tr)).filter((tab) => tab.key),
    [activeSource?.catalog?.sorts, locale],
  );
  const hasListSorts = listSorts.length > 0;
  const defaultOrderSort = hasListSorts ? catalogSortDefaultKey(activeSource?.catalog?.sorts) : "";
  const [orderSort, setOrderSort] = useState(defaultOrderSort);
  // A choice from another source or a removed sort key falls back to the default.
  const effectiveOrderSort = listSorts.some((option) => option.key === orderSort) ? orderSort : defaultOrderSort;
  const serverSort = hasListSorts && effectiveOrderSort ? effectiveOrderSort : undefined;
  const request = useCallback((page: number) => {
    if (page === 1) {
      const force = forceWorksRef.current;
      forceWorksRef.current = false;
      return fetchCachedUserVideosPage1(cacheScope, id, force, serverSort);
    }
    return api.userVideos(id, page, 20, serverSort);
  }, [cacheScope, id, serverSort]);
  const state = useUserVideos(true, `${cacheScope}:${id}:${serverSort ?? ""}`, request);
  const forceReloadWorks = useCallback(() => {
    forceWorksRef.current = true;
    void state.loadMore(true);
  }, [state.loadMore]);
  const [metricSort, setMetricSort] = useState<VideoSortMetric>("default");
  const [metricDirection, setMetricDirection] = useState<VideoSortDirection>("desc");
  const [workStatus, setWorkStatus] = useState<WorkStatus>("all");
  const [metricItems, setMetricItems] = useState<VideoCard[] | null>(null);
  const [metricVisible, setMetricVisible] = useState(20);
  const metricSentinel = useRef<HTMLDivElement>(null);
  const [metricLoading, setMetricLoading] = useState(false);
  const [metricError, setMetricError] = useState("");
  const metricLoaded = useRef(false);
  const metricLoadingRef = useRef(false);
  const metricSequence = useRef(0);

  const loadAllWorks = useCallback(async (sortOverride?: string) => {
    if (metricLoaded.current || metricLoadingRef.current) return;
    const sort = sortOverride ?? serverSort;
    metricLoadingRef.current = true;
    const token = ++metricSequence.current;
    setMetricLoading(true);
    setMetricError("");
    let all: VideoCard[] = [];
    try {
      const first = await api.userVideos(id, 1, USER_METRIC_PAGE_SIZE, sort);
      if (metricSequence.current !== token) return;
      const pages = Math.max(1, first?.pagination?.pages || 1);
      const requested = Math.min(pages, USER_METRIC_MAX_PAGES);
      all = first?.items ?? [];
      for (let start = 2; start <= requested; start += 4) {
        const batch: Promise<Awaited<ReturnType<typeof api.userVideos>>>[] = [];
        for (let page = start; page < Math.min(start + 4, requested + 1); page += 1) {
          batch.push(api.userVideos(id, page, USER_METRIC_PAGE_SIZE, sort));
        }
        const results = await Promise.all(batch);
        if (metricSequence.current !== token) return;
        for (const result of results) all.push(...(result?.items ?? []));
      }
      if (metricSequence.current !== token) return;
      const seen = new Set<number>();
      const unique = all.filter(item => !seen.has(item.id) && !!seen.add(item.id));
      setMetricItems(unique);
      metricLoaded.current = true;
    } catch (error) {
      if (metricSequence.current === token) {
        setMetricError(error instanceof Error ? error.message : tr("account.failedToLoadWorks"));
      }
    } finally {
      if (metricSequence.current === token) {
        metricLoadingRef.current = false;
        setMetricLoading(false);
      }
    }
  }, [id, serverSort]);

  useEffect(() => () => { metricSequence.current++; }, []);

  useEffect(() => {
    mounted.current = true;
    followVersion.current++; followPending.current = false;
    setFollowBusy(false); setFollowError("");
    return () => { mounted.current = false; followVersion.current++; };
  }, [id, accountScope]);
  useEffect(() => {
    const force = infoReload > 0;
    if (!force) {
      const cachedProfile = peekCachedUserProfile(cacheScope, id);
      const cachedStats = peekCachedUserStats(cacheScope, id);
      if (cachedProfile && cachedStats) {
        setProfile(cachedProfile);
        setStats(cachedStats);
        setInfoError("");
        setInfoLoading(false);
        return;
      }
      setProfile(cachedProfile);
      setStats(cachedStats);
    }
    let alive = true;
    setInfoLoading(true); setInfoError("");
    Promise.allSettled([
      fetchCachedUserProfile(cacheScope, id, force),
      fetchCachedUserStats(cacheScope, id, force),
    ]).then(([profileResult, statsResult]) => {
      if (!alive) return;
      if (profileResult.status === "fulfilled") setProfile(profileResult.value);
      if (statsResult.status === "fulfilled") setStats(statsResult.value);
      const failures = [profileResult, statsResult].filter(result => result.status === "rejected") as PromiseRejectedResult[];
      if (failures.length) setInfoError(formatI18nList(failures.map(result => result.reason instanceof Error ? result.reason.message : tr("account.failedToLoadProfile")).filter((value, index, all) => all.indexOf(value) === index)));
      setInfoLoading(false);
    });
    return () => { alive = false; };
  }, [cacheScope, id, infoReload]);

  const allWorksLoaded = metricItems !== null;
  const statusCounts = useMemo(() => metricItems ? {
    ongoing: metricItems.filter(video => !video.is_finished).length,
    finished: metricItems.filter(video => video.is_finished).length,
  } : null, [metricItems]);
  const baseWorks = allWorksLoaded ? metricItems : state.items;
  const statusWorks = useMemo(
    () => workStatus === "all" ? baseWorks : baseWorks.filter(video => workStatus === "finished" ? video.is_finished : !video.is_finished),
    [baseWorks, workStatus],
  );
  const works = useMemo(
    () => metricSort === "default" ? statusWorks : sortVideosByMetric(statusWorks, metricSort, metricDirection),
    [metricSort, metricDirection, statusWorks],
  );
  const visibleWorks = useMemo(
    () => allWorksLoaded ? works.slice(0, metricVisible) : works,
    [allWorksLoaded, works, metricVisible],
  );
  const needsAllWorks = metricSort !== "default" || workStatus !== "all";
  const worksLoading = needsAllWorks ? metricLoading : state.loading;
  const worksError = needsAllWorks ? metricError : state.err;
  const worksInitialLoading = (worksLoading && !baseWorks.length) || (!allWorksLoaded && state.page === 0 && !worksError);
  const worksTotal = state.total ?? metricItems?.length ?? state.items.length;
  useAutoLoadMore({
    scrollRef: state.scroller,
    sentinelRef: metricSentinel,
    enabled: allWorksLoaded && !metricLoading && !metricError && metricVisible < works.length,
    watchKey: `${works.length}:${metricSort}:${metricDirection}:${workStatus}:${metricVisible}`,
    onLoadMore: () => setMetricVisible(count => Math.min(count + 20, works.length)),
    rootMargin: "300px",
  });
  const changeMetricSort = (value: VideoSortMetric, direction: VideoSortDirection = "desc") => {
    if (value === metricSort && direction === metricDirection) return;
    if (state.scroller.current) state.scroller.current.scrollTop = 0;
    setMetricVisible(20);
    setMetricSort(value);
    setMetricDirection(direction);
    if (value !== "default" && !metricLoaded.current) void loadAllWorks();
  };
  const changeWorkStatus = (value: WorkStatus) => {
    if (value === workStatus) return;
    if (state.scroller.current) state.scroller.current.scrollTop = 0;
    setMetricVisible(20);
    setWorkStatus(value);
    if (value !== "all" && !metricLoaded.current) void loadAllWorks();
  };
  const changeOrderSort = (value: string) => {
    if (value === effectiveOrderSort) return;
    if (state.scroller.current) state.scroller.current.scrollTop = 0;
    setOrderSort(value);
    setMetricVisible(20);
    // The full-list snapshot was fetched in the old server order; drop it and
    // fall back to the server order (the local metric menu stays available).
    metricSequence.current++;
    metricLoadingRef.current = false;
    metricLoaded.current = false;
    setMetricItems(null);
    setMetricLoading(false);
    setMetricError("");
    if (metricSort !== "default") {
      setMetricSort("default");
      setMetricDirection("desc");
    }
    // The paginated list reloads from page 1 via its reset key; a status
    // filter still needs the full list, refetched in the new server order.
    if (workStatus !== "all") void loadAllWorks(value);
  };

  const isOwnProfile = user?.id === id;
  const canFollow = !isOwnProfile && (!capabilities.account || accountFeatures.following);
  const following = followSet.has(id);
  const onFollow = async () => {
    if (!canFollow || followPending.current || actionPending(`follow:${id}`)) return;
    if (!user) {
      const on = toggleFollowLocal(id);
      toast(on ? tr("common.followed", profile?.nickname || name || "") : tr("account.unfollowed"), on ? "ok" : "info", "playback-hint");
      return;
    }
    const version = ++followVersion.current;
    const on = !following;
    followPending.current = true; setFollowBusy(true); setFollowError("");
    const current = () => mounted.current && followVersion.current === version && context.current.id === id && context.current.accountScope === accountScope;
    try {
      await setFollowing(id, on);
      invalidateUserStatsCache(cacheScope, id);
      if (!current()) return;
      toast(on ? tr("common.followed", profile?.nickname || name || "") : tr("account.unfollowed"), on ? "ok" : "info", "playback-hint");
    } catch (error) {
      if (current()) setFollowError(error instanceof Error ? error.message : tr("account.actionFailedPleaseRetry"));
    } finally {
      if (current()) { followPending.current = false; setFollowBusy(false); }
    }
  };
  const stat = (value: number | undefined) => value === undefined ? "—" : fmt(value);
  useInplaceSearchShortcut(capabilities.search && !searching, () => setSearching(true), state.scroller);

  return <div className="ios-page absolute inset-0 bg-bg flex flex-col">
    <div className="ios-subpage-header shrink-0" style={{ paddingTop: "var(--sat, 0px)" }}>
      <div className="ios-subpage-bar">
        <Button aria-label={tr("common.back")} onClick={onBack} className="ios-nav-btn"><IBack size={20} /></Button>
        <span aria-hidden="true" className="w-9 h-9 rounded-[12px] bg-pc text-on-pc flex items-center justify-center shrink-0"><IUser size={18} /></span>
        <div className="flex-1 min-w-0">
          <h1 className="text-[17px] font-bold text-on leading-tight truncate">{profile?.nickname || name || tr("account.userProfile")}</h1>
          <div role="status" data-user-loaded-count className="text-[12px] text-mut leading-tight mt-0.5 tabular-nums">
            {worksInitialLoading ? tr("common.loading")
              : worksError && !baseWorks.length ? tr("common.loadFailed")
                : tr("account.loadedTitles", works.length, "")}
          </div>
        </div>
        {capabilities.search && <Button onClick={() => setSearching(true)} aria-label={tr("common.search")} className="ios-nav-btn"><ISearch size={18} /></Button>}
      </div>
    </div>
    <div ref={state.scroller} className="flex-1 scroll-y pt-3.5 pb-8">
      <Surface className="rounded-(--r-lg) bg-s1 p-4 elev-1 a-rise">
        <div className="flex items-center gap-3.5">
          <Avatar size={56} name={profile?.nickname || name || "U"} hue={220} ring />
          <div className="flex-1 min-w-0">
            <p className="text-[16px] font-bold text-on break-words">{profile?.nickname || name || (infoLoading ? tr("account.loadingProfile") : tr("account.userProfileUnavailable"))}</p>
            {profile?.username && <p className="text-[12px] text-mut mt-0.5 flex flex-wrap items-center gap-x-1.5"><span className="truncate max-w-full">@{profile.username}</span><span className="whitespace-nowrap">· ID {id}</span></p>}
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-mut tabular-nums" aria-busy={infoLoading}>
            <span className="whitespace-nowrap">{tr("account.works")}{" "}<b className="text-on font-semibold">{stat(stats?.video_count)}</b></span>
            <span className="whitespace-nowrap">{tr("account.followers")}{" "}<b className="text-on font-semibold">{stat(stats?.followers)}</b></span>
            <span className="whitespace-nowrap">{tr("account.likes")}{" "}<b className="text-on font-semibold">{stat(stats?.like_count)}</b></span>
          </div>
          {canFollow && <Button onClick={() => void onFollow()} disabled={followBusy || actionPending(`follow:${id}`)} aria-busy={followBusy || actionPending(`follow:${id}`)} aria-pressed={following}
            className={`min-h-11 px-3.5 rounded-full text-[13px] font-semibold shrink-0 ${following ? "bg-s3 text-mut" : "bg-primary text-on-primary"}`}>
            {followBusy || actionPending(`follow:${id}`) ? tr("account.processing") : following ? tr("account.following2") : tr("account.plusFollow")}
          </Button>}
        </div>
        {followError && <p role="alert" className="mt-3 text-[13px] text-danger break-words">{tr("account.followStatusUnchangedPleaseTryAgain", followError)}</p>}
      </Surface>
      {infoError && <div role="status" className="mt-3 rounded-(--r-md) bg-s2 p-3 text-[13px]">
        <p className="font-semibold">{tr("account.profileDataIncomplete")}</p><p className="mt-1 text-mut break-words">{infoError}</p>
        <Button disabled={infoLoading} onClick={() => setInfoReload(value => value + 1)} className="mt-2 px-3 text-primary">{tr("account.retryProfile")}</Button>
      </div>}
      {profile?.sign && <details className="group mt-3 text-[13px] text-mut"><summary className="cursor-pointer min-h-11 flex items-center gap-2 text-on">{tr("account.creatorBio")}<IChevronDown size={16} className="group-open:rotate-180" /></summary><p className="select-text leading-relaxed whitespace-pre-wrap break-words">{profile.sign}</p></details>}
      <div className="mt-4 mb-2.5 flex items-center gap-2">
        <WorkStatusMenu total={worksTotal} status={workStatus} counts={statusCounts} onChange={changeWorkStatus} />
        {hasListSorts && (
          <VideoSortMenu className="ml-auto" value="default" direction="desc" onChange={() => {}}
            serverOptions={listSorts} serverValue={effectiveOrderSort} onServerChange={changeOrderSort} />
        )}
        <VideoSortMenu className={hasListSorts ? "" : "ml-auto"} value={metricSort} direction={metricDirection} onChange={changeMetricSort} />
      </div>
      {worksLoading && !works.length ? <PosterGridSkeleton count={wide ? 10 : 6} wide={wide} />
        : worksError && !works.length ? (
          <Empty icon={<IGrid size={26} />} title={tr("account.failedToLoadWorks")} sub={worksError} action={tr("common.retry")} onAction={() => void (needsAllWorks ? loadAllWorks() : forceReloadWorks())}>
            <ErrorRecoveryActions variant="surface" error={worksError} onRetry={() => void (needsAllWorks ? loadAllWorks() : forceReloadWorks())} className="mt-3" />
          </Empty>
        )
        : visibleWorks.length ? <Masonry videos={visibleWorks} scopeKey={`user-works:${id}:${metricSort}:${metricDirection}:${workStatus}${hasListSorts ? `:${effectiveOrderSort}` : ""}`} wide={wide} onOpen={(v, visible) => push({ kind: "feed", videoIds: visible.map(x => x.id), index: visible.findIndex(x => x.id === v.id), title: profile?.nickname || name || tr("account.userWorks") })} />
        : <Empty icon={<IGrid size={26} />} title={tr("account.noWorksYet")}
          action={workStatus !== "all" ? tr("common.clearFilter") : tr("common.refresh")}
          onAction={() => {
            if (workStatus !== "all") changeWorkStatus("all");
            else { setInfoReload(value => value + 1); forceReloadWorks(); }
          }} />}
      {!allWorksLoaded && !needsAllWorks ? (
        <PaginationFeedback state={state} />
      ) : (
        <>
          {allWorksLoaded && metricVisible < works.length && <div ref={metricSentinel} className="h-10" aria-hidden="true" />}
          {needsAllWorks && works.length > 0 && (
            <>
              {worksError && (
                <div role="alert" className="mt-3 rounded-(--r-md) bg-s2 p-3 text-[13px]">
                  <p className="font-semibold">{tr("account.failedToLoadWorks")}</p>
                  <p className="mt-1 break-words text-mut">{worksError}</p>
                  <Button disabled={metricLoading} onClick={() => void loadAllWorks()} className="mt-2 px-4 text-primary">
                    {tr("common.retry")}
                  </Button>
                </div>
              )}
              {metricLoading && <div className="flex justify-center py-3"><Loader label={tr("account.loadMoreWorks")} /></div>}
            </>
          )}
        </>
      )}
    </div>
    <ScrollEdgeButtons target={state.scroller} inset="page" active={!searching} />
    {searching && capabilities.search && <InplaceSearch kind="video" wide={wide} onClose={() => setSearching(false)} onOpenVideo={(v, list, kw) => push({ kind: "feed", videoIds: list.map(x => x.id), index: list.findIndex(x => x.id === v.id), title: kw ? tr("common.searchWithValue", kw) : tr("common.search") })} />}
  </div>;
}
