import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { allocLoopbackPort } from "./fixtures/vite-port.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const resultsDir = path.join(root, "test-results");
mkdirSync(resultsDir, { recursive: true });

function verifyAndroidSplashPatch() {
  const splashScript = path.join(root, "scripts", "patch-android-splash.mjs");
  const splashSrc = readFileSync(splashScript, "utf8");
  for (const expectedHash of [
    "9c299f3708da366bd7b17fe181ff77a213ace1a66af1a244ca5122944fd00d7e",
    "1cdbf16f3740c43773978ac08d2e8d3856698cf453253a61271cef579938df74",
    "ef1281def7960b21babd37fa7a17f53eaa4edc8d0e31392fef78dc05a9c2fe6b",
    "e75fe9108882924903bf834f5ddee4359b90b5ac9d234d4a0824f63ad7396dc1",
  ]) {
    assert.ok(splashSrc.includes(expectedHash), `previousPatchedHashes missing ${expectedHash}`);
  }

  const tmpRoot = mkdtempSync(path.join(resultsDir, "patch-android-tmp-"));
  try {
    mkdirSync(path.join(tmpRoot, "scripts"), { recursive: true });
    cpSync(splashScript, path.join(tmpRoot, "scripts", "patch-android-splash.mjs"));
    const androidHelperDir = path.join(tmpRoot, "src-tauri", "android");
    cpSync(path.join(root, "src-tauri", "android"), androidHelperDir, { recursive: true });
    const resValuesDir = path.join(tmpRoot, "src-tauri", "gen", "android", "app", "src", "main", "res", "values");
    const javaDir = path.join(tmpRoot, "src-tauri", "gen", "android", "app", "src", "main", "java", "com", "hghubx", "app");
    mkdirSync(resValuesDir, { recursive: true });
    mkdirSync(javaDir, { recursive: true });

    writeFileSync(
      path.join(resValuesDir, "styles.xml"),
      `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n  <style name="Theme.hghubx">\n    <!-- Customize your theme here. -->\n  </style>\n</resources>\n`,
    );
    writeFileSync(path.join(resValuesDir, "colors.xml"), "<resources>\n</resources>\n");
    writeFileSync(
      path.join(tmpRoot, "src-tauri", "gen", "android", "app", "src", "main", "AndroidManifest.xml"),
      `<manifest><application><activity android:name=".MainActivity"></activity></application></manifest>\n`,
    );

    const templateActivity = `package com.hghubx.app
import android.os.Bundle
import androidx.activity.enableEdgeToEdge
class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }
}`;
    const activityPath = path.join(javaDir, "MainActivity.kt");
    writeFileSync(activityPath, templateActivity);

    const runSplash = () => {
      execFileSync(process.execPath, [path.join(tmpRoot, "scripts", "patch-android-splash.mjs")], {
        cwd: tmpRoot,
        stdio: "pipe",
      });
    };

    runSplash();
    const patchedOnce = readFileSync(activityPath, "utf8");
    assert.ok(patchedOnce.includes("import android.view.OrientationEventListener"), "MainActivity.kt must import OrientationEventListener");
    assert.ok(patchedOnce.includes("portraitWaitPending"), "MainActivity.kt must track portraitWaitPending");
    assert.ok(patchedOnce.includes("stopPortraitWaiter()"), "MainActivity.kt must include stopPortraitWaiter()");
    assert.ok(
      /if \(token != orientationToken\)\s*\{\s*return true\s*\}/.test(patchedOnce),
      "releaseIfReady must ignore stale tokens without calling stopPortraitWaiter()",
    );
    assert.ok(
      patchedOnce.includes("if (portraitWaiter === this) portraitWaiter = null"),
      "stale onOrientationChanged must only clear portraitWaiter when it owns it",
    );
    assert.ok(
      patchedOnce.includes("lastOrientation != OrientationEventListener.ORIENTATION_UNKNOWN"),
      "releaseIfReady must release ORIENTATION_UNKNOWN once 450ms elapses",
    );
    assert.ok(
      patchedOnce.includes("if (portraitWaitPending || portraitWaiter != null)"),
      "onStop must restore orientation when portraitWaitPending or portraitWaiter is active",
    );
    assert.ok(patchedOnce.includes("resetWebViewPageScale(currentWebView())"), "PiP exit must reset WebView page scale");
    assert.ok(patchedOnce.includes("setSupportZoom(false)"), "page-scale reset must disable WebView zoom support");
    const indexCss = readFileSync(path.join(root, "src", "index.css"), "utf8");
    assert.ok(/\.scroll-y \{[^}]*touch-action: pan-y;/.test(indexCss), ".scroll-y must block pinch-zoom via touch-action: pan-y");
    assert.ok(/\.scroll-x \{[^}]*touch-action: pan-x pan-y;/.test(indexCss), ".scroll-x must block pinch-zoom while keeping horizontal pan");
    assert.ok(patchedOnce.includes("override fun onStop()"), "MainActivity.kt must override onStop()");
    assert.ok(patchedOnce.includes("override fun onDestroy()"), "MainActivity.kt must override onDestroy()");

    // Re-running must be idempotent.
    runSplash();
    assert.equal(readFileSync(activityPath, "utf8"), patchedOnce, "patch-android-splash.mjs must be idempotent on re-run");

    // When historical commits are available locally (full clone), test evaluated 5c0d20a & 793b6d3 templates directly.
    const normalize = (t) => t.trim().replace(/\s+/g, " ");
    for (const [rev, expectedSha] of [
      ["5c0d20a", "ef1281def7960b21babd37fa7a17f53eaa4edc8d0e31392fef78dc05a9c2fe6b"],
      ["793b6d3", "e75fe9108882924903bf834f5ddee4359b90b5ac9d234d4a0824f63ad7396dc1"],
    ]) {
      let hasRev = false;
      try {
        execFileSync("git", ["-C", root, "cat-file", "-e", `${rev}:scripts/patch-android-splash.mjs`], { stdio: "ignore" });
        hasRev = true;
      } catch {
        hasRev = false;
      }
      if (!hasRev) continue;
      const oldSrc = execFileSync("git", ["-C", root, "show", `${rev}:scripts/patch-android-splash.mjs`], { encoding: "utf8" });
      const match = oldSrc.match(/const patchedActivity = (`[\s\S]*?`);\s*\n\s*const normalize/);
      assert.ok(match, `missing patchedActivity template in ${rev}`);
      const evaluated = vm.runInNewContext(match[1]);
      assert.equal(createHash("sha256").update(normalize(evaluated)).digest("hex"), expectedSha);
      writeFileSync(activityPath, evaluated);
      runSplash();
      assert.equal(readFileSync(activityPath, "utf8"), patchedOnce, `patch-android-splash.mjs must upgrade ${rev} cleanly`);
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
  console.log("✓ patch-android-splash injects OrientationEventListener, accepts prior hashes, and stays idempotent");
}

verifyAndroidSplashPatch();

const vite = await createServer({
  root,
  configFile: path.join(root, "vite.config.ts"),
  logLevel: "error",
  server: { host: "127.0.0.1", port: await allocLoopbackPort(), strictPort: false },
});

let browser;
try {
  await vite.listen();
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.BROWSER_EXECUTABLE || undefined,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });

  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === new URL(vite.resolvedUrls.local[0]).origin) return route.continue();
    return route.abort();
  });

  await page.addInitScript(() => {
    window.__TAURI_ORIENTATION_CALLS__ = [];
    window.__ANDROID_CALLS__ = [];
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" } },
      async invoke(command, args) {
        if (command === "set_orientation") {
          window.__TAURI_ORIENTATION_CALLS__.push(Boolean(args?.landscape));
        }
        return null;
      },
    };
    const origMatchMedia = window.matchMedia.bind(window);
    window.__LANDSCAPE_MQL_LISTENERS__ = new Set();
    window.matchMedia = (query) => {
      const mql = origMatchMedia(query);
      if (query === "(orientation: landscape)") {
        const origAdd = mql.addEventListener?.bind(mql);
        const origRemove = mql.removeEventListener?.bind(mql);
        mql.addEventListener = (type, fn, opts) => {
          if (type === "change") window.__LANDSCAPE_MQL_LISTENERS__.add(fn);
          return origAdd?.(type, fn, opts);
        };
        mql.removeEventListener = (type, fn, opts) => {
          if (type === "change") window.__LANDSCAPE_MQL_LISTENERS__.delete(fn);
          return origRemove?.(type, fn, opts);
        };
      }
      return mql;
    };
    window.__FIRE_LANDSCAPE_MQL_CHANGE__ = (matches) => {
      for (const fn of window.__LANDSCAPE_MQL_LISTENERS__) {
        fn({ type: "change", matches });
      }
    };
  });

  const origin = vite.resolvedUrls.local[0];
  await page.goto(new URL("/tests/mobile-orientation.html", origin).href, { waitUntil: "networkidle" });
  await page.locator('[data-testid="duo-probe"]').waitFor({ state: "attached" });

  // 1. iosDuo: Android --native-sa* preservation, StrictMode snapshot purity, and Duo cleanup ownership.
  await page.evaluate(() => {
    const s = document.documentElement.style;
    s.setProperty("--native-sat", "32px");
    s.setProperty("--native-sab", "24px");
    s.setProperty("--native-sal", "8px");
    s.setProperty("--native-sar", "8px");
  });
  await page.waitForTimeout(50);
  const androidVarsPreserved = await page.evaluate(() => {
    const s = document.documentElement.style;
    return {
      sat: s.getPropertyValue("--native-sat"),
      sab: s.getPropertyValue("--native-sab"),
      sal: s.getPropertyValue("--native-sal"),
      sar: s.getPropertyValue("--native-sar"),
      pose: window.__MOB_PROBE__.getDuoSnapshot().pose,
    };
  });
  assert.deepEqual(androidVarsPreserved, { sat: "32px", sab: "24px", sal: "8px", sar: "8px", pose: "off" });

  // Switch to iOS Duo inner-open under StrictMode.
  await page.setViewportSize({ width: 890, height: 626 });
  await page.evaluate(() => {
    window.__HG_IOS_DUO__ = { topInset: 0, bottomInset: 21, leftInset: 0, rightInset: 64, winW: 890, winH: 626 };
    window.__MOB_PROBE__.setDuoEnabled(true);
  });
  await page.waitForFunction(() => document.documentElement.dataset.iosDuoPose === "inner-open");
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--native-sar")), "64px");
  assert.ok((await page.evaluate(() => window.__MOB_PROBE__.getDuoRenderCount())) >= 2, "StrictMode renders cleanly");

  // Secondary useIosDuoLayout(true -> false) must not wipe cachedLayout or :root --native-sa* while primary stays enabled.
  await page.evaluate(() => window.__MOB_PROBE__.setSecondaryDuoEnabled(true));
  await page.locator('[data-testid="duo-probe-2"][data-pose="inner-open"]').waitFor({ state: "attached" });
  await page.evaluate(() => window.__MOB_PROBE__.setSecondaryDuoEnabled(false));
  await page.locator('[data-testid="duo-probe-2"][data-pose="off"]').waitFor({ state: "attached" });
  const afterSecondaryDisable = await page.evaluate(() => ({
    pose: window.__MOB_PROBE__.getDuoSnapshot().pose,
    sar: document.documentElement.style.getPropertyValue("--native-sar"),
    rootPose: document.documentElement.dataset.iosDuoPose ?? "",
  }));
  assert.deepEqual(afterSecondaryDisable, { pose: "inner-open", sar: "64px", rootPose: "inner-open" });

  // Transition Duo to inactive (narrow slab) -> cleans ONLY Duo-owned vars, then Android vars stay untouched.
  await page.evaluate(() => {
    window.__HG_IOS_DUO__ = null;
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => !document.documentElement.dataset.iosDuoPose);
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--native-sar")), "");

  await page.evaluate(() => {
    window.__MOB_PROBE__.setDuoEnabled(false);
    document.documentElement.style.setProperty("--native-sat", "28px");
  });
  await page.waitForTimeout(50);
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--native-sat")), "28px");
  console.log("✓ iosDuo preserves Android --native-sa*, stays pure in StrictMode, and clears only Duo-owned insets");

  // 2. useInlinePlayerFullscreen: landscape tablet preservation & portrait multi-segment src stability.
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.evaluate(() => {
    window.__TAURI_ORIENTATION_CALLS__ = [];
    window.__ANDROID_CALLS__ = [];
    window.__HG_ANDROID__ = {
      setOrientation(landscape) { window.__ANDROID_CALLS__.push(["orient", landscape]); },
      setImmersive(enabled) { window.__ANDROID_CALLS__.push(["immersive", enabled]); },
    };
    window.__MOB_PROBE__.setInlineVideoDims(1280, 720);
    window.__MOB_PROBE__.toggleInlineFull();
  });
  await page.waitForFunction(() => window.__MOB_PROBE__.getInlineState().full === true);
  await page.evaluate(() => window.__MOB_PROBE__.toggleInlineFull());
  await page.waitForFunction(() => window.__MOB_PROBE__.getInlineState().full === false);
  const landscapeCalls = await page.evaluate(() => ({
    tauri: window.__TAURI_ORIENTATION_CALLS__,
    android: window.__ANDROID_CALLS__,
  }));
  assert.deepEqual(landscapeCalls.tauri, []);
  assert.deepEqual(landscapeCalls.android, [["immersive", true], ["immersive", false]]);

  // Portrait multi-segment src change must not drop immersive/orientation until exit.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    window.__TAURI_ORIENTATION_CALLS__ = [];
    window.__ANDROID_CALLS__ = [];
    window.__MOB_PROBE__.toggleInlineFull();
  });
  await page.waitForFunction(() => window.__MOB_PROBE__.getInlineState().full === true);
  await page.waitForFunction(() => window.__ANDROID_CALLS__.some(([k, v]) => k === "orient" && v === true));
  await page.evaluate(() => {
    window.__MOB_PROBE__.setInlineSrc("seg-2.m3u8");
  });
  await page.waitForFunction(() => window.__MOB_PROBE__.getInlineState().src === "seg-2.m3u8");
  await page.evaluate(() => window.__MOB_PROBE__.dispatchInlineMetadata());
  await page.waitForTimeout(50);
  const midSrcCalls = await page.evaluate(() => window.__ANDROID_CALLS__.slice());
  assert.equal(midSrcCalls.some(([k, v]) => (k === "orient" || k === "immersive") && v === false), false,
    "changing src with stable scopeKey while full=true must not exit immersive or orientation");

  await page.evaluate(() => window.__MOB_PROBE__.toggleInlineFull());
  await page.waitForFunction(() => window.__MOB_PROBE__.getInlineState().full === false);
  const endCalls = await page.evaluate(() => window.__ANDROID_CALLS__.slice());
  assert.ok(endCalls.some(([k, v]) => k === "immersive" && v === false));
  assert.ok(endCalls.some(([k, v]) => k === "orient" && v === false));
  console.log("✓ useInlinePlayerFullscreen keeps landscape tablets unlocked and preserves immersive/orientation across src changes");

  // 3. useFeedViewport: !active guard, inner->outer fold setFs(false), and Android 450ms bounce suppression.
  await page.setViewportSize({ width: 890, height: 626 });
  await page.evaluate(() => {
    window.__HG_ANDROID__ = undefined;
    window.__HG_IOS_DUO__ = null;
    window.__MOB_PROBE__.mountFeed(true);
  });
  await page.locator('[data-testid="feed-probe"]').waitFor({ state: "attached" });
  await page.waitForFunction(() => window.__MOB_PROBE__.getFeedState().duoPose === "inner-open");

  // 3a. !active must ignore viewport & Duo mutations.
  await page.evaluate(() => {
    window.__MOB_PROBE__.setFeedActive(false);
    window.__MOB_PROBE__.setFeedPaused(false);
    window.__MOB_PROBE__.setFeedFs(true);
    window.__MOB_PROBE__.setFeedPanel("comments");
  });
  await page.waitForFunction(() => window.__MOB_PROBE__.getFeedState().active === false && window.__MOB_PROBE__.getFeedState().fs === true);
  await page.evaluate(() => {
    window.__MOB_PROBE__.setFeedVideoPaused(true);
    window.__MOB_PROBE__.resetFeedPlayCalls();
    window.__HG_IOS_DUO__ = { foldAxis: "horizontal", hingeGap: 0 };
    window.dispatchEvent(new Event("hg:ios-duo-metrics"));
  });
  await page.setViewportSize({ width: 466, height: 678 });
  await page.waitForTimeout(100);
  const inactiveState = await page.evaluate(() => window.__MOB_PROBE__.getFeedState());
  assert.equal(inactiveState.fs, true, "!active Feed must not mutate store.fs");
  assert.equal(inactiveState.panel, "comments", "!active Feed must not mutate panel");
  assert.equal(inactiveState.playCalls, 0, "!active Feed must not invoke keepAlive video.play()");

  // 3b. Active inner-open -> outer-port fold exits fs and clears panel.
  await page.evaluate(() => {
    window.__HG_IOS_DUO__ = null;
  });
  await page.setViewportSize({ width: 890, height: 626 });
  await page.evaluate(() => {
    window.__MOB_PROBE__.setFeedActive(true);
  });
  await page.waitForFunction(() => window.__MOB_PROBE__.getFeedState().active === true && window.__MOB_PROBE__.getFeedState().duoPose === "inner-open");
  await page.evaluate(() => {
    window.__MOB_PROBE__.setFeedFs(true);
    window.__MOB_PROBE__.setFeedPanel("comments");
  });
  await page.waitForFunction(() => window.__MOB_PROBE__.getFeedState().fs === true && window.__MOB_PROBE__.getFeedState().panel === "comments");
  await page.setViewportSize({ width: 466, height: 678 });
  await page.waitForFunction(() => window.__MOB_PROBE__.getFeedState().duoPose === "outer-port" && window.__MOB_PROBE__.getFeedState().fs === false);
  assert.equal(await page.evaluate(() => window.__MOB_PROBE__.getFeedState().panel), null);

  // 3c. inner-port (isLand=false) fullscreen fold -> outer-port (isLand=false) with React-first commit.
  await page.setViewportSize({ width: 626, height: 890 });
  await page.waitForFunction(() => window.__MOB_PROBE__.getFeedState().duoPose === "inner-port");
  await page.evaluate(() => {
    window.__MOB_PROBE__.setFeedFs(true);
    window.__MOB_PROBE__.setFeedPanel("episodes");
  });
  await page.waitForFunction(() => window.__MOB_PROBE__.getFeedState().fs === true && window.__MOB_PROBE__.getFeedState().panel === "episodes");
  await page.setViewportSize({ width: 466, height: 678 });
  await page.waitForFunction(() => window.__MOB_PROBE__.getFeedState().duoPose === "outer-port" && window.__MOB_PROBE__.getFeedState().fs === false);
  assert.equal(await page.evaluate(() => window.__MOB_PROBE__.getFeedState().panel), null);

  // 3d. Android exitFs -> coalescedMediaFlip & 450ms PORTRAIT->LANDSCAPE bounce must NOT re-enter fs.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    window.__ANDROID_CALLS__ = [];
    window.__HG_ANDROID__ = {
      setOrientation(landscape) { window.__ANDROID_CALLS__.push(["orient", landscape]); },
      setImmersive(enabled) { window.__ANDROID_CALLS__.push(["immersive", enabled]); },
    };
    window.__MOB_PROBE__.setFeedDuoEnabled(false);
  });
  await page.waitForFunction(() => window.__MOB_PROBE__.getFeedState().iosDuoEnabled === false);
  await page.evaluate(() => window.__MOB_PROBE__.feedEnterFs(true));
  await page.waitForFunction(() => window.__MOB_PROBE__.getFeedState().fs === true);
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(50);

  await page.evaluate(() => window.__MOB_PROBE__.feedExitFs());
  await page.waitForFunction(() => window.__MOB_PROBE__.getFeedState().fs === false);
  // Immediate delayed mql.change while still landscape must be blocked.
  await page.evaluate(() => window.__FIRE_LANDSCAPE_MQL_CHANGE__(true));
  await page.waitForTimeout(30);
  assert.equal(await page.evaluate(() => window.__MOB_PROBE__.getFeedState().fs), false, "coalescedMediaFlip after exitFs must stay false");

  // Android briefly enters PORTRAIT then bounces back to LANDSCAPE at 450ms.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(450);
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(80);
  assert.equal(await page.evaluate(() => window.__MOB_PROBE__.getFeedState().fs), false, "Android 450ms landscape bounce after exitFs must not re-enter fs");

  // After bounce suppression expires (>1200ms from exitFs), normal rotation auto-enters fs again,
  // and manual feedEnterFs works immediately.
  await page.evaluate(() => window.__MOB_PROBE__.feedEnterFs(true));
  await page.waitForFunction(() => window.__MOB_PROBE__.getFeedState().fs === true);
  await page.evaluate(() => window.__MOB_PROBE__.setFeedFs(false)); // Hardware back exit path
  await page.waitForFunction(() => window.__MOB_PROBE__.getFeedState().fs === false);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(450);
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(80);
  assert.equal(await page.evaluate(() => window.__MOB_PROBE__.getFeedState().fs), false, "Android 450ms bounce after hardware-back setFs(false) must not re-enter fs");

  // Bounce back to LANDSCAPE within <1200ms, then receive delayed mql.change after >1200ms -> must stay non-fullscreen.
  await page.evaluate(() => window.__MOB_PROBE__.feedEnterFs(true));
  await page.waitForFunction(() => window.__MOB_PROBE__.getFeedState().fs === true);
  await page.evaluate(() => window.__MOB_PROBE__.feedExitFs());
  await page.waitForFunction(() => window.__MOB_PROBE__.getFeedState().fs === false);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(700);
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(550);
  await page.evaluate(() => window.__FIRE_LANDSCAPE_MQL_CHANGE__(true));
  await page.waitForTimeout(50);
  assert.equal(
    await page.evaluate(() => window.__MOB_PROBE__.getFeedState().fs),
    false,
    "delayed mql.change after suppressed <1200ms bounce must not re-enter fs",
  );

  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(800);
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForFunction(() => window.__MOB_PROBE__.getFeedState().fs === true);
  console.log("✓ useFeedViewport guards !active, exits fs on inner->outer fold, and suppresses Android 450ms exit bounce");

  assert.deepEqual(errors, []);
  console.log("PASS: mobile-orientation");
} finally {
  if (browser) await browser.close();
  await vite.close();
}
