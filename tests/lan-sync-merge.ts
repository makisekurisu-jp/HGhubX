import assert from "node:assert/strict";
import {
  applyIncomingSourceOrganization,
  exportSourceOrganizationMap,
  MAX_BLOCKED_TAGS,
  MAX_LAN_HISTORY_ITEMS,
  mergeContentTagLists,
  mergeHistoryEntry,
  mergeSourceLibraryBucket,
  mergeSourceLibraryBucketsMap,
  mergeSourceOrganization,
} from "../src/shared/lan/merge";
import { mergeAndSortLanPeers } from "../src/shared/lan/useLanInterconnect";
import { parseLanQrTarget, parseTvLanTarget } from "../src/shared/lib/qrDecode";
import { STORAGE_KEYS } from "../src/shared/storage/storage";
import {
  filterOrganizedSources,
  normalizeSourceAlias,
  readSourceOrganization,
  SOURCE_ALIAS_LIMIT,
  sourceDisplayName,
  updateOrganizationEntry,
  updateSourceOrganization,
} from "../src/shared/model/sourceOrganization";
import type { InstalledSourceSummary } from "../src/shared/api/api";
import type { LanDiscoveredPeer, LanPairedPeerSummary, LanSourceLibraryBucket } from "../src/shared/lan/types";

export function runLanSyncMergeTests(): { passed: number; scenarios: string[] } {
  const scenarios: string[] = [];
  const run = (name: string, fn: () => void) => {
    fn();
    scenarios.push(name);
  };

  run("favoritesKnown=false never overwrites or flips local favoritesKnown (Invariant 1)", () => {
    const localKnown: LanSourceLibraryBucket = {
      favoritesKnown: true,
      favs: [10, 20],
      postFavs: [5],
      history: [{ id: 10, ep: 1, t: 30, dur: 120, at: 1_000 }],
    };
    const unknownIncoming: LanSourceLibraryBucket = {
      favoritesKnown: false,
      favs: [999],
      postFavs: [888],
      history: [{ id: 10, ep: 2, t: 15, dur: 120, at: 2_000 }],
    };
    const res1 = mergeSourceLibraryBucket(localKnown, unknownIncoming);
    assert.deepEqual(res1.bucket.favs, [10, 20], "unknown incoming must not mutate video favs");
    assert.deepEqual(res1.bucket.postFavs, [5], "unknown incoming must not mutate post favs");
    assert.deepEqual(res1.addedFavs, []);
    assert.deepEqual(res1.addedPostFavs, []);
    assert.equal(res1.bucket.favoritesKnown, true);
    assert.equal(res1.bucket.history[0]?.ep, 2, "history still merges when favoritesKnown is false");

    const localUnknown: LanSourceLibraryBucket = {
      favoritesKnown: false,
      favs: [10],
      postFavs: [],
      history: [],
    };
    const res2 = mergeSourceLibraryBucket(localUnknown, {
      favoritesKnown: true,
      favs: [20],
      postFavs: [3],
      history: [],
    });
    assert.equal(
      res2.bucket.favoritesKnown,
      false,
      "peer data must never flip local favoritesKnown from false to true",
    );
    assert.deepEqual(res2.bucket.favs, [10, 20]);
    assert.deepEqual(res2.bucket.postFavs, [3]);
  });

  run("monotonic favorite union and strict sourceId isolation", () => {
    const localMap: Record<string, LanSourceLibraryBucket> = {
      "src-a": {
        favoritesKnown: true,
        favs: [101, 202],
        postFavs: [7],
        history: [{ id: 101, ep: 2, t: 50, dur: 100, at: 10_000 }],
      },
      "src-b": {
        favoritesKnown: true,
        favs: [303],
        postFavs: [],
        history: [{ id: 101, ep: 1, t: 10, dur: 100, at: 5_000 }],
      },
    };
    const incomingMap: Record<string, Partial<LanSourceLibraryBucket>> = {
      "src-b": {
        favoritesKnown: true,
        favs: [101, 303, 404, 0, -1],
        postFavs: [8],
        history: [{ id: 101, ep: 9, t: 88, dur: 200, at: 20_000 }],
      },
      "src-uninstalled": {
        favoritesKnown: true,
        favs: [555],
        postFavs: [],
        history: [{ id: 555, ep: 1, t: 10, dur: 60, at: 30_000 }],
      },
    };

    const merged = mergeSourceLibraryBucketsMap(localMap, incomingMap, ["src-a", "src-b"]);
    assert.deepEqual(merged.buckets["src-a"].favs, [101, 202], "src-a favs untouched");
    assert.equal(merged.buckets["src-a"].history[0]?.ep, 2, "src-a numeric ID 101 isolated from src-b");
    assert.deepEqual(merged.buckets["src-b"].favs, [303, 101, 404], "src-b favs monotonic union keeping local order");
    assert.deepEqual(merged.buckets["src-b"].postFavs, [8]);
    assert.equal(merged.buckets["src-b"].history[0]?.ep, 9);
    assert.equal(merged.buckets["src-uninstalled"], undefined, "uninstalled source bucket must be ignored");
  });

  run("history max-at merge, tie-breakers, 5-min t=0 guard, and 5000 cap", () => {
    const base = { id: 7, ep: 3, t: 420, dur: 1200, at: 1_000_000 };
    // Newer timestamp wins normally
    assert.deepEqual(
      mergeHistoryEntry(base, { id: 7, ep: 4, t: 10, dur: 1200, at: 1_050_000 }),
      { id: 7, ep: 4, t: 10, dur: 1200, at: 1_050_000 },
    );
    // Equal timestamp breaks ties by higher ep, then larger t
    assert.deepEqual(
      mergeHistoryEntry(base, { id: 7, ep: 4, t: 5, dur: 1200, at: 1_000_000 }),
      { id: 7, ep: 4, t: 5, dur: 1200, at: 1_000_000 },
    );
    assert.deepEqual(
      mergeHistoryEntry(base, { id: 7, ep: 3, t: 500, dur: 1200, at: 1_000_000 }),
      { id: 7, ep: 3, t: 500, dur: 1200, at: 1_000_000 },
    );
    // Account t=0 guard within 5-minute window (<300_000ms): keep local t/dur while taking max(at)
    assert.deepEqual(
      mergeHistoryEntry(base, { id: 7, ep: 3, t: 0, dur: 0, at: 1_120_000 }),
      { id: 7, ep: 3, t: 420, dur: 1200, at: 1_120_000 },
    );
    // Symmetric direction: local t=0 receives peer t>0 within 5-minute window
    assert.deepEqual(
      mergeHistoryEntry({ id: 7, ep: 3, t: 0, dur: 0, at: 1_120_000 }, base),
      { id: 7, ep: 3, t: 420, dur: 1200, at: 1_120_000 },
    );
    // Outside 5-minute window (>=300_000ms): newer at wins even with t=0
    assert.deepEqual(
      mergeHistoryEntry(base, { id: 7, ep: 3, t: 0, dur: 0, at: 1_300_000 }),
      { id: 7, ep: 3, t: 0, dur: 0, at: 1_300_000 },
    );

    // 5000-item cap sorted by at desc
    const many = Array.from({ length: MAX_LAN_HISTORY_ITEMS + 25 }, (_, i) => ({
      id: i + 1,
      ep: 1,
      t: 10,
      dur: 60,
      at: 1000 + i,
    }));
    const capped = mergeSourceLibraryBucket(
      { favoritesKnown: true, favs: [], postFavs: [], history: [] },
      { favoritesKnown: true, favs: [], postFavs: [], history: many },
    );
    assert.equal(capped.bucket.history.length, MAX_LAN_HISTORY_ITEMS);
    assert.equal(capped.bucket.history[0]?.id, MAX_LAN_HISTORY_ITEMS + 25);
    assert.equal(capped.bucket.history[MAX_LAN_HISTORY_ITEMS - 1]?.id, 26);
  });

  run("content prefs blocked tag union never clobbers paused or hideUntagged", () => {
    const localPrefs = {
      blockedTags: ["Sci-Fi", "Horror"],
      paused: true,
      hideUntagged: true,
    };
    const merged = mergeContentTagLists(localPrefs, {
      blockedTags: ["  sci-fi ", "Comedy", "a".repeat(65), ""],
      paused: false,
      hideUntagged: false,
    });
    assert.deepEqual(merged.blockedTags, ["Sci-Fi", "Horror", "Comedy"]);
    assert.equal(merged.paused, true, "local paused boolean must not be overwritten");
    assert.equal(merged.hideUntagged, true, "local hideUntagged boolean must not be overwritten");

    // Verify 200 tag cap preserving local order first
    const manyBlocked = Array.from({ length: MAX_BLOCKED_TAGS + 15 }, (_, i) => `b${i}`);
    const capped = mergeContentTagLists(
      { blockedTags: ["local-first"] },
      { blockedTags: manyBlocked },
    );
    assert.equal(capped.blockedTags.length, MAX_BLOCKED_TAGS);
    assert.equal(capped.blockedTags[0], "local-first");
  });

  run("source organization non-destructive merge and storage schema compatibility", () => {
    const merged = mergeSourceOrganization(
      {
        "src-a": { alias: "Local A", group: "Main", note: "Local note", pinned: false },
        "src-b": { pinned: true },
      },
      {
        "src-a": { alias: "Peer A", group: "Other", note: "Peer note", pinned: true },
        "src-b": { alias: "Filled B", group: "Backup", note: "Filled note", pinned: false },
        "src-c": { alias: "Ghost", group: "Ghost", note: "Ignored", pinned: true },
      },
      ["src-a", "src-b"],
    );
    assert.deepEqual(merged["src-a"], { alias: "Local A", group: "Main", note: "Local note", pinned: true });
    assert.deepEqual(merged["src-b"], { alias: "Filled B", group: "Backup", note: "Filled note", pinned: true });
    assert.equal(merged["src-c"], undefined);

    // Storage roundtrip with minimal in-memory localStorage mock
    const backing = new Map<string, string>();
    const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => backing.get(k) ?? null,
        setItem: (k: string, v: string) => { backing.set(k, v); },
        removeItem: (k: string) => { backing.delete(k); },
      },
    });
    try {
      const changed = applyIncomingSourceOrganization(
        { "src-a": { alias: "主番源", group: "Anime", note: "Fast", pinned: true } },
        ["src-a"],
      );
      assert.equal(changed, true);
      const stored = JSON.parse(backing.get(STORAGE_KEYS.sourceOrganization) || "{}") as {
        version: number;
        groups: Array<{ id: string; name: string }>;
        entries: Record<string, { pinned: boolean; alias?: string; note: string; groupId: string | null }>;
      };
      assert.equal(stored.version, 1);
      assert.equal(stored.groups.length, 1);
      assert.match(stored.groups[0].id, /^group-[0-9a-f]{16}$/);
      assert.equal(stored.entries["src-a"].groupId, stored.groups[0].id);
      assert.equal(stored.entries["src-a"].alias, "主番源");
      assert.deepEqual(exportSourceOrganizationMap(["src-a"]), {
        "src-a": { alias: "主番源", group: "Anime", note: "Fast", pinned: true },
      });

      // Backward compatibility: v1 payload without alias field still reads cleanly
      backing.set(
        STORAGE_KEYS.sourceOrganization,
        JSON.stringify({
          version: 1,
          groups: [],
          entries: { "src-legacy": { pinned: true, note: "old", groupId: null } },
        }),
      );
      const legacyState = readSourceOrganization();
      assert.equal(legacyState.entries.get("src-legacy")?.alias, "");
      assert.equal(sourceDisplayName({ id: "src-legacy", name: "Legacy Origin" }, legacyState), "Legacy Origin");

      // Local alias normalization, display fallback, search matching both alias & original name,
      // preservation across same-ID version upgrades, and clean omission when cleared
      assert.equal(normalizeSourceAlias("  Line1\n\tLine2  "), "Line1 Line2");
      assert.equal(normalizeSourceAlias("x".repeat(SOURCE_ALIAS_LIMIT + 10)).length, SOURCE_ALIAS_LIMIT);
      const withAlias = updateSourceOrganization((cur) =>
        updateOrganizationEntry(cur, "src-legacy", { alias: "  我的常用源  " }),
      );
      assert.equal(sourceDisplayName({ id: "src-legacy", name: "Legacy Origin v2" }, withAlias), "我的常用源");
      const mockSource = {
        id: "src-legacy",
        name: "Legacy Origin v2",
        version: "2.0.0",
        origins: ["https://legacy.example.com"],
      } as unknown as InstalledSourceSummary;
      assert.equal(filterOrganizedSources([mockSource], withAlias, "all", "常用源").length, 1);
      assert.equal(filterOrganizedSources([mockSource], withAlias, "all", "legacy origin").length, 1);

      // Clearing alias omits alias key from stored JSON while preserving pinned/note
      updateSourceOrganization((cur) => updateOrganizationEntry(cur, "src-legacy", { alias: "   " }));
      const clearedRaw = JSON.parse(backing.get(STORAGE_KEYS.sourceOrganization) || "{}") as {
        entries: Record<string, Record<string, unknown>>;
      };
      assert.equal("alias" in clearedRaw.entries["src-legacy"], false);
      assert.equal(clearedRaw.entries["src-legacy"].pinned, true);

      // Corrupt storage must never be overwritten (Invariant 5)
      backing.set(STORAGE_KEYS.sourceOrganization, "{corrupt");
      assert.equal(applyIncomingSourceOrganization({ "src-a": { pinned: true } }, ["src-a"]), false);
      assert.equal(backing.get(STORAGE_KEYS.sourceOrganization), "{corrupt");
    } finally {
      if (prevDescriptor) {
        Object.defineProperty(globalThis, "localStorage", prevDescriptor);
      } else {
        delete (globalThis as { localStorage?: Storage }).localStorage;
      }
    }
  });

  run("parseLanQrTarget supports v1 QR, v2 QR, manual ip:port, and rejects unsafe targets", () => {
    const v1 = parseLanQrTarget("http://192.168.1.50:17656/?t=AbCd1234");
    assert.deepEqual(v1, {
      kind: "qr",
      url: "http://192.168.1.50:17656/?t=AbCd1234",
      ip: "192.168.1.50",
      port: 17656,
      token: "AbCd1234",
      protocolVersion: 1,
    });

    const v2 = parseLanQrTarget("http://10.0.0.8:54321/?t=XyZ_9876&v=2");
    assert.deepEqual(v2, {
      kind: "qr",
      url: "http://10.0.0.8:54321/?t=XyZ_9876&v=2",
      ip: "10.0.0.8",
      port: 54321,
      token: "XyZ_9876",
      protocolVersion: 2,
    });

    // Legacy parseTvLanTarget keeps accepting both v1 and v2 QR URLs
    assert.equal(parseTvLanTarget("http://10.0.0.8:54321/?t=XyZ_9876&v=2")?.token, "XyZ_9876");
    assert.equal(parseTvLanTarget("http://192.168.1.50:17656/?t=AbCd1234")?.port, 17656);

    // Manual ip:port and ip:port + 4-digit code
    assert.deepEqual(parseLanQrTarget("172.16.5.9:17656"), {
      kind: "manual",
      ip: "172.16.5.9",
      port: 17656,
      protocolVersion: 2,
    });
    assert.deepEqual(parseLanQrTarget("192.168.31.10:28000 4829"), {
      kind: "manual",
      ip: "192.168.31.10",
      port: 28000,
      protocolVersion: 2,
      code: "4829",
    });

    // Reject non-RFC1918, FakeIP, loopback, CGNAT, link-local, public IPs, bad ports, paths, creds
    const invalidInputs = [
      "",
      "http://127.0.0.1:17656/?t=AbCd1234",
      "127.0.0.1:17656",
      "http://198.18.0.1:17656/?t=AbCd1234",
      "198.18.0.1:17656",
      "100.64.0.1:17656",
      "169.254.1.2:17656",
      "8.8.8.8:17656",
      "172.32.0.1:17656",
      "172.15.255.255:17656",
      "192.168.01.5:17656",
      "192.168.1.5:80",
      "192.168.1.5:1023",
      "192.168.1.5:0",
      "192.168.1.5:65536",
      "http://192.168.1.5:17656/?t=abc",
      "https://192.168.1.5:17656/?t=AbCd1234&v=2",
      "http://user:pass@192.168.1.5:17656/?t=AbCd1234",
      "http://192.168.1.5:8080/source.json",
      "http://192.168.1.5:17656/?t=AbCd1234&v=9",
      "http://192.168.1.5:17656/?t=AbCd\n1234",
      "http://192.168.1.5:17656/?t=AbCd\u00001234",
    ];
    for (const raw of invalidInputs) {
      assert.equal(parseLanQrTarget(raw), null, `expected rejection for ${JSON.stringify(raw)}`);
    }
    // Surrounding whitespace/newlines from clipboard paste are trimmed safely
    assert.equal(parseLanQrTarget("  http://192.168.1.5:17656/?t=AbCd1234\n")?.token, "AbCd1234");
  });

  run("peer sorting orders paired+online -> nearby online -> paired offline", () => {
    const discovered: LanDiscoveredPeer[] = [
      {
        deviceId: "nearby-1",
        name: "Nearby Phone",
        kind: "phone",
        edition: "standard",
        appVersion: "3.4.1",
        ip: "192.168.1.20",
        port: 50001,
        protocolVersion: 2,
        paired: false,
        lastSeenAt: 300,
        online: true,
        caps: ["sources", "library"],
      },
      {
        deviceId: "paired-online",
        name: "Living Room TV",
        kind: "tv",
        edition: "tv",
        appVersion: "3.4.1",
        ip: "192.168.1.10",
        port: 17656,
        protocolVersion: 2,
        paired: true,
        pairId: "pair-1",
        lastSeenAt: 200,
        online: true,
        caps: ["sources", "library"],
      },
    ];
    const paired: LanPairedPeerSummary[] = [
      {
        pairId: "pair-1",
        peerDeviceId: "paired-online",
        name: "Living Room TV",
        lastIp: "192.168.1.10",
        lastPort: 17656,
        pairedAt: 100,
        lastSyncedAt: 180,
        protocolVersion: 2,
        peerKind: "tv",
        peerEdition: "tv",
      },
      {
        pairId: "pair-offline",
        peerDeviceId: "old-tv",
        name: "Bedroom TV",
        lastIp: "192.168.1.30",
        lastPort: 17656,
        pairedAt: 50,
        lastSyncedAt: 90,
        protocolVersion: 1,
        peerKind: "tv",
        peerEdition: "tv",
      },
    ];
    const sorted = mergeAndSortLanPeers(discovered, paired);
    assert.deepEqual(
      sorted.map((p) => p.deviceId),
      ["paired-online", "nearby-1", "old-tv"],
    );
    assert.equal(sorted[2].online, false);
    assert.equal(sorted[2].protocolVersion, 1);
  });

  return { passed: scenarios.length, scenarios };
}
