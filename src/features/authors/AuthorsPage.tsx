import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { api, fmt, isMobile } from "../../shared/api/api";
import { useAccount, useNavigationActions, useSourceState } from "../../shared/model/store";
import { useAutoLoadMore } from "../../shared/lib/useAutoLoadMore";
import { Button, Surface } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { Empty } from "../../shared/ui/ui";
import { ErrorRecoveryActions } from "../../shared/ui/ErrorRecoveryActions";
import { LocalSearchInput } from "../../shared/ui/LocalSearchInput";
import { ScrollEdgeButtons } from "../../shared/ui/ScrollEdgeButtons";
import { IBack, IHeart, IHeartF, IRefresh, ISearch, IUserF } from "../../shared/ui/icons";
import { tr, useLocale } from "../../shared/i18n";
import { triggerHaptic } from "../../shared/lib/haptics";
import { InplaceSearch, useInplaceSearchShortcut } from "../search/InplaceSearch";
import { AuthorChip } from "./AuthorChip";
import { useAuthorFollow } from "./useAuthorFollow";
import { asAuthor, loadAuthors, MAX_FOLLOWED_AUTHORS, subscribeAuthors, type AuthorDirectory, type AuthorItem } from "./authorDirectory";

const AUTHORS_CHUNK_SIZE = 120;

export function AuthorsPage({ onBack, wide }: { onBack: () => void; wide: boolean }) {
  const locale = useLocale();
  const { push } = useNavigationActions();
  const { follows, followSet } = useAccount();
  const { lineEpoch, activeSource, sourceStateStatus, capabilities, accountFeatures } = useSourceState();
  const { busyId, toggleFollow } = useAuthorFollow();
  const [authors, setAuthors] = useState<AuthorItem[] | null>(null);
  const [total, setTotal] = useState(0);
  const [supported, setSupported] = useState(true);
  const [followedAuthors, setFollowedAuthors] = useState<AuthorItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [searching, setSearching] = useState(false);
  const [followEditing, setFollowEditing] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(AUTHORS_CHUNK_SIZE);
  const filterInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const requestSeqRef = useRef(0);
  const canAuthors = sourceStateStatus !== "ready" || capabilities.catalog.authors;
  const canFollow = !capabilities.account || accountFeatures.following;
  const sourceId = activeSource?.id ?? "default";
  const cacheKey = `${sourceId}:${lineEpoch}`;
  useEffect(() => { setFilterQuery(""); setFollowEditing(false); setVisibleCount(AUTHORS_CHUNK_SIZE); }, [cacheKey]);

  const accept = useCallback((directory: AuthorDirectory) => {
    setSupported(directory.supported);
    setAuthors(directory.items);
    setTotal(directory.total);
  }, []);

  const load = useCallback(async (force = false) => {
    const seq = ++requestSeqRef.current;
    if (!canAuthors) {
      setSupported(false);
      setAuthors([]);
      setTotal(0);
      setLoading(false);
      setError("");
      return;
    }
    setLoading(true); setError("");
    try {
      const directory = await loadAuthors(cacheKey, force);
      if (requestSeqRef.current !== seq) return;
      accept(directory);
    } catch (cause) {
      if (requestSeqRef.current !== seq) return;
      setError(cause instanceof Error ? cause.message : tr("authors.couldntLoadAuthorsTryAgain"));
    } finally {
      if (requestSeqRef.current === seq) setLoading(false);
    }
  }, [accept, cacheKey, canAuthors]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => () => { requestSeqRef.current += 1; }, []);
  useEffect(() => subscribeAuthors((directory, key) => {
    if (key === cacheKey) accept(directory);
  }), [accept, cacheKey]);

  const followedIds = follows.slice(0, MAX_FOLLOWED_AUTHORS);
  const followedKey = followedIds.join(",");
  useEffect(() => {
    if (!canAuthors || !canFollow || !supported) { setFollowedAuthors([]); return; }
    const ids = followedKey ? followedKey.split(",").map(Number) : [];
    if (!ids.length) { setFollowedAuthors([]); return; }
    let alive = true;
    const idSet = new Set(ids);
    const known = (authors ?? []).filter(author => idSet.has(author.id));
    const knownIds = new Set(known.map(author => author.id));
    const missing = ids.filter(id => !knownIds.has(id));
    const finish = (loaded: AuthorItem[]) => {
      if (!alive) return;
      const byId = new Map([...known, ...loaded].map(author => [author.id, author]));
      setFollowedAuthors(ids.map(id => byId.get(id) ?? { id, name: tr("account.user", id), followers: 0 }));
    };
    if (!missing.length) { finish([]); return; }
    Promise.all(missing.map(async id => {
      try {
        const author = asAuthor(await api.user(id));
        if (!author || author.followersKnown) return author;
        const stats = await api.userStats(id);
        const followers = Number(stats?.followers);
        return Number.isFinite(followers) && followers >= 0
          ? { ...author, followers: Math.floor(followers), followersKnown: true }
          : author;
      } catch {
        return null;
      }
    })).then(results => finish(results.filter((author): author is AuthorItem => !!author)));
    return () => { alive = false; };
  }, [authors, canAuthors, followedKey, supported]);

  const openAuthor = useCallback((author: AuthorItem) => {
    push({ kind: "user", id: author.id, name: author.name });
  }, [push]);
  const renderAuthorChip = (author: AuthorItem, { showFollowers = true, highlight = true }: { showFollowers?: boolean; highlight?: boolean } = {}) => {
    const followed = canFollow && followSet.has(author.id);
    if (!followEditing || !canFollow) {
      return <AuthorChip key={author.id} author={author} followed={followed} showFollowers={showFollowers} highlight={canFollow && highlight}
        busy={busyId === author.id} locale={locale} onOpen={openAuthor} onToggleFollow={canFollow ? toggleFollow : undefined} />;
    }
    return (
      <Button key={author.id} type="button"
        disabled={busyId === author.id}
        aria-pressed={followed}
        aria-label={followed ? tr("authors.longPressToUnfollowAuthor", author.name) : tr("authors.longPressToFollowAuthor", author.name)}
        data-author-id={author.id} data-following={highlight && followed ? "true" : undefined}
        onClick={() => { triggerHaptic("tap"); void toggleFollow(author); }}
        className="ios-filter-pill tag-pin-pill max-w-full min-w-0 gap-1.5 text-left">
        {followed ? <IHeartF size={12} aria-hidden="true" className="shrink-0 text-primary" /> : <IHeart size={12} aria-hidden="true" className="shrink-0 text-mut" />}
        <span className="min-w-0 whitespace-normal break-words text-on/95">{author.name}</span>
        {showFollowers && author.followers > 0 && <span aria-label={tr("authors.followers", fmt(author.followers))} className="shrink-0 inline-flex items-center gap-0.5 text-[11.5px] font-medium text-dim tabular-nums"><IUserF size={11} className="text-primary/85" />{fmt(author.followers)}</span>}
      </Button>
    );
  };
  const deferredFilterQuery = useDeferredValue(filterQuery);
  const normalizedFilter = deferredFilterQuery.trim().toLowerCase();
  const filterTokens = useMemo(
    () => (normalizedFilter ? normalizedFilter.split(/\s+/).filter(Boolean) : []),
    [normalizedFilter],
  );
  const filterActive = filterTokens.length > 0;
  useEffect(() => { setVisibleCount(AUTHORS_CHUNK_SIZE); }, [normalizedFilter]);
  const filteredAuthors = useMemo(() => {
    if (!authors) return [];
    if (!filterActive) return authors;
    return authors.filter((author) => {
      const haystack = `${author.name} ${author.id}`.toLowerCase();
      return filterTokens.every((token) => haystack.includes(token));
    });
  }, [authors, filterActive, filterTokens]);
  const renderedAuthors = useMemo(
    () => (filteredAuthors.length > visibleCount ? filteredAuthors.slice(0, visibleCount) : filteredAuthors),
    [filteredAuthors, visibleCount],
  );
  const hasMoreAuthors = renderedAuthors.length < filteredAuthors.length;
  useAutoLoadMore({
    scrollRef,
    sentinelRef,
    enabled: hasMoreAuthors && !loading && !searching,
    watchKey: `${cacheKey}:${normalizedFilter}:${renderedAuthors.length}:${filteredAuthors.length}`,
    onLoadMore: () => setVisibleCount((count) => Math.min(filteredAuthors.length, count + AUTHORS_CHUNK_SIZE)),
    rootMargin: "360px",
  });
  useInplaceSearchShortcut(capabilities.search && !searching, () => setSearching(true), scrollRef);

  return <div className="ios-page absolute inset-0 bg-bg flex flex-col">
    <div className="ios-subpage-header shrink-0" style={{ paddingTop: "var(--sat, 0px)" }}>
      <div className="ios-subpage-bar">
        <Button aria-label={tr("common.back")} onClick={onBack} className="ios-nav-btn"><IBack size={20} /></Button>
        <span className="w-9 h-9 rounded-[12px] bg-pc text-on-pc flex items-center justify-center shrink-0"><IUserF size={18} /></span>
        <div className="flex-1 min-w-0">
          <h1 className="text-[17px] font-bold text-on leading-tight">{tr("authors.authors")}</h1>
          <div className="text-[12px] text-mut leading-tight mt-0.5 tabular-nums">{!canAuthors || !supported ? tr("authors.currentSourceDoesNotSupportThe") : loading && !authors ? tr("common.loading") : canFollow ? tr("authors.authorsFollowed", total, follows.length) : tr("account.creators", total)}</div>
        </div>
        {capabilities.search && (
          <Button aria-label={tr("common.search")} onClick={() => setSearching(true)} className="ios-nav-btn"><ISearch size={18} /></Button>
        )}
        {canAuthors && supported && (
          <Button aria-label={tr("authors.refreshAuthors")} disabled={loading} aria-busy={loading} onClick={() => void load(true)} className="ios-nav-btn">{loading ? <Loader className="w-4 h-4" /> : <IRefresh size={18} />}</Button>
        )}
      </div>
    </div>
    <div ref={scrollRef} className="flex-1 scroll-y pt-3.5 pb-8" aria-busy={loading}>
      {canAuthors && supported && authors?.length ? (
        <div className="mb-3.5">
          <LocalSearchInput
            ref={filterInputRef}
            value={filterQuery}
            onChange={setFilterQuery}
            placeholder={tr("authors.filterAuthorsPending")}
            ariaLabel={tr("authors.filterAuthors")}
            clearLabel={tr("common.clearFilter")}
            data-authors-filter=""
          />
        </div>
      ) : null}
      {canAuthors && canFollow && supported && authors?.length && filterActive && followEditing ? (
        <div className="mb-3 flex items-center justify-between gap-2 px-1">
          <span className="text-[12.5px] font-semibold text-primary">{tr("authors.followedAuthors")}</span>
          <Button type="button" onClick={() => setFollowEditing(false)}
            className="min-h-11 px-3 rounded-full text-[12.5px] font-semibold text-primary pressable">
            {tr("common.done")}
          </Button>
        </div>
      ) : null}
      {canAuthors && canFollow && supported && authors?.length && !filterActive ? <Surface data-followed-board aria-label={tr("authors.followedAuthors")} className="mb-3.5 rounded-[22px] bg-s1 p-4 a-rise">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-1.5 text-[14.5px] font-bold text-on"><IHeart size={15} className="text-primary" />{tr("authors.followedAuthors")}</h2>
          <div className="flex items-center gap-2 shrink-0">
            <span className="text-[12px] text-dim tabular-nums" aria-live="polite">{tr("account.creators", follows.length)}</span>
            <Button type="button" aria-pressed={followEditing} onClick={() => setFollowEditing(v => !v)}
              className="min-h-11 px-2.5 -mr-1.5 inline-flex items-center rounded-full text-[12.5px] font-semibold text-primary pressable">
              {followEditing ? tr("common.done") : tr("account.manage")}
            </Button>
          </div>
        </div>
        <p className="mt-1 text-[12px] leading-relaxed text-mut">
          {!isMobile
            ? tr("authors.desktopFollowHint")
            : follows.length ? tr("authors.longPressAnAuthorToFollow") : tr("authors.longPressAnAuthorBelowTo")}
        </p>
        {followedAuthors.length > 0 && <div className="mt-3 flex flex-wrap gap-2">
          {followedAuthors.map(author => renderAuthorChip(author, { showFollowers: false, highlight: false }))}
        </div>}
      </Surface> : null}
      {!canAuthors || !supported ? (
        <Empty icon={<IUserF size={26} />} title={tr("authors.currentSourceDoesNotSupportThe")} action={tr("common.back")} onAction={onBack} />
      ) : loading && !authors ? (
        <div className="flex justify-center py-12"><Loader className="w-8 h-8" /></div>
      ) : error && !authors ? (
        <Empty icon={<IUserF size={26} />} title={tr("authors.authorsFailedToLoad")} sub={error} action={tr("common.retry")} onAction={() => void load(true)}>
          <ErrorRecoveryActions variant="surface" error={error} onRetry={() => void load(true)} className="mt-3" />
        </Empty>
      ) : authors?.length ? (
        filterActive && filteredAuthors.length === 0 ? (
          <Empty
            icon={<IUserF size={26} />}
            title={tr("authors.noMatchingAuthorsFound")}
            action={tr("common.clearFilter")}
            onAction={() => { setFilterQuery(""); filterInputRef.current?.focus(); }}
          />
        ) : (
          <Surface data-author-list className="rounded-[22px] bg-s1 p-4 a-rise">
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="text-[14.5px] font-bold text-on">{tr("authors.allAuthors")}</h2>
              <span className="text-[12px] text-dim tabular-nums" data-author-total={total}>
                {filterActive ? tr("authors.fractionCount", filteredAuthors.length, authors.length) : tr("authors.count", total)}
              </span>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              {renderedAuthors.map(author => renderAuthorChip(author))}
            </div>
            {hasMoreAuthors && <div ref={sentinelRef} className="h-4" aria-hidden="true" />}
          </Surface>
        )
      ) : (
        <Empty icon={<IUserF size={26} />} title={tr("authors.noAuthorsYet")} action={tr("common.refresh")} onAction={() => void load(true)} />
      )}
      {wide && <div className="h-2" />}
    </div>
    <ScrollEdgeButtons target={scrollRef} inset="page" active={!searching} />
    {searching && capabilities.search && (
      <InplaceSearch kind="video" wide={wide} onClose={() => setSearching(false)}
        onOpenVideo={(v, list, kw) => push({
          kind: "feed", videoIds: list.map((x) => x.id), index: list.findIndex((x) => x.id === v.id),
          title: kw ? tr("common.searchWithValue", kw) : tr("authors.searchAuthors"),
        })} />
    )}
  </div>;
}
