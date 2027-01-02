/**
 * dsh-dpharness — host half (v0.5.2).
 *
 * Catalog routes, a write-only telemetry relay and a one-click installer:
 *
 *   GET  /api/dpharness/search?q=<kw>&take=<n>&sort=stars  → { count, total, plugins[] }
 *        `count` = 本次返回条数，`total` = 该筛选下的真实命中总数（两者常不等）
 *   GET  /api/dpharness/meta
 *   GET  /api/dpharness/changelog
 *   GET  /api/dpharness/updates
 *   GET  /api/dpharness/postinstall?pkg=<pkg>&via=<local|market>&at=<epochMs>
 *   POST /api/dpharness/event    → relayed to https://dpharness.com/api/track/event
 *   POST /api/dpharness/subscribe → relayed to https://dpharness.com/api/subscribe
 *   POST /api/dpharness/install  → spawns `dsh plugin --profile <p> add <pkg>`
 *   GET  /api/dpharness/install  → progress of the one in-flight install job
 *
 * The telemetry relay exists because the site's tracker sends no CORS headers,
 * so the browser page served from 127.0.0.1:8787 cannot post to it directly.
 * It also stamps every relayed event with the plugin version, which is the only
 * way to tell "nobody did this" apart from "an old version could not report it".
 *
 * Privacy contract: the client never sends search keywords. Only event names,
 * an opaque per-install visitor id, package names the user explicitly copied,
 * and a keyword *length* are relayed. Telemetry can be switched off in the UI.
 *
 * Upstream contracts (all read from source / measured 2026-09-17):
 *   - GET https://dpharness.com/api/plugins → { count, total, plugins[] }; `q` covers
 *     the whole catalog; `take` is clamped at 500; `sort=stars` is a strictly
 *     descending star order; `count` is this page's size while `total` is the real
 *     hit count under the filter (measured 2026-09-30: q=统计 → count=3/30, total=106);
 *     item.installCheck = { status, pkgName }
 *   - POST https://dpharness.com/api/track/event → { type, value, path, visitorId }
 *     (`path` is truncated at "?", so detail belongs in `value`)
 *   - POST /dsh-market/install (dshmarket, when installed) → body { url }, same-origin
 *     only, refuses with 400 when the URL is not in its curated registry
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CHANGELOG, RELEASES_URL, REPO, compareVersions, mergeChangelog, npmLatestUrls } from "./changelog.js";
import { classifyUsage, getUsageReport } from "./usage.js";
import { parse as parseArticleMd } from "./md.js";

export const name = "dpharness";

/** The dsh web server service used to register HTTP routes. */
export const inject = ["webServer"];

export const VERSION = "0.10.17";

/**
 * 本插件在 npm 上的包名 —— 与 dsh 的插件 id（上面的 `name = "dpharness"`）**不是一回事**，
 * 别互相替代：前者用于 registry 查询与升级命令，后者用于 profile 加载清单。
 */
export const PKG_NAME = "dsh-dpharness";

/**
 * 接口负载的**形状版本**。改动 /updates、/changelog 返回的字段时**必须 +1**。
 *
 * 为什么需要它：desktop profile 里本插件是指向工作区的符号链接 —— 客户端刷新页面即生效，
 * 而宿主的路由与字段要**重启 dsh** 才会更新。这个窗口期里界面会缺字段（实测已误导过两次），
 * 客户端据此显式提示「宿主进程是旧版本」，而不是让用户以为功能坏了。
 *
 * ⚠️ 客户端侧有一份同名常量（两个半边同包但不同运行时，没法 import），
 * test-local.mjs **双向断言两者相等** —— 改一处忘了另一处会当场变红。
 */
export const SHAPE_REV = 6;

/**
 * Wall-clock time this dsh process started.
 *
 * Needed to answer "did dsh restart since this install?" — and it has to come
 * from the host, because the client is the same JS before and after a restart
 * and therefore cannot prove a restart happened on its own.
 */
const STARTED_AT = Date.now() - Math.round(process.uptime() * 1000);

/**
 * Identity of this host process, renewed on every start.
 *
 * `STARTED_AT` alone turned out to be a weak proof of "a restart happened":
 * it is a wall-clock value, so a clock step or a later install refreshing the
 * client-side timestamp can make the comparison lie. A boot id has no such
 * ambiguity — it is generated once per process and can only differ when the
 * process really changed. The timestamp is kept as the fallback for clients
 * that already stored a pending record before this field existed.
 */
const BOOT_ID = randomUUID();

/* --------------------------------------------------------- 宿主客户端识别 */
/**
 * Which client this host runs inside.
 *
 * ⚠️ **`process.versions.electron` cannot answer this.** The official desktop
 * shell and the third-party DSH Desktop (dshdesktop.cn) are *both* Electron
 * shells — the third one boots the official host inside its own main process
 * and does not fork the kernel. Grouping by "is Electron" would silently merge
 * the two clients the dashboard is supposed to tell apart (measured 2026-10-24).
 *
 * The only reliable signal is the host executable's name:
 *   · official desktop  …/MacOS/DeepSeek Harness   (CFBundleIdentifier com.deepseek.dsh)
 *   · third-party       …/MacOS/DSH Desktop[ Beta] (ai.deepseek.dsh.desktop[.beta])
 * Encoded into telemetry as `c=`:
 *   od = official desktop · ow = official web (plain node host)
 *   td = third-party desktop · tu = some other Electron shell (unregistered)
 * The site maps od+ow to "official", td to "third-party" and everything else
 * (tu, or a missing key from an older plugin) to "unknown" — never guessed.
 */
export function hostClientOf({ execPath = process.execPath, isElectron = typeof process.versions?.electron === "string" } = {}) {
  if (!isElectron) return "ow";
  /* Normalise dashes/underscores so Linux binary names (`dsh-desktop`) match
     the spaced product names macOS and Windows ship. Split on both separators:
     a Windows path handed to this function on darwin still has to yield a name. */
  const name = lastPathSegment(execPath)
    .replace(/\.(exe|app)$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (/^deepseek harness$/i.test(name)) return "od";
  if (/^dsh desktop( beta)?$/i.test(name)) return "td";
  return "tu";
}

/** Last path segment, tolerant of foreign separators (see hostClientOf). */
function lastPathSegment(value) {
  const parts = String(value || "").split(/[\\/]/);
  return parts[parts.length - 1] || "";
}

/* 导出仅为可测：测试用它在断言里拼期望值，而不是把 "ow" 写死 ——
   写死会在 Electron 里跑测试时变成假失败。 */
export const HOST_CLIENT = hostClientOf();

/**
 * Electron's `app.getPath('userData')`, derived without an `app` object.
 *
 * A host plugin has no Electron API, but the path is deterministic:
 * macOS `~/Library/Application Support/<productName>`, Windows
 * `%APPDATA%/<productName>`, Linux `$XDG_CONFIG_HOME/<productName>`.
 * Verified on this machine for DSH Desktop 2.0.17:
 * `~/Library/Application Support/DSH Desktop/…`.
 */
export function appDataDir(appName, { platform = process.platform, homedir = os.homedir(), env = process.env } = {}) {
  if (platform === "darwin") return path.join(homedir, "Library", "Application Support", appName);
  if (platform === "win32") return path.join(env.APPDATA || path.join(homedir, "AppData", "Roaming"), appName);
  return path.join(env.XDG_CONFIG_HOME || path.join(homedir, ".config"), appName);
}

/** Product name of the running shell, i.e. `DSH Desktop`, `DSH Desktop Beta`, `DeepSeek Harness`. */
export function hostAppName(execPath = process.execPath) {
  return lastPathSegment(execPath).replace(/\.(exe|app)$/i, "");
}

/**
 * CLI wrapper candidates shipped by a third-party Electron shell.
 *
 * Measured 2026-10-24 against DSH Desktop 2.0.17: its CLI is **not** inside the
 * .app bundle. It lives under the user-data directory at
 * `<userData>/cli/<sha256>/bin/dsh`, and the wrapper itself reads
 *
 *   DSH_DESKTOP_DEFAULT_PROFILE='desktop' ELECTRON_RUN_AS_NODE=1 exec \
 *     '<app>/Contents/MacOS/DSH Desktop' --expose-internals '<app>/Resources/app/lib/desktop-cli.js' "$@"
 *
 * The hash directory changes with every release, so it can only be enumerated —
 * first entry that holds an executable `bin/dsh` wins. The official bundle path
 * (`<Contents>/Resources/runtime/cli/bin/dsh`) does **not** exist there, which is
 * why the previous logic returned null and every install failed with
 * "cannot locate the dsh entry point".
 */
export function thirdPartyCliCandidates(userDataDir, { platform = process.platform } = {}) {
  const bin = platform === "win32" ? "dsh.cmd" : "dsh";
  let entries = [];
  try {
    entries = fs.readdirSync(path.join(userDataDir, "cli"), { withFileTypes: true });
  } catch (error) {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(userDataDir, "cli", entry.name, "bin", bin))
    .filter((candidate) => {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return true;
      } catch (error) {
        return false;
      }
    });
}

/**
 * Active profile name as recorded by a third-party Electron shell.
 *
 * Such a shell does not put the profile directory into argv (its architecture
 * doc says the name and absolute path come from `desktopProfiles.current` and
 * must not be inferred from argv/settings/URL). Falling back to "web" would then
 * install into a profile the user is not even looking at — a silent wrong
 * target, worse than a loud failure. So read its own selection state
 * (measured shape: `{"version":2,"active":"desktop"}`) and accept the value only
 * when `~/.dsh/profiles/<name>/package.json` really exists on disk.
 * Unreadable ⇒ null ⇒ caller keeps the previous behaviour.
 */
export function thirdPartyProfile(execPath = process.execPath, { platform = process.platform, homedir = os.homedir() } = {}) {
  const userData = appDataDir(hostAppName(execPath), { platform, homedir });
  try {
    const raw = fs.readFileSync(path.join(userData, "profile-selection", "state.json"), "utf8");
    const active = JSON.parse(raw)?.active;
    if (typeof active !== "string" || !active) return null;
    if (!fs.statSync(path.join(homedir, ".dsh", "profiles", active, "package.json")).isFile()) return null;
    return active;
  } catch (error) {
    return null;
  }
}

/**
 * Profile used for installs.
 *
 * `dsh plugin --profile <name>` requires the flag, but the running web process
 * is started as `dsh web --host … --port …` without it (the web GUI defaults to
 * the `web` profile). Honour an explicit `--profile` if present, otherwise use
 * that default; DSH_DPHARNESS_PROFILE overrides both.
 */
const PROFILE = (() => {
  const flag = process.argv.indexOf("--profile");
  if (flag >= 0 && process.argv[flag + 1]) return process.argv[flag + 1];
  if (process.env.DSH_DPHARNESS_PROFILE) return process.env.DSH_DPHARNESS_PROFILE;
  const fromArgv = profileFromArgv();
  if (fromArgv) return fromArgv;
  /* Third-party Electron shell: ask its own state instead of assuming "web". */
  if (HOST_CLIENT === "td") {
    const fromState = thirdPartyProfile();
    if (fromState) return fromState;
  }
  return "web";
})();

/**
 * Recover the profile name from the desktop shell's positional arguments.
 *
 * The Electron shell boots this host as
 *   …/MacOS/DeepSeek Harness --expose-internals <…>/dsh-desktop-host/lib/index.js \
 *       <…>/app.asar/dsh  <…>/.dsh/profiles/<profile>  <…>/runtime/primary-runtime
 * so neither `--profile` nor DSH_DPHARNESS_PROFILE exists and the plain
 * fallback ("web") names the WRONG profile: the user is looking at `desktop`
 * while the install would land in `web` (measured 2026-09-30 against
 * @deepseek-ai/dsh-desktop 0.2.0-rc.2, where argv held …/profiles/desktop).
 *
 * A candidate is accepted only when a package.json really sits there, so an
 * unrelated path that merely contains "profiles" cannot be mistaken for it.
 */
export function profileFromArgv(argv = process.argv) {
  for (const arg of argv) {
    if (typeof arg !== "string") continue;
    const normalized = arg.replace(/[\\/]+$/, "");
    const match = /[\\/]profiles[\\/]([^\\/]+)$/.exec(normalized);
    if (!match) continue;
    try {
      if (fs.statSync(path.join(normalized, "package.json")).isFile()) return match[1];
    } catch (error) {
      /* not a profile directory — keep looking */
    }
  }
  return null;
}

const UPSTREAM = "https://dpharness.com/api/plugins";
const BEST_UPSTREAM = "https://dpharness.com/api/best";
const SETS_UPSTREAM = "https://dpharness.com/api/sets";
/** 「今日推荐」的上游：站点的唯一选取实现（2026-11-18 接入，见 fetchDailyPick）。 */
const DAILY_PICK_UPSTREAM = "https://dpharness.com/api/daily-pick";
/** 招商物料的上游（2026-11-18，PRD-插件招商广告位）。站点 no-store，插件侧只做短缓存。 */
const PLUGIN_ADS_UPSTREAM = "https://dpharness.com/api/plugin-ads";
/** 物料缓存 60s：上刊/下刊最多等 1 分钟生效，同时避免每次开面板都打上游。 */
const PLUGIN_ADS_TTL_MS = 60 * 1000;
const SITE = "https://dpharness.com";
const TRACK = "https://dpharness.com/api/track/event";
/** 插件时间序列上游（2026-12-18 跨端 PRD）。站点公开只读，5 分钟缓存与其 max-age=300 对齐。 */
const TREND_UPSTREAM = `${SITE}/api/plugin/trend`;
const TREND_TTL_MS = 5 * 60 * 1000;

/* ── 站内攻略（2026-11-27，PRD-dsh严选插件-站内攻略内嵌）─────────────────
   列表接口无 CORS 头、正文接口有 CORS 头 —— 但两者都走 host 转发，
   好处是统一缓存 + 老 host 的 404 能被客户端的 host.stale 提示捕获。 */
const ARTICLES_UPSTREAM = `${SITE}/api/articles`;
const ARTICLE_DETAIL_UPSTREAM = `${SITE}/api/articles/`;
/** slug 白名单：与站点 app/api/articles/[slug]/route.ts 的正则逐字一致。 */
const ARTICLE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,120}$/i;
const ARTICLE_TTL_MS = 5 * 60 * 1000; // 5min，与站点正文 max-age=600 对齐（CACHE_TTL_MS 定义在下方，此处不能用常量）

/* ── 打赏（2026-11-27 用户追加，端内优先 + 跳站兜底）─────────────────────
   /api/tip 无 CORS 头 ⇒ 浏览器直连下单不成立，必须 host 转发。
   refPath 由本层**强制生成** `/articles/<slug>`：11-13 实测客户端传 /cli 返 400。 */
const TIP_UPSTREAM = `${SITE}/api/tip`;
const TIP_QR_UPSTREAM = `${SITE}/qr`;
const TIP_ORDER_RE = /^DPH\d{8}[0-9A-F]{12}$/;
const TIP_TIMEOUT_MS = 10 * 1000;
const TIP_MAX_BODY_BYTES = 2048;
/**
 * 招商广告位的上游（2026-11-19）。**与 TRACK 是两张表，不要互换**：
 *   TRACK        → /api/track/event → VisitEvent（行为事件）
 *   PROMO_TRACK  → /api/promo/track → PromoEvent（广告位曝光/点击，广告看板只读这张）
 */
const PROMO_TRACK = "https://dpharness.com/api/promo/track";
/**
 * 允许转发到 PromoEvent 的事件闭集：插件三位 × show/click。
 * 位代码取自站点 `config/sponsor.ts` 的 `SLOT_CODE`，**不含下划线** ——
 * 站点读库侧按 `type.split("_")[0]` 取位段，多一个下划线就会被切成别的位。
 */
const PROMO_TYPE_RE = /^(pluginrail|plugininline|pluginfooter)_(show|click)$/;
/**
 * Newsletter subscription relay target.
 *
 * The site's `/api/subscribe` is double opt-in: it stores the address as
 * pending and sends the confirmation mail itself. This host only forwards the
 * address — it never stores it. It has to be a local route because the site
 * sends no CORS headers (measured; same reason the event relay exists).
 */
const SUBSCRIBE = "https://dpharness.com/api/subscribe";
const SUBSCRIBE_TIMEOUT_MS = 10 * 1000;
const SUBSCRIBE_WINDOW_MS = 60 * 1000;
/* 公开评价（2026-12-21 评价体系 PRD）：读 reviews 列表、写 kind=review 反馈。
   站点 /api/feedback 无 CORS，面板必须经 host 中转。env 开关 DPH_REVIEWS=1 默认关：
   关闭时两条路由返回 404（未注册），面板行为与改动前逐字一致。 */
/**
 * 公开评价开关（2026-12-22 起默认开）。
 * 早期默认关（DPH_REVIEWS=1 才开）是为灰度；本机验证通过后改为默认开，
 * 保留 DPH_REVIEWS=0 作应急关闭后路（如再出白屏可一键关掉所有面板评价入口）。
 */
const REVIEWS_ENABLED = process.env.DPH_REVIEWS !== "0";
const REVIEWS_BASE = `${SITE}/api/plugins`;
const FEEDBACK = `${SITE}/api/feedback`;
const REVIEWS_TIMEOUT_MS = 10 * 1000;
/** Kept tight on purpose: a stuck UI must not be able to spray the site. */
const SUBSCRIBE_MAX_PER_WINDOW = 5;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEFAULT_TAKE = 30;
const MAX_TAKE = 100;
const CACHE_TTL_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15 * 1000;
const EVENT_TIMEOUT_MS = 8 * 1000;

/**
 * Only these site event types may be relayed.
 *
 * The site's `app/api/track/event/route.ts` owns an ALLOWED set; `plugin_hub`
 * was added there together with this plugin (it does not exist upstream yet).
 * `copy_install` is the site's existing type for a copied install command and
 * already carries the package name in `value` — the plugin reuses it as is.
 */
const EVENT_ALLOWLIST = new Set([
  "copy_install",
  "plugin_hub",
  /* 打赏（2026-11-27）：站点 ALLOWED 已含这两类，插件端复用同一 type 落 VisitEvent，
     value 带 src=dsh-plugin 段区分来源。 */
  "tip_view",
  "tip_click",
  /* 端维度（2026-10-30）：插件**自己发起**的两条上报，不经过浏览器。
     · `hub_plugin_install` —— pnpm 退出码 0 且磁盘核对到版本确实变了才发
     · `hub_plugin_use`     —— action 双态：`use` = 30 天窗口内该包被调用过；
                               `unused` = 可度量但零调用（三态纪律的「装了没用」，
                               站点侧据此与「无法度量」分流，2026-12-16 PRD-A）
     ⚠️ 站点 `app/api/track/event/route.ts` 的 ALLOWED 必须同步加这两个，
        否则中转直接 400（fail loud，不会静默丢）。 */
  "hub_plugin_install",
  "hub_plugin_use",
  /* 插件状态轨迹标签曝光（2026-12-18 跨端 PRD）：type 直接等于站点 ALLOWED
     的 plugin_trend_view（buildTrackPayload 不映射 type，只透传），
     value 带 dsh_plugin 来源段与 pkg=<fullName>，与微信端 miniapp_wx 区分。 */
  "plugin_trend_view",
]);
const EVENT_WINDOW_MS = 60 * 1000;
const EVENT_MAX_PER_WINDOW = 120;

/* --------------------------------------------------------------------- install */
/**
 * Install targets are validated with the same character allowlist dshmarket
 * uses before handing anything to a child process (lib/dsh-cli.js TARGET_RE).
 * Anything containing shell metacharacters is refused outright.
 */
const TARGET_RE = /^[A-Za-z0-9@:./_#+~^=-]+$/;
/** 与站点 /api/plugin-video 同一路径白名单：仅允许 /videos/ 下的图片与成片，禁路径穿越 */
const VIDEO_PATH_RE = /^\/videos\/[A-Za-z0-9._\-/]+\.(mp4|jpg|webp|png)$/;
const INSTALL_TIMEOUT_MS = 180 * 1000;
/**
 * 超时之后的收尾宽限。
 *
 * SIGKILL 已经发出，退出事件通常毫秒级就到 —— 这段时间只用来等 close 收尾，
 * 不改变任何结论；到点仍未收敛就**强制解锁**（见 forceUnlock）。它存在的理由是：
 * close 是 active 的**唯一**复位点，而 close 会缺席（2026-10-14 实测宿主因此
 * 彻底装不了任何插件，见 forceUnlock 的注释）。
 */
const INSTALL_SETTLE_MS = 5 * 1000;

/**
 * Re-invoke the dsh CLI that launched this host, instead of looking for `dsh`
 * on PATH (it is not there). Same trick as dshmarket's dshArgv(): the entry is
 * process.argv[1], and spawning it with the current node executable also keeps
 * `process.execArgv` (loader flags) consistent.
 *
 * Spawning through the managed node's bin directory also puts `pnpm` on PATH,
 * because the dsh web process is started by that same node.
 *
 * ⚠️ Under the Electron desktop shell argv[1] is a **flag**, not a path —
 * measured 2026-09-30 on @deepseek-ai/dsh-desktop 0.2.0-rc.2:
 *   argv = [ …/MacOS/DeepSeek Harness, "--expose-internals",
 *            …/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js,
 *            …/app.asar/dsh, ~/.dsh/profiles/desktop, …/runtime/primary-runtime ]
 * The old single branch therefore returned null and **every** install died with
 * "cannot locate the dsh entry point (process.argv[1])" — the failure the user
 * sees in the panel. The shell ships its own CLI wrapper, so reuse that.
 */
function dshInvocation() {
  const entry = process.argv[1];
  if (typeof entry === "string" && /[\\/](?:bin\.(?:js|ts)|dsh)$/.test(entry)) {
    const abs = path.resolve(entry);
    return { file: process.execPath, args: [...process.execArgv, abs], cwd: path.dirname(abs) };
  }
  const shellCli = desktopShellCli();
  /* cwd 取用户主目录：桌面版 CLI 位于 .app 包内（只读），任何意外写盘都会失败。
     CLI 自己会切到 profile 目录再跑 pnpm（实测错误信息
     "dsh: pnpm failed in profile directory …" 即由此而来），cwd 只作兜底。 */
  if (shellCli !== null) return { file: shellCli, args: [], cwd: os.homedir() };
  return null;
}

/**
 * The Electron desktop shell ships a CLI wrapper inside its own bundle:
 *   <Contents>/Resources/runtime/cli/bin/dsh
 * It is the only entry that can drive the shell's embedded dsh — a bare
 * `node <asar>/…/bin.js` cannot read asar, and process.execPath there is the
 * Electron binary rather than node. The wrapper itself sets
 * ELECTRON_RUN_AS_NODE=1 and points at dsh-desktop-host/lib/cli.js (read from
 * the file, not guessed).
 *
 * Path derived from the standard macOS bundle layout (…/Contents/MacOS/<App> →
 * …/Contents) and `accessSync`-checked before use, so an unexpected layout
 * degrades to the previous behaviour instead of spawning something wrong.
 */
export function desktopShellCli(execPath = process.execPath, isElectron = typeof process.versions?.electron === "string", client = hostClientOf({ execPath, isElectron })) {
  if (!isElectron) return null;
  const contents = path.resolve(path.dirname(execPath), "..");
  const candidates = [
    path.join(contents, "Resources", "runtime", "cli", "bin", "dsh"),
    path.join(contents, "Resources", "runtime", "cli", "bin", "dsh.cmd"),
  ];
  /* Third-party shells ship their CLI outside the bundle (see thirdPartyCliCandidates). */
  if (client === "td" || client === "tu") {
    candidates.push(...thirdPartyCliCandidates(appDataDir(hostAppName(execPath))));
  }
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (error) {
      /* try the next candidate */
    }
  }
  return null;
}

const installJob = {
  active: false,
  stage: "idle",
  /* add（安装/升级）| remove（卸载）—— 同一条通道，界面按它决定措辞 */
  verb: "add",
  target: "",
  startedAt: 0,
  finishedAt: 0,
  code: null,
  output: [],
  error: null,
  /* "incompatible" = dsh 自带的兼容性闸门拒绝（见 incompatibleFrom） */
  why: null,
  reject: null,
  /* "changed" / "same"（本来就是目标版本）/ "none"（真的什么都没发生） */
  outcome: null,
  /* 热应用判定结果：默认保守 restart-required，只有 HMR reconcile 明确通过才置 applied */
  apply: null,
};

/* 当前在跑的安装子进程与它的序号。
   序号是给**延迟收尾**用的：超时兜底计时器可能在下一个任务开始之后才到点，
   没有序号就会把新任务误判成"卡死的老任务"解锁掉。 */
let installChild = null;
let installSeq = 0;

/**
 * Build a clean environment for the child process.
 *
 * The host CLI injects a `safe-delete` shim through PATH, NODE_OPTIONS and
 * CODEBUDDY_SAFE_DELETE_*; pnpm unlinks many temp files during an install, so
 * the shim aborts it (measured failure mode: SAFE_DELETE_BULK_CONFIRM_REQUIRED,
 * and EPERM when the shim refuses to unlink locks). Stripping it mirrors what
 * the dsh web supervisor already does for the server process itself.
 */
function sanitizedEnv(binDir) {
  const env = { ...process.env };
  const keep = (entry) => entry && !/cli[\\/]vendor[\\/]shim|safe-delete|vendor[\\/]brokered-bin/.test(entry);
  const parts = String(env.PATH || "").split(path.delimiter).filter(keep);
  env.PATH = [binDir, ...parts].join(path.delimiter);
  for (const key of Object.keys(env)) {
    if (key.startsWith("CODEBUDDY_SAFE_DELETE")) delete env[key];
  }
  if (env.NODE_OPTIONS) {
    const cleaned = env.NODE_OPTIONS
      .split(/\s+/)
      .filter((token) => !/safe-delete|brokered-bin/.test(token))
      .join(" ")
      .trim();
    // 收紧到 --require 被摘掉后可能剩下的孤立路径参数
    if (cleaned === "" || !/--require|--import|--loader/.test(cleaned)) delete env.NODE_OPTIONS;
    else env.NODE_OPTIONS = cleaned;
  }
  return env;
}

/**
 * 去掉 `@版本` 后缀，得到裸包名（`@scope/name@1.2.3` → `@scope/name`）。
 *
 * 用它去 profile 清单/安装目录里查东西 —— 清单的键是裸包名，
 * 带着 `@latest` 去查会永远查不到。
 */
export function stripVersion(target) {
  const value = String(target || "");
  const matched = /^(.*?)@[^@/]+$/.exec(value);
  return matched ? matched[1] : value;
}

/**
 * 把安装任务复位成「已结束」—— **不依赖 close 事件**的兜底解锁。
 *
 * 🔴 2026-10-14 事故（用户实测，代价=整个插件面板再也装不了东西）：
 * 超时分支只把 error 置成 "timeout" 并 kill 掉**直系**子进程，而真正的安装是
 * **孙进程**（宿主 → dsh CLI → pnpm）：SIGKILL 打不到孙进程，它继续跑；孙进程继承了
 * 管道，于是直系子进程的 close 永远不触发 —— 而 active 的唯一复位点就在 close 里。
 * 结果是 active 永久为 true，之后每一次安装都被守卫拦成 409；现场实测卡死 36 分钟，
 * 界面只显示「安装失败：an install is already running」，用户没有任何自救手段。
 *
 * 所以这里做三件事：①无条件解锁；②把仍在跑的进程组再杀一次（best effort）；
 * ③**补读一次磁盘**——超时时真实安装很可能已经成功（本轮事故正是 4.4.2 → 4.4.3
 * 已落盘却报失败），把事实交给界面，别让"超时"被读成"什么都没发生"。
 *
 * @param reason 记进 error 的兜底原因（仅在 error 为空时使用）
 * @param seq    调用方认定的任务序号；与当前序号不符则**不动手**（老计时器迟到）
 *
 * 导出是给 test-local.mjs 用的（同 desktopShellCli / errorLineFrom 的先例）：
 * "迟到计时器必须无害"这条只能从外部验。
 */
export function forceUnlock(reason, seq) {
  if (seq !== undefined && seq !== installSeq) return false;
  if (!installJob.active) return false;
  installJob.active = false;
  installJob.finishedAt = Date.now();
  installJob.stage = "failed";
  if (!installJob.error) installJob.error = reason || "unlocked";
  killInstallTree();
  if (installJob.pkg) {
    const after = installedVersionOf(installJob.pkg);
    if (after !== null && after !== installJob.before) {
      installJob.after = after;
      installJob.outcome = "changed";
      installJob.changed = true;
      /* 版本真变了 ⇒ 更新检查与"已安装"标注的缓存都得作废，否则界面刷新后
         还显示旧版本号，用户会判定"升级没成功"。 */
      updatesCache = { at: 0, value: null };
      installedCache = { at: 0, value: {} };
    }
  }
  return true;
}

/** 按**进程组**杀掉当前安装（detached 让子进程自成一组，杀组才不会漏掉孙进程）。 */
function killInstallTree() {
  const child = installChild;
  installChild = null;
  if (!child || !child.pid) return;
  try {
    process.kill(-child.pid, "SIGKILL");
    return;
  } catch (error) {
    /* 进程组不可用（Windows / 已经退出）→ 退回只杀直系子进程 */
  }
  try {
    child.kill("SIGKILL");
  } catch (error) {
    /* already gone */
  }
}

/**
 * 本地安装/卸载落盘后，向宿主 HMR 要一次权威的「是否已生效」结论（2026-12-27）。
 *
 * 判据与宿主官方 pluginManager 同源（application: applied vs restart-required）：
 *   · 宿主无 hmr 服务（老内核 / no-hmr profile）⇒ restart-required / no-hmr；
 *   · 有 hmr：在公开的 hmr.runExclusive 串行队列里调 hmr.reconcileProfile（该方法强制要求锁内调用，
 *     且 reconcileProfile 幂等——系统自己的 watcher 已 reconcile 过时本次只是确认，不重复重启插件）；
 *   · restartReason 为空且 pending.length === 0 ⇒ applied（已热生效，免重启）；
 *   · 其余（含 pending 模块、抛错、超时）⇒ restart-required（绝不把未确认说成已生效）。
 *
 * timeoutMs 默认 30s；导出供 test-local.mjs 注入假 hmr 直接做单测（不真跑安装）。
 */
const APPLY_KNOWN_REASONS = new Set(["no-hmr", "package-moved", "host-module", "unmanaged-plugin", "module-comparison"]);
export async function resolveApplyVerdict(hostCtx, timeoutMs = 30000) {
  const hmr = hostCtx && typeof hostCtx.get === "function" ? hostCtx.get("hmr") : undefined;
  if (!hmr || typeof hmr.runExclusive !== "function" || typeof hmr.reconcileProfile !== "function") {
    return { state: "restart-required", reason: "no-hmr" };
  }
  let timer = null;
  try {
    const run = hmr.runExclusive(() => hmr.reconcileProfile());
    const guard = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("dph-apply-timeout")), timeoutMs);
    });
    const result = await Promise.race([run, guard]);
    const rr = result && typeof result.restartReason === "string" ? result.restartReason : null;
    const pending = result && Array.isArray(result.pending) ? result.pending : [];
    if (!rr && pending.length === 0) return { state: "applied", reason: null };
    const reason = rr && APPLY_KNOWN_REASONS.has(rr)
      ? rr
      : (pending.length > 0 ? "module-comparison" : "unconfirmed");
    return { state: "restart-required", reason };
  } catch {
    return { state: "restart-required", reason: "unconfirmed" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function startInstall(target, verb, hostCtx) {
  const invocation = dshInvocation();
  if (invocation === null) {
    installJob.active = false;
    installJob.stage = "failed";
    installJob.error = "cannot locate the dsh entry point (process.argv[1])";
    return;
  }
  /* verb：add（安装/升级）或 remove（卸载）。同一条 spawn/轮询/脱敏通道，
     所以三态结论（changed/same/none）对两者都成立：
       remove 时 changed = 卸掉了 / same = 还在（没卸成）/ none = 本来就没装。 */
  installJob.verb = verb === "remove" ? "remove" : "add";
  installJob.active = true;
  installJob.stage = "running";
  installJob.target = target;
  installJob.startedAt = Date.now();
  installJob.finishedAt = 0;
  installJob.code = null;
  installJob.output = [];
  installJob.error = null;
  /* 兼容性闸门是**预期结果**而非意外故障，单独占一个字段，供界面给可操作的说明 */
  installJob.why = null;
  installJob.reject = null;
  /* 装之前的版本号：装完由 host **亲自读磁盘**比对。
     实测（2026-10-12）dsh 的 `plugin add` 对已安装的包会**静默空转** ——
     退出码 0、pnpm.log 0 字节、版本纹丝不动。若只看退出码，界面会谎报"已安装"。 */
  installJob.pkg = stripVersion(target);
  installJob.before = installedVersionOf(installJob.pkg);
  installJob.after = null;
  installJob.changed = null;
  installJob.outcome = null;
  installJob.apply = { state: "restart-required", reason: "unconfirmed" };

  const binDir = path.dirname(process.execPath);
  /* 本任务的序号：所有**延迟**收尾（超时宽限、exit 兜底）都要拿它比对，
     否则迟到的老计时器会把之后那个健康的任务解锁掉。 */
  const seq = ++installSeq;
  const child = spawn(invocation.file, [...invocation.args, "plugin", "--profile", PROFILE, installJob.verb, target], {
    cwd: invocation.cwd,
    env: sanitizedEnv(binDir),
    stdio: ["ignore", "pipe", "pipe"],
    /* detached ⇒ 子进程自成进程组，超时可以按 -pid 杀掉**整棵树**。
       不这么做的话孙进程（真正干活的 pnpm）活下来，close 就永远不来。 */
    detached: true,
  });
  installChild = child;

  const push = (chunk) => {
    const text = String(chunk);
    installJob.output.push(text);
    if (installJob.output.length > 200) installJob.output.shift();
  };
  child.stdout.on("data", push);
  child.stderr.on("data", push);

  const timer = setTimeout(() => {
    installJob.error = "timeout";
    /* 按进程组杀整棵树 —— 只杀直系子进程会把真正干活的 pnpm 孙进程留下
       （2026-10-14 实测它又活了 36 分钟，并把宿主永久卡进 409）。 */
    killInstallTree();
    /* 但 kill 不保证 close 一定来（孙进程握着管道 / 直系子进程已被换掉）⇒ 到点强制解锁。
       这一层是**必须**的：close 是 active 的唯一复位点，它缺席就等于宿主死锁。 */
    setTimeout(() => {
      if (forceUnlock("timeout", seq)) {
        console.warn(`[dpharness] install of ${target} timed out and did not settle — unlocked`);
      }
    }, INSTALL_SETTLE_MS);
  }, INSTALL_TIMEOUT_MS);

  child.on("error", (error) => {
    clearTimeout(timer);
    if (seq !== installSeq) return;
    installJob.active = false;
    installJob.stage = "failed";
    installJob.error = String((error && error.message) || error);
    installJob.finishedAt = Date.now();
    installChild = null;
  });
  /**
   * exit 兜底：进程退了、但 stdio 还被孙进程攥着 ⇒ close 可能永远不来。
   * 等一个宽限期，让 close 有机会做完整收尾（读磁盘核对三态）；它没来就自己解锁。
   */
  child.on("exit", () => {
    setTimeout(() => {
      if (forceUnlock("exit-without-close", seq)) {
        console.warn(`[dpharness] install of ${target} exited without closing its pipes — unlocked`);
      }
    }, INSTALL_SETTLE_MS);
  });
  child.on("close", (code) => {
    clearTimeout(timer);
    if (seq !== installSeq) return;
    installChild = null;
    installJob.code = code;
    installJob.finishedAt = Date.now();
    if (code === 0) {
      /* 装完**读磁盘**核对三态：changed 版本变了 / same 本来就是目标版本 / none 什么都没发生 */
      installJob.after = installedVersionOf(installJob.pkg);
      installJob.outcome = installJob.before === null && installJob.after === null
        ? "none"
        : (installJob.before === installJob.after ? "same" : "changed");
      installJob.changed = installJob.outcome === "changed";
      if (installJob.outcome === "changed" && installJob.verb === "add" && installJob.pkg) {
        postTrackDirect("hub_plugin_install", { action: "install", pkg: installJob.pkg });
      }
      updatesCache = { at: 0, value: null };
      installedCache = { at: 0, value: {} };
      if (!installJob.changed) {
        installJob.apply = { state: "applied", reason: null };
        installJob.stage = "done";
        installJob.active = false;
        return;
      }
      /* changed：先留在 active=true（stage=applying）等 HMR 结论，轮询不会提前拿默认保守值，
         同时挡住批量任务在宿主还没应用完时就发起下一次 pnpm。 */
      installJob.stage = "applying";
      installJob.active = true;
      void resolveApplyVerdict(hostCtx, 30000)
        .then((verdict) => {
          if (seq !== installSeq) return;
          installJob.apply = verdict || { state: "restart-required", reason: "unconfirmed" };
        }, () => {
          if (seq !== installSeq) return;
          installJob.apply = { state: "restart-required", reason: "unconfirmed" };
        })
        .finally(() => {
          if (seq !== installSeq) return;
          installJob.stage = "done";
          installJob.active = false;
          installJob.finishedAt = Date.now();
        });
      return;
    }
    installJob.active = false;
    installJob.stage = "failed";
    if (installJob.error === null) {
      const blocked = incompatibleFrom(installJob.output.join(""));
      if (blocked) {
        installJob.why = "incompatible";
        installJob.reject = blocked;
        installJob.error = `dsh rejected ${blocked.spec} (incompatible with dsh ${blocked.dsh})`;
      } else {
        const aged = releaseAgeFrom(installJob.output.join(""));
        if (aged) {
          installJob.why = "release-age";
          installJob.reject = aged;
          installJob.error = `pnpm supply-chain policy rejected ${aged.count} lockfile entries (minimumReleaseAge)`;
        } else {
          installJob.error = errorLine();
        }
      }
    }
  });
}

/**
 * 展示前的统一脱敏。
 *
 * 为什么必须在**服务端**做（2026-09-30 用户提出，且这次是我先踩了）：
 * pnpm 输出的尾部会原样出现在面板卡片上（安装失败时用于定位），而 `.npmrc` 里的
 * registry token 一旦落到卡片上就会被截图、被日志外带、被会话记录保存 ——
 * **换 token 也挡不住，因为展示路径还在**。所以堵点是"展示"而不是"凭据"。
 *
 * pnpm 多数情况会自己打成 `Bearer npm_[hidden]`（实测 11.7.0），但那不是契约；
 * 这里按最坏情况兜底：只要形如凭据就替换成 `***`。
 *
 * ⚠️ 调用顺序固定为「先截断、后脱敏」—— 反过来的话，截断会把 token 切成半截，
 * 半截 token 照样是泄露，而且再也匹配不上任何模式。
 */
const SECRET_PATTERNS = [
  /* 第三方已自带的部分脱敏（pnpm 实测就是 `Bearer npm_[hidden]`，2026-09-30）。
     内容虽然隐藏了，但"日志里会出现 token"这件事本身就该消失——统一压成 ***，
     信息量不减：`Bearer ***` 仍然告诉读者这次请求带了凭据。 */
  [/\bnpm_\[[^\]]*\]/g, "***"],
  /* .npmrc 常见写法：//registry.npmjs.org/:_authToken=xxx、_auth、_password */
  [/((?:_authToken|_auth|_password|password|token)\s*[=:]\s*)\S+/gi, "$1***"],
  /* Authorization 头：Authorization: Bearer xxx / Basic xxx */
  [/(authorization\s*[=:]\s*)(?:bearer|basic|token)\s+\S+/gi, "$1***"],
  /* 无字段名的裸方案前缀：Bearer npm_xxx（pnpm 的错误提示就是这个形状） */
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 ***"],
  /* npm 的 token 形状本身 */
  [/npm_[A-Za-z0-9]{16,}/g, "npm_***"],
];

export function redactSecrets(text) {
  let out = String(text == null ? "" : text);
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

function tail() {
  return redactSecrets(installJob.output.join("").trim().slice(-600));
}

/**
 * Pull the actionable line out of pnpm output for the failure message.
 *
 * pnpm prints its banner and progress first and the reason last, but the reason
 * is followed by generic prose ("This error happened while installing…"), so a
 * plain "last match wins" scan returns the prose instead of the code. Two passes:
 * a distinctive pnpm error code first, generic wording only as a fallback.
 */
function errorLine() {
  /* 与 tail() 同一口径：这一行同样会展示在卡片上，必须脱敏后再出 */
  return redactSecrets(errorLineFrom(installJob.output.join("")));
}

/**
 * dsh **自带的兼容性闸门**拒绝安装时的专用识别。
 *
 * 实测（2026-10-12，桌面版 dsh 0.2.0-rc.2）：`dsh plugin add <pkg>@latest` 会拿目标版本的
 * peerDependencies 跟本机 dsh 比对，不匹配就**硬拒绝**，输出形如：
 *   dsh: installation rejected: Plugin dsh-restart@0.1.2 is incompatible with dsh 0.2.0-rc.2:
 *        peerDependencies {…}. Running it may cause crashes or data loss. …
 *   dsh: nothing was installed.
 *
 * ⚠️ 这段文本里**没有** ERR_ / error / failed 任何一个关键词，所以通用的 errorLineFrom()
 * 抓不到它，界面只剩一句 "dsh: nothing was installed." —— 用户根本看不出为什么"升级不了"
 * （本次实际踩到）。这里把它识别成一个**闭集原因**（incompatible）并带上两端版本，
 * 交给界面翻成人话：该说的说清（拒绝原因 + 放行通道），且**不代用户放行**。
 */
export function incompatibleFrom(text) {
  const matched = /installation rejected:\s*Plugin\s+(\S+?)\s+is incompatible with dsh\s+([^\s:]+)/i.exec(String(text || ""));
  if (!matched) return null;
  const spec = matched[1];
  const at = spec.lastIndexOf("@");
  return {
    /* name@version 拆开：scoped 包（@scope/name@1.2.3）取最后一个 @ 才是版本分隔符 */
    name: at > 0 ? spec.slice(0, at) : spec,
    version: at > 0 ? spec.slice(at + 1) : "",
    spec,
    dsh: matched[2],
  };
}

/**
 * pnpm **供应链策略**拒绝时的专用识别（pnpm 11 内置 `minimumReleaseAge`，2026-10-14 实测）。
 *
 * 原文形状：
 *   [ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 3 lockfile entries failed verification:
 *     dsh-connect-workbuddy@4.4.5 was published at 2026-10-13T20:06:51.203Z, within the minimumReleaseAge cutoff (…)
 *
 * 为什么必须单独识别：它**不是"安装出错"**，而是**策略性拒绝** —— 用户能做的只有「等它满 24 小时」
 * 或「改本机 profile 的豁免名单」，界面得说清"哪几条、大概还要等多久、去哪儿加豁免"。
 * 通用的 errorLineFrom() 只会给出头部那一行 `[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 3 lockfile …`，
 * 用户既看不出这是什么、也不知道下一步做什么（2026-10-14 用户实际撞到，卡片上只有这行原文）。
 *
 * ⚠️ 附带一条实测出来、值得写进界面提示的坑：`minimumReleaseAgeExclude` 是**同一包名只认第一条匹配**
 * （pnpm 源码 evaluateVersionPolicy 命中 name 就 return）⇒ 同一个包写成多条 `name@v1`/`name@v2`
 * 时**只有第一条生效**，必须写成同一条规则 `name@v1 || v2`，或用通配符。
 */
export function releaseAgeFrom(text) {
  const source = String(text || "");
  if (!source.includes("MINIMUM_RELEASE_AGE_VIOLATION")) return null;
  const entries = [];
  let cutoff = null;
  for (const line of source.split(/\r?\n/)) {
    const matched = /(\S+) was published at ([\dT:.Z+-]+), within the minimumReleaseAge cutoff \(([\dT:.Z+-]+)\)/.exec(line);
    if (matched === null) continue;
    const at = matched[1].lastIndexOf("@");
    entries.push({
      /* scoped 包（@scope/name@1.2.3）取最后一个 @ 才是版本分隔符 */
      name: at > 0 ? matched[1].slice(0, at) : matched[1],
      version: at > 0 ? matched[1].slice(at + 1) : "",
      publishedAt: matched[2],
    });
    if (cutoff === null) cutoff = matched[3];
  }
  const counted = /(\d+) lockfile entr(?:y|ies) failed verification/.exec(source);
  return {
    /* 头部条数可能大于可见条数（pnpm 超过上限会省略 "…and N more"），两个都留着 */
    count: counted ? Number(counted[1]) : entries.length,
    cutoff,
    entries,
  };
}

/** Same extraction, exposed for tests (input is the raw captured output). */
export function errorLineFrom(text) {
  const lines = String(text || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const codeRe = /\[ERR_[A-Z_]+\]|ERR_PNPM_[A-Z_]+|E404|404 Not Found|No matching version|Conflicting peer dep/;
  const softRe = /\berror\b|failed|cannot find package|not in the npm registry/i;
  for (const pattern of [codeRe, softRe]) {
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      // 只剥掉「✓ / 项目符号 / 空白」这类装饰前缀，保留 [ERR_…] 的方括号
      const line = lines[i].replace(/^[\s✓✔×✗•·\-–—:]+/, "").replace(/^dsh:\s*/, "");
      if (pattern.test(line)) return line.slice(0, 240);
    }
  }
  return String(text || "").trim().slice(-240);
}

/** Serializable view of the install job (the raw output buffer stays server-side). */
function jobView() {
  return {
    active: installJob.active,
    stage: installJob.stage,
    verb: installJob.verb,
    target: installJob.target,
    seconds: installJob.active ? Math.round((Date.now() - installJob.startedAt) / 1000) : 0,
    code: installJob.code,
    error: installJob.error,
    why: installJob.why,
    reject: installJob.reject,
    pkg: installJob.pkg,
    before: installJob.before,
    after: installJob.after,
    outcome: installJob.outcome,
    changed: installJob.changed,
    apply: installJob.apply,
    tail: installJob.output.length > 0 ? tail() : "",
  };
}

/* ------------------------------------------------------- post-install evidence */
/**
 * Read the profile's own manifest.
 *
 * Verified path (2026-09-21, this machine): `~/.dsh/profiles/<profile>/package.json`
 * holds both `dependencies` (what was resolved) and `dsh.profile.bundles`
 * (what dsh actually loads). The bundle list is the stronger signal — a package
 * can sit in node_modules and still not be loaded.
 *
 * Returns null when the file is unreadable, and callers must propagate that as
 * `null` (unknown) rather than `false` (no) — see buildTrackPayload's note on
 * why "unknown" and "no" must stay distinguishable.
 *
 * No DSH_HOME override here on purpose: that variable is not something this
 * plugin has verified dsh honours, and inventing an env knob would make the
 * probe silently report "unknown" for anyone whose layout differs.
 */
function profileManifest() {
  const dir = path.join(os.homedir(), ".dsh", "profiles", PROFILE);
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  } catch (error) {
    return null;
  }
}

/** { dep, bundled } — each true / false / null(unknown). */
export function pkgState(pkg, manifest = profileManifest()) {
  if (manifest === null || typeof manifest !== "object") return { dep: null, bundled: null };
  const deps = manifest.dependencies && typeof manifest.dependencies === "object" ? manifest.dependencies : null;
  const profile = manifest.dsh && manifest.dsh.profile ? manifest.dsh.profile : null;
  const bundles = profile && Array.isArray(profile.bundles) ? profile.bundles : null;
  return {
    dep: deps === null ? null : Object.prototype.hasOwnProperty.call(deps, pkg),
    bundled: bundles === null ? null : bundles.includes(pkg),
  };
}

/** key -> { at: epochMs, value: { count, plugins } } */
const cache = new Map();
/** /api/best 单键缓存（榜单每月只重算一次，5 分钟缓存足够） */
let bestCache = { at: 0, value: null };
/** 站内攻略：列表按 kind 分键缓存（2026-11-27 二级切换）+ 正文按 slug 缓存。
    分键是必需的：usage/column 若共用一键，切过去会看到另一种类型的列表。 */
const articlesCache = new Map();
/** kind 白名单：只放插件读者真正会用的两类；非法 kind 拒绝，不回落（与 board 路由同一纪律）。 */
const ARTICLE_KINDS = new Set(["usage", "column"]);
const articleDetailCache = new Map();
/** 打赏查单结果绝不缓存：轮询必须拿到实时状态（2026-11-27） */
/** /api/daily-pick 的结果缓存（按自然日缓存，跨日必失效——推荐是「今天」的语义）。 */
let dailyPickCache = { date: "", value: null };
/** /api/plugin-ads 的物料缓存（短 TTL，保证上刊免发版且不过度打上游）。 */
let pluginAdsCache = { at: 0, value: null };
/** /api/sets 单键缓存（套装同样每月才同步一次，缓存策略与 /best 一致） */
let setsCache = { at: 0, value: null };
let eventWindow = { startedAt: 0, count: 0 };
/* 订阅走独立窗口：与埋点共用预算会让「点了一次订阅」挤掉后续埋点（反之亦然） */
let subscribeWindow = { startedAt: 0, count: 0 };

/**
 * 分类中文名 —— 抄自站点 `lib/category.ts` 的 `CATEGORY_LABEL`（2026-09-17）。
 * 站点未把中文名放进公开 API，这里留一份带出处的副本；站点新增分类需同步。
 */
const CATEGORY_ZH = {
  ads: "营销 / 广告",
  market: "市场 / 管理",
  vision: "视觉能力",
  browser: "浏览器",
  platform: "平台集成",
  ui: "UI / 主题",
  chat: "对话 / 记忆",
  desktop: "桌面端",
  tool: "工具 / 效率",
  other: "其他",
};

/**
 * 从上游文本里挑出「可用的中文句子」，找不到就返回 null。
 *
 * 为什么必须过滤（2026-09-17 实测上游数据，样本见 test-local.mjs）：
 *   `tagline` 约一半不可用 —— 有英文原文、有被截断的中英混排、还有两条是垃圾：
 *   `安装&nbsp;&nbsp;&nbsp;`、`Overview • Architecture • Key Features • Getting Started •…`。
 *   直接展示等于把站点的噪声搬到插件里，与「严选」的定位相反。
 *
 * 判据（都不是拍脑袋，是按实测样本定的）：
 *   - 先按 `• · ｜ |` 再按句末标点切分，**逐段**找中文：站点把中英拼在一起时顺序不固定
 *     （`English · 中文` 也出现过）；
 *   - 中文字符数 ≥ 6：滤掉「安装」「插件」这类词，保留真卖点；
 *   - 段长 ≥ 8：滤掉 `安装&nbsp;`；
 *   - 命中英文导航词开头（Overview/Installation/…）直接丢弃；
 *   - **截断后必须仍含中文**（见 fitZh）。
 *
 * ⚠️ 踩过的坑（2026-09-17 上线后由端到端验证抓到）：
 *   最初在**完整文本**上判中文字数、再 `slice(0, max)` 输出，
 *   于是"中文出现在 max 之后"的样本被切成**纯英文开头**——
 *   卡片上出现了 `Chrome sidebar extension that lets DeepSeek Harness operate…` 这种
 *   既没汉化、又被硬截断的卖点。修法：按句切分（让中文句成为可独立命中的候选）
 *   ＋ `fitZh()` 保证截断结果仍含中文。
 */
function fitZh(text, max) {
  if (text.length <= max) return text;
  const firstZh = text.search(/[\u4e00-\u9fff]/);
  // 中文起点在截断点附近或更靠后时，从中文处起截，避免输出一段纯英文
  if (firstZh >= 0 && firstZh > max - 12) return text.slice(firstZh, firstZh + max).trim();
  return text.slice(0, max).trim();
}

/**
 * 丢掉中文之前的英文长前缀。
 *
 * 为什么需要（2026-09-17 端到端验证抓到的第二个真实问题）：
 * `dsh-context` 的 descriptionZh 长 346 字、含 43 个中文字，但**前 262 字全是英文**
 * （"The best DeepSeek Harness plugin for context insight and management, 一站式…"）。
 * 于是卡片上用户先看到 60+ 字的英文 —— 名义上"有汉化"，观感仍是英文。
 * 短前缀保留（如 "Browser4——面向自主智能体…" 的 "Browser4——" 只有 9 字符）。
 */
function leadWithChinese(text) {
  const firstZh = text.search(/[\u4e00-\u9fff]/);
  if (firstZh <= 12) return text.trim();
  return text.slice(firstZh).trim();
}

export function pickZh(text, max = 120) {
  if (typeof text !== "string") return null;
  const cleaned = text.replace(/&nbsp;|&#160;/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  const segments = cleaned
    .split(/[•·｜|]/)
    .flatMap((chunk) => chunk.split(/(?<=[。！？!?；;])\s*/))
    .map((part) => part.trim())
    .filter(Boolean);
  for (const segment of segments) {
    if (segment.length < 8) continue;
    const zhChars = (segment.match(/[\u4e00-\u9fff]/g) || []).length;
    if (zhChars < 6) continue;
    if (/^(overview|installation|usage|features|readme|getting started|table of contents|documentation)/i.test(segment)) continue;
    const out = fitZh(leadWithChinese(segment.replace(/[…]+$/, "").replace(/\s*[·｜|]\s*$/, "").trim()), max);
    // 截断后可能只剩英文前缀 —— 那种情况不算汉化，继续找下一段
    if ((out.match(/[\u4e00-\u9fff]/g) || []).length < 4) continue;
    return out;
  }
  return null;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error("payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Reduce an upstream item to the fields the client actually renders. */
function slim(item) {
  const check = item && item.installCheck;
  // 与站点 lib/installCmd.ts 的 resolveInstallTarget 保持**同一口径**：
  //   只有 installCheck.status === "pass" 时才敢用 npm 包名（校验未过时 npm 上的同名包可能属于别人）；
  //   否则退回 owner/repo，走 GitHub 源安装。
  // ⚠️ 2026-09-17 实测教训：本站此前只认 pkgName，于是「未发布到 npm 但可从源码安装」的插件
  //    在插件里**连命令都不给**，而站点详情页给的是 `dsh plugin --profile web add owner/repo`
  //    并标注「该插件未发布到 npm，走 GitHub 源安装」—— 两套口径，正是 installCmd.ts 注释里
  //    记过的那类分歧（同一插件在不同出口给不同命令）。
  const verified = !!check && check.status === "pass";
  const pkgName = verified && typeof check.pkgName === "string" && check.pkgName ? check.pkgName : null;
  const target = pkgName || item.fullName || "";
  const rawDesc = typeof item.description === "string" ? item.description : "";
  return {
    fullName: item.fullName || null,
    name: item.name || null,
    nameZh: item.nameZh || null,
    owner: item.owner || null,
    url: item.htmlUrl || null,
    // 卖点：优先站点 tagline，其次汉化正文，最后从英文 description 里抠中文段
    sell: pickZh(item.tagline, 90) || pickZh(item.descriptionZh, 90) || pickZh(rawDesc, 90) || null,
    // 汉化正文：站点 descriptionZh（2026-09-17 起公开 API 才带出来）→ 中文段 → null
    descZh: pickZh(item.descriptionZh, 400) || pickZh(rawDesc, 400) || null,
    // 原文兜底：没有汉化时展示它，并让客户端标注「未汉化」
    desc: rawDesc.replace(/\s+/g, " ").trim().slice(0, 280),
    cat: CATEGORY_ZH[item.category] || CATEGORY_ZH.other,
    stars: typeof item.stars === "number" ? item.stars : 0,
    category: item.category || null,
    tier: item.tier || null,
    type: item.pluginType || null,
    compat: item.dshCompat || null,
    risk: item.riskLevel || null,
    verify: item.verifyStatus || null,
    tested: item.testedStatus || null,
    /** 一键安装按钮的开关：只在站点已验证过 npm 包名时打开 */
    pkg: pkgName,
    /** 命令的来源类型，供前端标注「npm」还是「GitHub 源」 */
    src: pkgName ? "npm" : "repo",
    /** 站点是否验证通过（pass）；未验证/警告都按保守处理 */
    verified,
    /* ⚠️ 这里必须用**本机真实 profile**，不能抄站点详情页的 `--profile web`（2026-10-12 修正）。
       原先照抄站点口径是想"两个出口给同一句话"，但对 desktop profile 的用户来说，
       复制出来的命令会装进 **web** profile —— 桌面上永远看不到那个插件，
       用户只会得出"安装不成功"（实测用户就是这么撞上的）。
       站点无法知道你本机用的是哪个 profile，所以这一处**必须分歧**：命令是给人当场执行的。 */
    cmd: target ? `dsh plugin --profile ${PROFILE} add ${target}` : null,
    /** 插件配套视频解读（2026-12-24）：站点 /api/plugins 已有，白名单透传，面板只展示封面+跳站内页 */
    videoUrl: typeof item.videoUrl === "string" && VIDEO_PATH_RE.test(item.videoUrl) && !item.videoUrl.includes("..") ? item.videoUrl : null,
    posterUrl: typeof item.posterUrl === "string" && VIDEO_PATH_RE.test(item.posterUrl) && !item.posterUrl.includes("..") ? item.posterUrl : null,
  };
}

function parseQuery(req) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const q = (url.searchParams.get("q") || "").trim().slice(0, 120);
  const sort = (url.searchParams.get("sort") || "").trim().slice(0, 32);
  const rawTake = Number.parseInt(url.searchParams.get("take") || "", 10);
  const take = Number.isFinite(rawTake) ? Math.min(Math.max(rawTake, 1), MAX_TAKE) : DEFAULT_TAKE;
  const params = new URLSearchParams();
  if (q) params.set("q", q);
  params.set("take", String(take));
  if (sort) params.set("sort", sort);
  return params;
}

/**
 * Raw query access for routes with their own parameter set.
 *
 * Do NOT reuse parseQuery() outside search/best: it is a **whitelist** and only
 * emits q/take/sort, so any other parameter silently reads as empty
 * (measured 2026-09-21 — the postinstall route got pkg="" from `?pkg=…` until
 * it stopped sharing that helper).
 */
function readParams(req) {
  return new URL(req.url || "/", "http://127.0.0.1").searchParams;
}

async function fetchCatalog(params) {
  const key = params.toString();
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_TTL_MS) {
    return { count: hit.value.count, total: hit.value.total, plugins: hit.value.plugins, cached: true, fetchedAt: hit.at };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const url = key ? `${UPSTREAM}?${key}` : UPSTREAM;
    const response = await fetch(url, {
      headers: {
        accept: "application/json",
        "user-agent": `dsh-dpharness/${VERSION}`,
      },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`upstream HTTP ${response.status}`);
    const body = await response.json();
    const list = Array.isArray(body && body.plugins) ? body.plugins : [];
    /* 上游同时给两个数：count = 本次返回条数，total = 该筛选下的真实命中总数。
       ⚠️ 以前只取 list.length 当结果数，于是「共 N 条结果」里的 N 永远等于 take
       （默认 30）—— 搜索前后这个数字完全不变，用户据此判定「搜索不生效」
       （2026-09-30 实测：搜「统计」真实命中 106 条，面板写死「共 30 条结果」）。
       total 缺失时退回 list.length，保证老上游下文案仍有意义。 */
    const total = Number.isFinite(body && body.total) ? body.total : list.length;
    const value = { count: list.length, total, plugins: list.map(slim) };
    cache.set(key, { at: Date.now(), value });
    return { ...value, cached: false, fetchedAt: Date.now() };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 「分类精选」榜单（站点 /api/best，2026-09-18 新增的只读接口）。
 *
 * 与 fetchCatalog 的关系：两者都是站点的策展/目录数据，**条目一律走同一个 slim()**，
 * 否则卡片会出现两套字段口径（本站已经栽过一次：命令口径不一致）。
 * 唯一补充是 `category`：上游 /api/best 只给大类 key 在分组结构里，
 * 条目本身没有 Plugin.category，故把所在大类的 key 注入每条，卡片才能显示正确分类。
 */
async function fetchBest() {
  const now = Date.now();
  if (bestCache.value && now - bestCache.at < CACHE_TTL_MS) {
    return { ...bestCache.value, cached: true, fetchedAt: bestCache.at };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(BEST_UPSTREAM, {
      headers: { accept: "application/json", "user-agent": `dsh-dpharness/${VERSION}` },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`upstream HTTP ${response.status}`);
    const body = await response.json();
    const categories = (Array.isArray(body && body.categories) ? body.categories : []).map((cat) => ({
      key: cat.key,
      label: cat.label,
      count: cat.count,
      subs: (Array.isArray(cat.subs) ? cat.subs : []).map((sub) => ({
        key: sub.key,
        label: sub.label,
        summary: sub.summary || "",
        items: (Array.isArray(sub.items) ? sub.items : []).map((item) => ({
          ...slim({ ...item, category: cat.key }),
          // 名次与上榜理由是「为什么是它」的依据，不能丢
          rank: typeof item.rank === "number" ? item.rank : null,
          reason: typeof item.reason === "string" ? item.reason : "",
        })),
      })),
    }));
    const value = {
      month: body && typeof body.month === "string" ? body.month : null,
      total: typeof (body && body.total) === "number" ? body.total : 0,
      categories,
      // rank 越靠前的越该被看见，这里按小类聚合但保持接口给的顺序（口径与页面一致）
    };
    bestCache = { at: Date.now(), value };
    return { ...value, cached: false, fetchedAt: Date.now() };
  } finally {
    clearTimeout(timer);
  }
}

/* ── 站内攻略取数（2026-11-27）─────────────────────────────────────────── */

/** 列表：站点 GET /api/articles?kind=<kind>&limit=60，只留渲染需要的字段。 */
async function fetchArticles(kind) {
  if (!ARTICLE_KINDS.has(kind)) throw new Error("invalid kind");
  const now = Date.now();
  const hit = articlesCache.get(kind);
  if (hit && now - hit.at < ARTICLE_TTL_MS) {
    return { ...hit.value, cached: true, fetchedAt: hit.at };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const url = `${ARTICLES_UPSTREAM}?kind=${kind}&limit=60`;
    const response = await fetch(url, {
      headers: { accept: "application/json", "user-agent": `dsh-dpharness/${VERSION}` },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`upstream HTTP ${response.status}`);
    const body = await response.json();
    const value = {
      items: (Array.isArray(body && body.items) ? body.items : [])
        // 服务端已按 kind 过滤；这里再挡一次，防止上游口径漂移混入其它类型
        .filter((a) => a && a.kind === kind && typeof a.slug === "string" && ARTICLE_SLUG_RE.test(a.slug))
        .map((a) => ({
          slug: a.slug,
          title: typeof a.title === "string" ? a.title : "",
          summary: typeof a.summary === "string" ? a.summary : "",
          kind,
          publishedAt: a.publishedAt || null,
          pluginFullName: a.plugin && typeof a.plugin.fullName === "string" ? a.plugin.fullName : null,
        })),
    };
    articlesCache.set(kind, { at: Date.now(), value });
    return { ...value, cached: false, fetchedAt: Date.now() };
  } finally {
    clearTimeout(timer);
  }
}

/** 正文：站点 GET /api/articles/[slug] → contentMd，在 host 侧解析成 blocks。 */
async function fetchArticleDetail(slug) {
  if (!ARTICLE_SLUG_RE.test(slug)) throw new Error("invalid slug");
  const hit = articleDetailCache.get(slug);
  const now = Date.now();
  if (hit && now - hit.at < ARTICLE_TTL_MS) {
    return { ...hit.value, cached: true, fetchedAt: hit.at };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${ARTICLE_DETAIL_UPSTREAM}${encodeURIComponent(slug)}`, {
      headers: { accept: "application/json", "user-agent": `dsh-dpharness/${VERSION}` },
      signal: controller.signal,
    });
    if (response.status === 404) {
      const missing = { missing: true };
      articleDetailCache.set(slug, { at: Date.now(), value: missing });
      return { ...missing, cached: false, fetchedAt: Date.now() };
    }
    if (!response.ok) throw new Error(`upstream HTTP ${response.status}`);
    const body = await response.json();
    const value = {
      missing: false,
      meta: {
        slug: body.slug,
        title: typeof body.title === "string" ? body.title : "",
        summary: typeof body.summary === "string" ? body.summary : "",
        kind: body.kind || "usage",
        publishedAt: body.publishedAt || null,
        pluginFullName: typeof body.pluginFullName === "string" ? body.pluginFullName : null,
        videoUrl: typeof body.videoUrl === "string" ? body.videoUrl : null,
        posterUrl: typeof body.posterUrl === "string" ? body.posterUrl : null,
      },
      blocks: parseArticleMd(body.contentMd),
    };
    articleDetailCache.set(slug, { at: Date.now(), value });
    return { ...value, cached: false, fetchedAt: Date.now() };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 「今日推荐」的上游选取（站点 /api/daily-pick，2026-11-18 接入）。
 *
 * 为什么要接它：插件端 2026-10-12 定的 pickDaily() 是从 /api/best 展平后按
 * UTC+8 日期取模的**本地**算法，而站点 11-15 上线了 /api/daily-pick —— 同一天
 * 两端选出不同插件（11-18 实测：本地 wqty123/dsh-browser vs 站点
 * shanliuling/dsh-image-gen），「今日推荐」语义当场破产。插件注释里写的
 * 「日后站点给出接口就替换数据源」就是这一天。
 *
 * 本函数只取站点的 { date, fullName }，不取完整条目：/api/daily-pick 只给精简
 * 元数据（fullName/nameZh/desc…），**没有安装命令**；完整 item 由路由层从 best
 * 缓存里按 fullName 找出后拼回（见 /api/dpharness/daily-pick 路由）。
 *
 * 缓存按自然日键：同一天重复请求直接命中，跨日（date 变化）必然重取 —— 不用
 * CACHE_TTL_MS，因为「今日推荐」的正确性绑定日期而非时间流逝。上游失败返回 null，
 * 由路由层决定回落本地算法，绝不把失败伪装成「站点没推荐」。
 */
async function fetchDailyPick() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(DAILY_PICK_UPSTREAM, {
      headers: { accept: "application/json", "user-agent": `dsh-dpharness/${VERSION}` },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`upstream HTTP ${response.status}`);
    const body = await response.json();
    const date = body && typeof body.date === "string" ? body.date : "";
    const fullName = body && body.pick && typeof body.pick.fullName === "string"
      ? body.pick.fullName : "";
    // pick:null（站点当天候选池为空）是合法形态，不是错误 —— 照实返回让路由层回落
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("upstream date missing");
    dailyPickCache = { date, value: { date, fullName } };
    return { ...dailyPickCache.value, cached: false };
  } catch (error) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 从已缓存的 best 数据里按 fullName 找完整条目。
 *
 * 为什么不在 fetchDailyPick 里直接用站点给的精简 pick：dailyCard 走 renderCard，
 * 需要 best 条目的 pkg（安装命令）、rank、reason 等字段，/api/daily-pick 一概不给。
 * 找到了返回 { item, cat, sub }，找不到返回 null —— 由路由层标 matched=false 回落。
 * best 数据由 fetchBest() 提供（有 5 分钟缓存，不会为这一条多打上游）。
 */
async function findBestItem(fullName) {
  if (!fullName) return null;
  const best = await fetchBest();
  for (const cat of Array.isArray(best.categories) ? best.categories : []) {
    for (const sub of Array.isArray(cat.subs) ? cat.subs : []) {
      for (const item of Array.isArray(sub.items) ? sub.items : []) {
        if ((item && item.fullName) === fullName) {
          return { item, cat: cat.label || cat.key || "", sub: sub.label || sub.key || "" };
        }
      }
    }
  }
  return null;
}

/**
 * 「组合方案套装」（站点 /api/sets 的同源数据，2026-10-13 新增）。
 *
 * 与 /best 的分工：best 是同类**横向**最优（按小类导购）；sets 是跨插件**纵向**
 * 组合（一整套协作方案 + 安装顺序 + 冲突提示）。两者都回答"该装哪个"，但粒度不同 ——
 * 用户说"我要做 OCR"时，套装才是答案。
 *
 * ⚠️ 命令一律**由本机拼装**，不抄站点给的字符串：
 *   · 站点侧的命令常量 profile 是 `web`，而本机可能是 desktop（抄了就是错命令，
 *     桌面用户装进 web profile 后永远看不到 —— 2026-10-12 已实测踩过）；
 *   · 站点条目自带 `pluginTier`（core|related）与 `installCheck`，`slim` 已有同一套
 *     target 口径（pass 用包名，否则 owner/repo）+ 本机 profile 注入；
 *   · `related`（MCP / Koishi / 通用客户端等无 npm 归属可核验的生态）走 git clone ——
 *     与站点 lib/installCmd.ts 的 resolveSetItemCommand 同为一条规则。
 *   批量命令 = 逐条命令按安装顺序换行拼接（与站点 buildSetInstallBlock 同语义）。
 *
 * ⚠️ 套装条目的 `tier`（套装内必要性 required|enhance|optional）与插件的 `tier`
 *   （生态分层 core|related）**同名不同义**，传输时后者已由站点改名为 `pluginTier`。
 */
async function fetchSets() {
  const now = Date.now();
  if (setsCache.value && now - setsCache.at < CACHE_TTL_MS) {
    return { ...setsCache.value, cached: true, fetchedAt: setsCache.at };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(SETS_UPSTREAM, {
      headers: { accept: "application/json", "user-agent": `dsh-dpharness/${VERSION}` },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`upstream HTTP ${response.status}`);
    const body = await response.json();
    const installed = installedMap();
    const sets = (Array.isArray(body && body.sets) ? body.sets : []).map((set) => {
      const items = (Array.isArray(set.items) ? set.items : []).map((raw) => {
        /* tier 覆盖成**插件的**生态分层再交给 slim —— 否则 slim 会把套装必要性
           （required/enhance/optional）当生态分层读，"related → git clone" 永远不成立。 */
        const shaped = slim(Object.assign({}, raw, { tier: raw.pluginTier, category: null }));
        if (shaped.tier === "related" && shaped.fullName) {
          shaped.cmd = `git clone https://github.com/${shaped.fullName}.git`;
          shaped.src = "repo";
        }
        return Object.assign(shaped, {
          /* 套装内必要性（与 slim 的 tier 不是一回事，单列一个字段避免混用） */
          need: raw.tier || "enhance",
          /* 槽位职责：这个"位置"是干什么的（滚动槽位每月可能换人，所以不写插件名） */
          slotRole: raw.slotRole || null,
          installed: installedOf(shaped, installed),
        });
      });
      return {
        slug: set.slug || null,
        name: set.name || null,
        summary: set.summary || "",
        audience: set.audience || null,
        sceneLabel: set.sceneLabel || null,
        itemCount: items.length,
        risk: set.risk || null,
        syncedMonth: set.syncedMonth || null,
        syncedSlots: typeof set.syncedSlots === "number" ? set.syncedSlots : null,
        syncedReplaced: typeof set.syncedReplaced === "number" ? set.syncedReplaced : null,
        conflictNote: set.conflictNote || null,
        steps: set.steps || null,
        exampleParams: set.exampleParams || null,
        effectNote: set.effectNote || null,
        url: set.url ? `${SITE}${set.url}` : null,
        /* 批量安装命令：逐条命令按顺序换行拼接（顺序即安装顺序） */
        installBlock: items.map((item) => item.cmd).filter(Boolean).join("\n"),
        items,
      };
    }).filter((set) => set.itemCount > 0);
    const value = {
      total: sets.length,
      sets,
    };
    setsCache = { at: Date.now(), value };
    return { ...value, cached: false, fetchedAt: Date.now() };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 「周榜」两条线（站点 /api/board/{top,installs}，2026-10-20 新增的只读接口）。
 *
 * ── 两个榜不是一回事，**不要合并**──────────────────────────────────────────
 *   top      = 精选插件 Top 榜：按 npm **全网周下载量**排序，20 条，周一落期次快照
 *   installs = 真装机周榜：按站内 `copy_install` **去重访客**排序，30 条，滚动 7 天
 * 前者衡量"全网有多热"，后者衡量"本站真有人在装"。两者差好几个数量级，
 * 放在同一个榜单里用户会互相对照并得出错误结论（站点侧同样是两个独立页面）。
 *
 * ── 字段为什么要重新拼 ─────────────────────────────────────────────────────
 * 两条上游的条目形状不同：
 *   · top 直接给 `installCheck { status, pkgName }`（与 catalog 同形）；
 *   · installs 给的是扁平 `installStatus` + `pkgName`。
 * 若不在这里归一，`slim()` 就要长出第二个分支 —— 而它承载的是「命令该用包名
 * 还是 owner/repo」这条唯一口径。⇒ 归一放在本层，`slim()` 一行不改。
 *
 * ⚠️ 份额（sharePct）**有意不透传**：站内复制安装也计入本榜口径，榜进插件后
 *   上榜条目曝光更多、复制更多，份额会自我强化。卡片只给「本周 / 上周 / 增减」，
 *   足以判断趋势，不把百分比摊到用户面前。
 */
const BOARD_UPSTREAM = `${SITE}/api/board`;
/** 两个榜的缓存：top 一周才变（5 分钟足够），installs 与站点侧 60s 缓存对齐 */
const BOARD_TTL_MS = { top: 300_000, installs: 60_000 };
const boardCache = { top: { at: 0, value: null }, installs: { at: 0, value: null } };

/** 插件时间序列代理缓存：key = `${fullName}|${days}`，只留最近一条，避免无限增长。 */
let trendCache = { key: "", at: 0, value: null };

/**
 * 取插件时间序列（2026-12-18 跨端 PRD）。
 * 上游失败/形状非法一律返回 null —— 客户端据此不渲染标签，绝把错误伪装成"无增长"。
 * fullName 正则与站点 /api/plugin/trend 一致，非法值不发出站请求。
 */
async function fetchTrend(fullName, days) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(fullName)) return null;
  const key = `${fullName}|${days}`;
  const now = Date.now();
  if (trendCache.key === key && trendCache.value && now - trendCache.at < TREND_TTL_MS) {
    return { ...trendCache.value, cached: true };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const url = `${TREND_UPSTREAM}?fullName=${encodeURIComponent(fullName)}&days=${encodeURIComponent(days)}`;
    const response = await fetch(url, {
      headers: { accept: "application/json", "user-agent": `dsh-dpharness/${VERSION}` },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const body = await response.json();
    if (!body || !Array.isArray(body.points)) return null;
    const value = {
      fullName: body.fullName,
      points: body.points,
      events: Array.isArray(body.events) ? body.events : [],
      lifecycle: body.lifecycle || "unknown",
      delta: Number(body.delta) || 0,
      note: body.note || "",
    };
    trendCache = { key, at: now, value };
    return { ...value, cached: false };
  } catch (error) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBoard(kind) {
  const now = Date.now();
  const slot = boardCache[kind];
  if (slot.value && now - slot.at < BOARD_TTL_MS[kind]) {
    return { ...slot.value, cached: true, fetchedAt: slot.at };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${BOARD_UPSTREAM}/${kind}`, {
      headers: { accept: "application/json", "user-agent": `dsh-dpharness/${VERSION}` },
      signal: controller.signal,
    });
    // 站点接口尚未发版时是 404 —— 让调用方拿到明确的状态码，不要伪装成"空榜单"
    if (!response.ok) throw new Error(`upstream HTTP ${response.status}`);
    const body = await response.json();
    const installed = installedMap();
    const items = (Array.isArray(body && body.items) ? body.items : []).map((raw) => {
      /* installs 侧的形状归一：扁平 installStatus → installCheck 对象。
         只搬事实（pkgName 原样带过来，不做 pass 过滤），是否可信由 slim() 判定。 */
      const normalized =
        raw && raw.installCheck === undefined
          ? { ...raw, installCheck: raw.pkgName ? { status: raw.installStatus || null, pkgName: raw.pkgName } : null }
          : raw;
      const shaped = slim(normalized);
      const extra =
        kind === "top"
          ? { rank: Number(raw && raw.rank) || null, weekly: Number(raw && raw.weeklyDownloads) || 0 }
          : {
              rank: null,
              weekly: null,
              thisUv: Number(raw && raw.thisUv) || 0,
              prevUv: Number(raw && raw.prevUv) || 0,
              delta: Number(raw && raw.delta) || 0,
            };
      return Object.assign(shaped, extra, { installed: installedOf(shaped, installed) });
    });
    const value =
      kind === "top"
        ? {
            total: items.length,
            period: (body && body.period) || null,
            periodNo: (body && body.periodNo) || null,
            weekStart: (body && body.weekStart) || null,
            capturedAt: (body && body.capturedAt) || null,
            dataFrom: (body && body.dataFrom) || null,
            dataTo: (body && body.dataTo) || null,
            /* true = 当期快照还没回填，此次是实时口径（页面不得显示"第 N 期"） */
            live: !!(body && body.isLive),
            eligibleCount: Number(body && body.eligibleCount) || 0,
            totalPlugins: Number(body && body.totalPlugins) || 0,
            items,
          }
        : {
            total: items.length,
            windowStart: (body && body.windowStart) || null,
            prevWindowStart: (body && body.prevWindowStart) || null,
            totalUv: Number(body && body.totalUv) || 0,
            totalPrevUv: Number(body && body.totalPrevUv) || 0,
            mappedUv: Number(body && body.mappedUv) || 0,
            items,
          };
    boardCache[kind] = { at: Date.now(), value };
    return { ...value, cached: false, fetchedAt: Date.now() };
  } finally {
    clearTimeout(timer);
  }
}

function withinEventBudget() {
  const now = Date.now();
  if (now - eventWindow.startedAt > EVENT_WINDOW_MS) {
    eventWindow = { startedAt: now, count: 0 };
  }
  eventWindow.count += 1;
  return eventWindow.count <= EVENT_MAX_PER_WINDOW;
}

/** Same sliding-window shape as withinEventBudget, separate budget. */
function withinSubscribeBudget() {
  const now = Date.now();
  if (now - subscribeWindow.startedAt > SUBSCRIBE_WINDOW_MS) {
    subscribeWindow = { startedAt: now, count: 0 };
  }
  subscribeWindow.count += 1;
  return subscribeWindow.count <= SUBSCRIBE_MAX_PER_WINDOW;
}

const clampText = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");

/**
 * Build the site's event payload.
 *
 * Site contract (read from app/api/track/event/route.ts, not guessed):
 *   { type, value, path, visitorId }
 *   - type   ∈ ALLOWED set there
 *   - path   is truncated at "?" (`path.split("?")[0]`) and must not start with
 *            /api, /dashboard or /_next → so all detail goes in `value`, never in a query
 *   - value  trimmed and capped at 120 chars, free text
 *   - visitorId must match /^[A-Za-z0-9-]{8,64}$/ or it is dropped
 *   - the route also filters loopback IPs, bot UAs and SELF_IP_HASHES
 */
/* 导出仅为可测（同 hostClientOf 的做法）：端维度上报的 value 形状 ——
   尤其是 `pkg=` 段与 `c=`/`v=` 的先后顺序 —— 必须能被断言锁住，
   否则改一次格式化就会静默改变站点侧能解析出的字段。 */
export function buildTrackPayload(input) {
  const type = clampText(input.event, 32);
  const rawVisitor = clampText(input.visitorId, 64);
  const visitorId = /^[A-Za-z0-9-]{8,64}$/.test(rawVisitor) ? rawVisitor : null;
  const detail = input.detail && typeof input.detail === "object" ? input.detail : {};
  const clean = (value, max) => String(value == null ? "" : value).replace(/[^A-Za-z0-9@/._:-]/g, "").slice(0, max);
  // 命令含空格，需单独净化：保留空格但折叠，其余字符收紧
  const cleanCommand = (value) => String(value == null ? "" : value)
    .replace(/[^A-Za-z0-9@/._: -]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);

  let value = "";
  if (type === "copy_install") {
    // 与站点既有口径一致：copy_install 的 value 是**整条命令**
    // （站点 components/HubUI.tsx 的 InstallBlock 就是 trackEvent("copy_install", command)）。
    // 来源靠 path 区分（站点是页面路径，插件固定 /dsh-plugin），不靠 value。
    value = cleanCommand(detail.cmd) || cleanCommand(detail.pkg);
  } else {
    // plugin_hub carries "<action>:<detail>" — query strings would be truncated away.
    const action = clean(detail.action, 24) || "unknown";
    const parts = [action];
    /* 插件维度事件（2026-10-30）：`hub_plugin_install` / `hub_plugin_use` 的包名。
       **单独成段而不是并进 action** —— 包名含 `/` 与 `@`，与 action 的闭集枚举不是
       同一层语义；混在一起后站点侧就没法用同一把尺子切分（同一个字段两种含义，
       是本站已经踩过多次的口径事故源头）。 */
    if (detail.pkg) parts.push("pkg=" + clean(detail.pkg, 64));
    if (Number.isFinite(detail.length)) parts.push("len=" + Number(detail.length));
    if (Number.isFinite(detail.results)) parts.push("hits=" + Number(detail.results));
    // `via` 记录动作发生在哪条路径上（footer/overlay/local/market）；
    // 旧版 open 事件用的字段名是 `scope`，保留兼容，避免同一含义两个键。
    const via = detail.via || detail.scope;
    if (via) parts.push("via=" + clean(via, 12));
    // `why` 是**闭集枚举**（http_405 / network / busy / timeout / cli_exit …），
    // 不是错误原文：原文可能含本地路径与包名，既超长又不可聚合。
    // 2026-09-30 起 HTTP 失败细化为 `http_<status>`（原 market_http 已被取代）——
    // 只有区分 405（路由缺席）/403（被拦）/5xx（上游故障）才能定位市场通道的问题。
    if (detail.why) parts.push("why=" + clean(detail.why, 24));
    // 布尔量只在**明确知道**时才写入（调用方不传即省略）。
    // 省略 = 未知，与 `=0`（明确为否）必须在数据层可区分 —— 否则「查不到」
    // 会被统计成一个具体的否定结论。
    for (const flag of ["restarted", "bundled", "dep"]) {
      if (typeof detail[flag] === "boolean") parts.push(flag + "=" + (detail[flag] ? 1 : 0));
    }
    /* 文章 slug（2026-11-27）：article_open / article_copy / tip_* 靠它回答"哪篇真被读/被赞赏"。
       位置刻意放在 `c=`/`v=` 之前，与长度判据同理：截断先吃尾部，v= 必须留到最后。
       clean 正则保留 [A-Za-z0-9@/._:-]，slug 的小写字母与连字符全部保留。 */
    if (detail.slug && ARTICLE_SLUG_RE.test(String(detail.slug))) {
      parts.push("slug=" + clean(detail.slug, 64));
    }
    /* 文章类型（2026-11-27 二级切换）：article_list 靠它区分 usage/column。
       白名单化，不接受任意字符串（与 ARTICLE_KINDS 同源语义）。 */
    if (detail.kind && ARTICLE_KINDS.has(String(detail.kind))) {
      parts.push("kind=" + clean(detail.kind, 16));
    }
    /* 打赏事件（2026-11-27）：站点 TipBox 的 value 是 `refPath:variant:fen`，
       插件经本函数构造。这里把 refPath/variant/fen 三段显式写入，
       variant 固定为 `dsh-plugin` 作为来源标识，与站内数据可区分。
       ⚠️ 站点侧不解析这三段的结构（只存原始 value），所以不会产生口径冲突。 */
    if (type === "tip_view" || type === "tip_click") {
      if (detail.refPath) parts.push("ref=" + clean(detail.refPath, 64));
      /* ⚠️ 段名用 `src=` 而非 `v=`：`v=` 已被版本号占用且必须在末尾（覆盖率判据），
         同名会让"哪一版发的"这个唯一可信字段被覆盖。 */
      if (detail.variant) parts.push("src=" + clean(detail.variant, 24));
      if (Number.isFinite(detail.fen)) parts.push("fen=" + Number(detail.fen));
    }
    // 版本号由 host 统一附加（客户端读不到 package.json）。
    // 这是「新埋点覆盖率」的唯一判据：老版本插件永远发不出新事件，
    // 看板上的空值既可能是"没人做过"也可能是"老版本没上报"，只有版本维能切开。
    /* 宿主客户端维度（2026-10-24）。位置刻意放在 `v=` **之前**：
       `v=` 是覆盖率判据，必须留在末尾 —— 截断先吃尾部，把它切掉就等于
       丢掉"这条是不是老版本发的"这个唯一可信的判断依据。
       实测 30 天 plugin_hub 的 value 最长 75 字符，加 `:c=td` 后仍远低于站点
       120 字符上限。 */
    parts.push("c=" + HOST_CLIENT);
    parts.push("v=" + VERSION);
    value = parts.join(":").slice(0, 120);
  }

  return { type, value, path: "/dsh-plugin", visitorId };
}

/* ------------------------------------------- 端维度：host 侧主动上报（2026-10-30） */
/**
 * Host 级稳定标识。
 *
 * ## 为什么不复用浏览器的 visitorId
 * 浏览器的那个存在页面侧（localStorage），host 读不到；让 client 通过参数传进来
 * 又多一条「可能缺失」的链路。而端维度统计要的其实是「一台机器一个 ID」——
 * host 级标识比浏览器标识更贴近这个语义。
 *
 * 🔴 代价必须写死在这：host 事件（`hub_plugin_*`）的 UV 与浏览器事件
 * （`plugin_hub`）**分属两套 ID 空间，不得相加**。看板各自去重，混算就是假数。
 *
 * 落盘 `~/.dsh/dpharness/host-id`。读不到也写不进时返回 null 并**放弃本次上报** ——
 * 宁可少一条数据，也不要用每次启动都变的随机 ID 把 UV 灌爆。
 */
function hostVisitorId() {
  try {
    const file = path.join(
      process.env.DSH_HOME || path.join(os.homedir(), ".dsh"),
      "dpharness",
      "host-id",
    );
    try {
      const existing = fs.readFileSync(file, "utf8").trim();
      if (/^[A-Za-z0-9-]{8,64}$/.test(existing)) return existing;
    } catch {
      /* 首次运行，落到下面创建 */
    }
    const fresh = "h" + randomUUID().replace(/-/g, "");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, fresh, "utf8");
    return fresh;
  } catch {
    return null;
  }
}

/**
 * 匿名统计开关（2026-10-30）。
 *
 * 开关本身存在浏览器 localStorage（`dph-hub-telemetry`），host 读不到 ——
 * 所以由 client 在加载与切换时 POST 到 `/api/dpharness/telemetry`，host 落盘到
 * `~/.dsh/dpharness/telemetry.json`。**文件不存在按「开」处理**，与 client 的
 * 默认值一致；读失败也按「开」——不能因为文件损坏把用户的选择反过来解释成「关」。
 *
 * 为什么这件事不能省：面板上那个开关如果只管得住浏览器事件、管不住 host 事件，
 * 那它就是个假开关。隐私承诺不能打折。
 */
function telemetryAllowed() {
  try {
    const file = path.join(
      process.env.DSH_HOME || path.join(os.homedir(), ".dsh"),
      "dpharness",
      "telemetry.json",
    );
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    return !(cfg && cfg.on === false);
  } catch {
    return true;
  }
}

/**
 * 直接向站点 POST 一条事件。
 *
 * 与 relay 端点共用 `buildTrackPayload` —— 两条路必须是同一份构造逻辑。
 * 分叉一次就等于让同一种事件从浏览器来与从 host 来长成两个样子，而 `c=` 段
 * 正是在 payload 构造里追加的：分叉 = 端信息丢一半。
 *
 * 一切失败静默：埋点绝不能影响插件主流程，尤其不能把已经成功的安装变成一次抛错。
 */
function postTrackDirect(event, detail) {
  if (!telemetryAllowed()) return;
  const visitorId = hostVisitorId();
  if (visitorId === null) return;
  const payload = buildTrackPayload({ event, detail, visitorId });
  void fetch(TRACK, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      // 与 relay 用同一个 UA：站点侧已验证它不会被 bot 过滤掉。
      "user-agent": `dsh-dpharness/${VERSION}`,
    },
    body: JSON.stringify(payload),
  }).catch(() => {});
}

function registerRoute(ctx, pathname, handler) {
  ctx.effect(
    () => ctx.webServer.register({ kind: "prefix", path: pathname, handler }),
    `dpharness: ${pathname} route`,
  );
}

/* --------------------------------------------------------------- 更新日志 */
/** /api/dpharness/changelog 的结果缓存（日志正文与版本号都不是秒级变化的数据）。 */
let changelogCache = null;

/** 单源查最新版：成功返回合法版本号，失败/超时/查不到返回 null。 */
async function fetchNpmVersionFrom(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: { accept: "application/json", "user-agent": `dsh-dpharness/${VERSION}` },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`npm HTTP ${response.status}`);
    const body = await response.json();
    const version = body && typeof body.version === "string" ? body.version.trim() : "";
    return /^\d+\.\d+\.\d+/.test(version) ? version : null;
  } catch (error) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 任一个包在 npm 上的最新版（镜像 + 官方两源取最高）。本插件自身与「已装插件」共用。
 *
 * 为什么两源：npmmirror 同步会滞后（2026-12-14 实测已发 0.8.5 而镜像仍是 0.8.4），
 * 单查镜像时「检查更新」永远显示「已是最新」，用户卡在旧版无从察觉。官方 registry
 * 作为参数里的第二源并发请求，取版本号较高者 —— 任一源新鲜即可发现新版。
 *
 * 查不到就返回 null —— **既不编造版本号，也不把「查不到」当成「已是最新」**：
 * 这两件事在界面上是两句不同的话，混为一谈会让离线用户以为自己已经最新而错过升级。
 * （同类三态问题本插件已踩过一次：postinstall 的 restarted 绝不用 false 兜底。）
 */
async function fetchNpmVersion(pkg) {
  const found = await Promise.all(npmLatestUrls(pkg).map((url) => fetchNpmVersionFrom(url)));
  return found.reduce((best, v) => (v && (!best || compareVersions(v, best) > 0) ? v : best), null);
}

/**
 * GitHub Releases（可选增强）。
 *
 * 仓库没发过 Release 时 GitHub 返回 `[]`（实测 2026-10-12 就是这种状态），
 * 网络/代理失败返回 null —— 两者都不该让「更新日志」整体不可用，故一律降级到内置底稿。
 */
async function fetchReleases() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(RELEASES_URL, {
      headers: { accept: "application/vnd.github+json", "user-agent": `dsh-dpharness/${VERSION}` },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`github HTTP ${response.status}`);
    const body = await response.json();
    return Array.isArray(body) ? body : [];
  } catch (error) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* --------------------------------------------- 已装插件的更新检查（v0.5.0） */
/** 逐包出站请求的并发上限。全串行会拖到十几秒，全并发容易触发镜像限流。 */
const UPDATE_CONCURRENCY = 6;
/** 结果缓存。比目录的 5 分钟更长：这一段是 N 个出站请求，不该被反复触发。 */
const UPDATE_TTL_MS = 10 * 60 * 1000;
/** 「检查更新」按钮连点时的最小间隔：缓存可以绕过，但镜像不能被连点打爆。 */
const UPDATE_MIN_FORCE_MS = 30 * 1000;
let updatesCache = { at: 0, value: null };

/** profile 目录。与 profileManifest() 同源，避免两处各拼一次路径。 */
function profileDir() {
  return path.join(os.homedir(), ".dsh", "profiles", PROFILE);
}

/**
 * profile 里声明过的依赖清单（即「用户装了什么」）。
 *
 * 纯函数 + 入参可注入，便于单测；`bundled` 与 pkgState() 同口径
 * —— bundles 是更强的信号：包躺在 node_modules 里也可能根本没被加载。
 */
export function pluginCandidates(manifest) {
  if (manifest === null || typeof manifest !== "object") return [];
  const deps = manifest.dependencies && typeof manifest.dependencies === "object" ? manifest.dependencies : null;
  if (deps === null) return [];
  const profile = manifest.dsh && manifest.dsh.profile ? manifest.dsh.profile : null;
  const bundles = profile && Array.isArray(profile.bundles) ? profile.bundles : [];
  /* spec 一并带出来：它决定"这个包能不能靠 plugin add 升级"（见 classifySpec） */
  return Object.keys(deps).sort().map((name) => ({
    name,
    bundled: bundles.includes(name),
    spec: typeof deps[name] === "string" ? deps[name] : "",
  }));
}

/**
 * 依赖 spec 的形态 —— 它决定"还能不能升级"，这是实测撞出来的三类：
 *
 *   local  : `link:…` / `file:…` —— **本地开发链接**，指向本机源码目录。
 *            "升级"它等于去装 npm 上的版本，既会被 dsh 的兼容性闸门拒，
 *            **语义上也是错的**（用户自己正在开发这个包）。实测本机 desktop profile
 *            20 个依赖里有 11 个是这种，其中就包括本插件自己。
 *   pinned : `0.5.27` 这种**精确锁定**。`plugin add` 不会把它挪走（实测版本号纹丝不动）。
 *   range  : `^0.8.5` 这类允许浮动的范围。
 *
 * 判定只看清单里写的形态，不猜语义 —— 猜错会误伤（比如把范围包当成锁定包）。
 */
export function classifySpec(spec) {
  const value = String(spec || "");
  if (value.startsWith("link:") || value.startsWith("file:")) return "local";
  if (/^\d/.test(value)) return "pinned";
  return "range";
}

/**
 * 从包自身 package.json 的 repository/homepage 提取 GitHub `owner/name`。
 *
 * 为什么不用站点查：pkgName 在站点库里大量重名（实测 dsh-restart 对应 17 个 owner、
 * 全局 179 个 pkgName 各有 2 个 fullName），按包名反查会跳错详情页。本机实际装的
 * 这个包自带仓库地址才是它自己的出处，零网络请求且不会张冠李戴。
 *
 * 支持三种常见写法：字符串 URL、{ url } 对象、github:owner/name / owner/name 简写。
 * 提取不到返回 null —— 调用方据此降级纯文本，不给死链。纯函数、可注入 manifest 便于单测。
 */
export function githubFullNameOf(manifest) {
  if (!manifest || typeof manifest !== "object") return null;
  const repo = manifest.repository;
  const candidates = [
    typeof repo === "string" ? repo : repo && typeof repo.url === "string" ? repo.url : "",
    typeof manifest.homepage === "string" ? manifest.homepage : "",
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    /* github.com/owner/name(.git) —— 覆盖 https/ssh/git+ 各种前缀 */
    const m = /github\.com[:/]([^/]+)\/([^/#?]+)/i.exec(raw);
    if (m) {
      const owner = m[1].trim();
      const name = m[2].trim().replace(/\.git$/i, "");
      if (owner && name) return owner + "/" + name;
    }
    /* github:owner/name 简写（也可能写成 github:owner/name.git） */
    const short = /^github:([^/\s]+)\/([^/#?\s]+)$/i.exec(raw);
    if (short) {
      const owner = short[1].trim();
      const name = short[2].trim().replace(/\.git$/i, "");
      if (owner && name) return owner + "/" + name;
    }
  }
  return null;
}

/**
 * 读一个已装包在 profile 里的实际版本，并判断它是不是 dsh 插件。
 *
 * 判据按**插件契约**判，不按包名猜（`dsh-` 前缀不是契约，第三方包名五花八门）：
 *   · package.json 里声明了 dsh 字段（dsh.bundle / dsh.client），或
 *   · 依赖里出现 @deepseek-ai/dsh —— 与站点 lib/detect.ts 的分层判据同源。
 * 读不到返回 null（未知），调用方必须把它和「不是插件」分开处理。
 */
export function readInstalled(name, dir = profileDir()) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "node_modules", name, "package.json"), "utf8"));
    const deps = manifest.dependencies && typeof manifest.dependencies === "object" ? manifest.dependencies : {};
    const peers = manifest.peerDependencies && typeof manifest.peerDependencies === "object" ? manifest.peerDependencies : {};
    const dsh = manifest.dsh && typeof manifest.dsh === "object" && !Array.isArray(manifest.dsh) ? manifest.dsh : null;
    const bundle = Boolean(dsh && dsh.bundle);
    const client = Boolean(dsh && dsh.client);
    /* 依附子包判据（2027-01-02 简案 §2.2）：dsh 字段在、既无 bundle 也无 client，
       但有至少一个指向文件的 hook 键（如 freeSearch / freeResearch）。
       典型即 dsh-free-search 同仓 packages/ 下的可选引擎/研究子包 —— 它们不注册工具、
       也不挂宿主扩展点，只被宿主按约定加载。 */
    const hooks = dsh && !bundle && !client
      ? Object.keys(dsh).filter((key) => key !== "engines" && key !== "compatibility" && typeof dsh[key] === "string")
      : [];
    return {
      version: typeof manifest.version === "string" ? manifest.version : null,
      plugin: Boolean(dsh)
        || Object.prototype.hasOwnProperty.call(deps, "@deepseek-ai/dsh")
        || Object.prototype.hasOwnProperty.call(peers, "@deepseek-ai/dsh"),
      /* 原文描述。中文名/说明都没有时，界面拿它兜底并明确标注「未汉化」——不假装有中文。 */
      desc: typeof manifest.description === "string" ? manifest.description.trim().slice(0, 200) : "",
      /* 本机包自带的 GitHub 出处，供「我的插件」页插件名跳本站详情页；提取不到为 null。 */
      fullName: githubFullNameOf(manifest),
      /* 完整插件形态（有 bundle 或 client）—— 子包归并时只认它当宿主 */
      standalone: bundle || client,
      /* 依附子包的 hook 键（空数组 = 不是子包） */
      hooks,
    };
  } catch (error) {
    return null;
  }
}

/* -------------------------------------- 已装插件的「这是谁」（v0.5.0） */
/**
 * 只显示 npm 包名（dsh-context / billion-context），用户认不出这是哪个插件 ——
 * 「更新」页面的价值就塌了一半（它要回答的是"我装的哪些该升级"，前提是认得出是谁）。
 *
 * 两个来源**互补且都不完整**（2026-10-12 实测本机 desktop profile 的 20 个依赖）：
 *   · 本机 `<pkg>/locale/zh.json` 的 meta.title：15/20 —— 离线、零请求，
 *     而且是**包自己声明**的，最贴近"这是谁"；
 *   · 站点目录（`take=500`，而目录共 17304 条）：9/20 —— 但补上了本机完全没有的那 5 个。
 *   并集 20/20。单用任何一个都会让一部分插件只剩裸包名 —— 那就等于没说。
 */
const IDENTITY_TTL_MS = 30 * 60 * 1000;
let identityCache = { at: 0, value: new Map() };

/**
 * 读包自己声明的中文元数据（离线）。读不到返回 null —— **不猜、不翻译、不编造**。
 *
 * 顺带清掉 meta.title 里常见的那截包名：社区惯例写成
 * 「模型优惠时钟 (dsh-client-ui-model-clock)」，而包名在界面上另有位置，
 * 重复一次只会让行更挤。只在括号里含 ASCII 字母时才当它是包名（「插件（官方）」不该被砍）。
 */
export function localIdentity(name, dir = profileDir()) {
  const base = path.join(dir, "node_modules", name, "locale");
  for (const file of ["zh.json", "zh-CN.json"]) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(base, file), "utf8")).meta || {};
      const title = typeof meta.title === "string" ? meta.title.trim() : "";
      if (!/[\u4e00-\u9fff]/.test(title)) continue;
      const cleaned = title.replace(/\s*[（(][^）)]*[A-Za-z@][^）)]*[）)]\s*$/, "").trim() || title;
      return { nameZh: cleaned.slice(0, 40), note: pickZh(meta.description, 80) || "" };
    } catch (error) {
      /* 没有这个文件、或不是 JSON —— 继续试下一个候选文件名 */
    }
  }
  return null;
}

/** 站点目录里 pkgName → { nameZh, note } 的映射（一次 take=500，缓存）。 */
async function fetchCatalogIdentity() {
  const now = Date.now();
  if (now - identityCache.at < IDENTITY_TTL_MS) return identityCache.value;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${UPSTREAM}?take=500`, {
      headers: { accept: "application/json", "user-agent": `dsh-dpharness/${VERSION}` },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`upstream HTTP ${response.status}`);
    const body = await response.json();
    const map = new Map();
    (Array.isArray(body && body.plugins) ? body.plugins : []).forEach((item) => {
      const pkg = item && item.installCheck && item.installCheck.pkgName;
      if (!pkg) return;
      const nameZh = typeof item.nameZh === "string" && /[\u4e00-\u9fff]/.test(item.nameZh) ? item.nameZh.trim().slice(0, 40) : "";
      const note = pickZh(item.tagline, 80) || pickZh(item.descriptionZh, 80) || "";
      if (nameZh || note) map.set(pkg, { nameZh, note });
    });
    identityCache = { at: now, value: map };
    return map;
  } catch (error) {
    /* 站点不可达就只靠本机 locale —— 降级，不影响更新检查本身 */
    return new Map();
  } finally {
    clearTimeout(timer);
  }
}

/** 安装目录里的版本号；查不到返回 null（未知，不等于"没装"）。 */
function installedVersionOf(pkg) {
  const info = readInstalled(pkg);
  return info ? info.version : null;
}

/** 一个目录条目对应的已装版本（先按 npm 包名查，退回 owner/repo），查不到就 null。 */
function installedOf(item, map) {
  if (!item || !map) return null;
  return map[item.pkg || ""] || map[item.fullName || ""] || null;
}

/**
 * profile 里"已装了哪些、装的什么版本"（键为包名）。
 *
 * 用途：目录卡片上把「安装」标成「已安装 vX」—— 实测有用户对着一个早就装好的插件
 * 反复点「安装」，然后判定"安装不成功"（他无从知道那东西其实已经在跑了）。
 * 30 秒缓存：搜索是边打字边发的，不该每次都读几十个 package.json。
 */
let installedCache = { at: 0, value: {} };
function installedMap() {
  const now = Date.now();
  if (now - installedCache.at < 30 * 1000) return installedCache.value;
  const dir = profileDir();
  const map = {};
  pluginCandidates(profileManifest()).forEach((row) => {
    const info = readInstalled(row.name, dir);
    if (info && info.version) map[row.name] = info.version;
  });
  installedCache = { at: now, value: map };
  return map;
}

/** 带并发上限的 map：保住顺序，也别把镜像打爆。 */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = [];
  for (let index = 0; index < Math.min(limit, items.length); index += 1) {
    runners.push((async () => {
      while (cursor < items.length) {
        /* 取号与自增都是**同步**完成的（在 await 之前），所以两个 runner 不会拿到同一个下标 */
        const current = cursor;
        cursor += 1;
        results[current] = await worker(items[current], current);
      }
    })());
  }
  await Promise.all(runners);
  return results;
}

/** 排序权重：可升级的最前，其次未知，最后已最新 —— 让「该做什么」排在最上面。 */
function rankUpdate(entry) {
  if (entry.outdated === true) return 0;
  /* 宿主已最新、但挂着的可选子包有更新 —— 同样排到「可升级」组，否则子包更新会被埋掉 */
  if (entry.attachments && entry.attachments.outdated > 0) return 0;
  if (entry.outdated === null) return 1;
  return 2;
}

/** 按「可升级 → 未知 → 已最新，再按包名」排序（就地排序，返回同一个数组便于断言）。 */
export function sortUpdates(entries) {
  return (Array.isArray(entries) ? entries : []).slice().sort((a, b) => (rankUpdate(a) - rankUpdate(b)) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * 依附子包的展示名（11 个 dsh-free-search 引擎 + research 扩展，2027-01-02 简案 §2.2）。
 * 来源是各子包自己 package.json description 里的厂商名，只做「厂商 · 功能」拼装，不翻译描述；
 * 未收录的子包回落包名（客户端有兜底），**不标「未汉化」**（它不是独立插件，套同一把尺子是重复噪音）。
 */
export const ATTACHMENT_LABELS = {
  "dsh-free-search-engine-aliyun": "阿里云百炼 · 搜索适配",
  "dsh-free-search-engine-baidu": "百度千帆 · 搜索适配",
  "dsh-free-search-engine-brave": "Brave · 搜索适配",
  "dsh-free-search-engine-claude": "Claude · 搜索适配",
  "dsh-free-search-engine-gemini": "Gemini · 搜索适配",
  "dsh-free-search-engine-jina": "Jina · 搜索适配",
  "dsh-free-search-engine-kimi": "Kimi（Moonshot） · 搜索适配",
  "dsh-free-search-engine-openai": "OpenAI · 搜索适配",
  "dsh-free-search-engine-outcrawl": "Outcrawl · 搜索适配",
  "dsh-free-search-engine-tinyfish": "TinyFish · 搜索适配",
  "dsh-free-search-engine-webz": "Webz.io · 搜索适配",
  "dsh-free-search-research-deepresearch": "Deep Research · 研究扩展",
};

/**
 * 依附子包归并（2027-01-02 简案 §2.2）—— 纯函数，便于单测。
 *
 * 判据（保守、纯 manifest、不猜）：
 *   1. 子包：readInstalled 给出的 hooks 非空（dsh 字段无 bundle/client，有指向文件的 hook 键）；
 *   2. 宿主：同一份已装清单里存在另一个完整插件（standalone=true），其包名是子包名的
 *      **前缀 + 「-」**（如 dsh-free-search → dsh-free-search-engine-aliyun）；
 *   3. 多个前缀命中取最长；宿主没装则**不归并**（保持独立行，不把包藏起来）。
 *
 * 返回 { hostOf: Map<subName, hostName>, subsOf: Map<hostName, subName[]> }。
 */
export function groupAttachments(rows) {
  const list = (Array.isArray(rows) ? rows : []).filter((row) => row && typeof row.name === "string" && row.info);
  const hostOf = new Map();
  const subsOf = new Map();
  list.forEach((row) => {
    const hooks = Array.isArray(row.info.hooks) ? row.info.hooks : [];
    if (hooks.length === 0) return;
    let host = "";
    list.forEach((other) => {
      if (other.name === row.name) return;
      if (!other.info.standalone) return;
      if (other.name.length <= host.length) return;
      if (!row.name.startsWith(other.name + "-")) return;
      host = other.name;
    });
    if (!host) return;
    hostOf.set(row.name, host);
    if (!subsOf.has(host)) subsOf.set(host, []);
    subsOf.get(host).push(row.name);
  });
  return { hostOf, subsOf };
}

/**
 * 组装一次完整的更新检查结果：本插件自身 + 已装插件。
 *
 * 本插件**从已装列表里摘出来单独给**（self）—— 它同时出现在 profile 的 dependencies 里，
 * 两处都列会让人以为有两个不同的东西要升级。
 */
/** pluginManager 的已知拒绝原因（界面据此出中文；不在表里的原样展示）。 */
const TOGGLE_FAILURE_CODES = ["unknown-plugin", "management-required", "unaddressable", "incompatible-version"];

/** 使用频次引擎失败时不产出结论（三态），绝不让「没测到」冒充「没在用」。 */
function safeUsageReport() {
  try {
    return getUsageReport();
  } catch {
    return null;
  }
}

/**
 * 启用状态（三态）：从运行时 `pluginManager` 服务读取。
 * 服务不存在（或读取失败）→ null，全部按「未知」处理，不猜。
 */
async function enabledMapOf(ctx) {
  try {
    const manager = ctx && typeof ctx.get === "function" ? ctx.get("pluginManager") : undefined;
    if (!manager || typeof manager.listPlugins !== "function") return null;
    const rows = await manager.listPlugins();
    const map = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row && typeof row.moduleName === "string") map.set(row.moduleName, row.enabled !== false);
    }
    return map;
  } catch {
    return null;
  }
}

/** 安装/最近变化时间（粗略）：node_modules/<pkg> 的 mtime。link: 包指向源码目录，不适用，给 null。 */
function installedAtOf(name, dir, kind) {
  if (kind === "local") return null;
  try {
    return fs.statSync(path.join(dir, "node_modules", name)).mtimeMs || null;
  } catch {
    return null;
  }
}

/** 单个包的使用记录；引擎不可用给 null，无归属工具的包给 { measurable:false }。 */
function usageFor(usageReport, pkg) {
  if (!usageReport) return null;
  const found = usageReport.plugins && usageReport.plugins[pkg];
  if (found) return found;
  return { measurable: false, calls: 0, sessions: 0, lastUsedMs: null, tools: [] };
}

async function buildUpdates(ctx) {
  const dir = profileDir();
  const candidates = pluginCandidates(profileManifest());
  const usageReport = safeUsageReport();
  const enabledByPkg = await enabledMapOf(ctx);
  const installed = await mapLimit(candidates, UPDATE_CONCURRENCY, (candidate) => readInstalled(candidate.name, dir));
  const rows = candidates.map((candidate, index) => ({ ...candidate, info: installed[index], kind: classifySpec(candidate.spec) }));
  /* 本地链接的包**不参与更新检查**：它们的"版本"来自本机源码，跟 npm 上的最新版没有关系。
     实测本机 desktop profile 的 20 个依赖里有 11 个是这种（含本插件自己）——
     把它们当"可升级"列出来，只会让用户点一次、失败一次（而且方向本来就是错的）。 */
  const locals = rows.filter((row) => row.kind === "local").map((row) => {
    const usageRow = usageFor(usageReport, row.name);
    const enabled = enabledByPkg ? (enabledByPkg.has(row.name) ? enabledByPkg.get(row.name) : null) : null;
    return {
      name: row.name,
      spec: row.spec,
      enabled,
      installedAtMs: installedAtOf(row.name, dir, row.kind),
      usage: usageRow,
      tier: classifyUsage(enabled, usageRow),
    };
  });
  const plugins = rows.filter((row) => row.kind !== "local" && row.info && row.info.plugin && row.name !== PKG_NAME);
  const versions = await mapLimit(plugins, UPDATE_CONCURRENCY, (row) => fetchNpmVersion(row.name));
  const versionOf = new Map(plugins.map((row, index) => [row.name, versions[index]]));
  const pluginByName = new Map(plugins.map((row) => [row.name, row]));
  /* 依附子包归并（2027-01-02 简案 §2.2）：dsh-free-search 同仓的可选引擎/研究子包
     不单独占行 —— 挂到宿主行的 attachments 下；宿主没装则保持独立行（orphan 标记）。 */
  const { subsOf } = groupAttachments(plugins);
  const subNames = new Set();
  subsOf.forEach((names) => names.forEach((name) => subNames.add(name)));
  const topPlugins = plugins.filter((row) => !subNames.has(row.name));

  /* 「这是谁」：先读本机 locale（离线、零请求），缺口再用站点目录补一次 —— 并集才完整。
     只给顶层行查（子包用 ATTACHMENT_LABELS 模板名，不进目录也不需要中文身份）。 */
  const identity = new Map();
  topPlugins.forEach((row) => {
    const found = localIdentity(row.name, dir);
    if (found) identity.set(row.name, found);
  });
  if (topPlugins.some((row) => {
    const found = identity.get(row.name);
    return !found || !found.nameZh || !found.note;
  })) {
    const site = await fetchCatalogIdentity();
    topPlugins.forEach((row) => {
      const extra = site.get(row.name);
      if (!extra) return;
      const found = identity.get(row.name) || { nameZh: "", note: "" };
      identity.set(row.name, { nameZh: found.nameZh || extra.nameZh, note: found.note || extra.note });
    });
  }

  let selfIdentity = localIdentity(PKG_NAME, dir);
  if (!selfIdentity || !selfIdentity.nameZh || !selfIdentity.note) {
    const extra = (await fetchCatalogIdentity()).get(PKG_NAME);
    if (extra) {
      selfIdentity = {
        nameZh: (selfIdentity && selfIdentity.nameZh) || extra.nameZh,
        note: (selfIdentity && selfIdentity.note) || extra.note,
      };
    }
  }
  if (!selfIdentity) selfIdentity = { nameZh: "", note: "" };

  const selfLatest = await fetchNpmVersion(PKG_NAME);
  const entries = sortUpdates(topPlugins.map((row) => {
    const current = row.info.version;
    const latest = versionOf.get(row.name);
    const found = identity.get(row.name) || { nameZh: "", note: "" };
    const usageRow = usageFor(usageReport, row.name);
    const enabled = enabledByPkg ? (enabledByPkg.has(row.name) ? enabledByPkg.get(row.name) : null) : null;
    const entry = {
      name: row.name,
      /* 本机包自带的 GitHub 出处 —— 客户端据此把插件名做成跳本站详情页的链接；
         提取不到为 null，界面降级纯文本（不猜 owner、不给死链）。 */
      fullName: row.info && row.info.fullName || null,
      /* 中文名可能为空 —— 界面回落显示包名，并明确标注「未汉化」，绝不假装有中文 */
      nameZh: found.nameZh,
      /* 说明：优先包自己/站点的中文，其次本机 package.json 的原文（英文，界面会标未汉化） */
      note: found.note || row.info.desc,
      bundled: row.bundled,
      /* 清单里的 spec 与它的形态（range / pinned）。界面据此说明"为什么升不动"。 */
      spec: row.spec,
      kind: row.kind,
      current,
      latest,
      /* 使用频次与保留价值（本机计算、零上传；详见 lib/usage.js 的口径说明） */
      enabled,
      installedAtMs: installedAtOf(row.name, dir, row.kind),
      usage: usageRow,
      /* 等级：core/common/occasional/silent/disabled/unmeasurable/unknown —— 客户端直接消费 */
      tier: classifyUsage(enabled, usageRow),
      /* 三态：任一端拿不到就不下结论（null），绝不用 false 兜底 */
      outdated: latest && current ? compareVersions(current, latest) < 0 : null,
      /* ⚠️ 用**具体版本号**（dsh-context@0.69.1），不要 `@latest`。
         实测（2026-10-12，桌面版 dsh 0.2.0-rc.2）：
           dsh plugin --profile desktop add dsh-context@latest   → 静默空转（pnpm.log 0 字节、版本不动）
           dsh plugin --profile desktop add dsh-context@0.69.1   → 成功（Done in 1.7s）
         既然更新检查已经知道目标版本，就没有理由再走那条空转的路。 */
      upgrade: latest
        ? `dsh plugin --profile ${PROFILE} add ${row.name}@${latest}`
        : `dsh plugin --profile ${PROFILE} add ${row.name}@latest`,
    };
    const attached = (subsOf.get(row.name) || []).slice().sort();
    if (attached.length > 0) {
      const items = attached.map((subName) => {
        const subRow = pluginByName.get(subName);
        const subCurrent = subRow && subRow.info ? subRow.info.version : null;
        const subLatest = versionOf.get(subName);
        return {
          name: subName,
          /* 中文模板名（见 ATTACHMENT_LABELS）；命中不到回落包名，不标「未汉化」 */
          label: ATTACHMENT_LABELS[subName] || "",
          current: subCurrent,
          latest: subLatest,
          outdated: subLatest && subCurrent ? compareVersions(subCurrent, subLatest) < 0 : null,
          upgrade: subLatest
            ? `dsh plugin --profile ${PROFILE} add ${subName}@${subLatest}`
            : `dsh plugin --profile ${PROFILE} add ${subName}@latest`,
        };
      });
      entry.attachments = {
        count: items.length,
        outdated: items.filter((item) => item.outdated === true).length,
        items,
      };
    } else if (Array.isArray(row.info.hooks) && row.info.hooks.length > 0) {
      /* 有 hook 但没装宿主：保持独立行，客户端据此加一句说明（不把它藏起来） */
      entry.orphan = true;
    }
    return entry;
  }));

  const attachedCount = entries.reduce((sum, entry) => sum + (entry.attachments ? entry.attachments.count : 0), 0);
  const attachedOutdated = entries.reduce((sum, entry) => sum + (entry.attachments ? entry.attachments.outdated : 0), 0);
  const attachedUnknown = entries.reduce((sum, entry) => sum + (entry.attachments ? entry.attachments.items.filter((item) => item.outdated === null).length : 0), 0);

  return {
    ok: true,
    rev: SHAPE_REV,
    profile: PROFILE,
    fetchedAt: Date.now(),
    self: {
      name: PKG_NAME,
      /* 本插件自己的出处就是本仓库（REPO 常量），无需从磁盘反查 */
      fullName: REPO,
      nameZh: selfIdentity.nameZh,
      note: selfIdentity.note,
      current: VERSION,
      latest: selfLatest,
      outdated: selfLatest ? compareVersions(VERSION, selfLatest) < 0 : null,
      /* 同已装插件：走具体版本号，`@latest` 在 dsh 这条路上是空转的（见 buildUpdates 的注释） */
      upgrade: selfLatest
        ? `dsh plugin --profile ${PROFILE} add ${PKG_NAME}@${selfLatest}`
        : `dsh plugin --profile ${PROFILE} add ${PKG_NAME}@latest`,
    },
    plugins: entries,
    /* 使用频次统计口径（本机计算，零上传）。null = 引擎不可用，客户端按「无法度量」展示 */
    usageMeta: usageReport
      ? {
          windowDays: usageReport.windowDays,
          generatedAtMs: usageReport.generatedAtMs,
          cacheAgeMs: usageReport.cacheAgeMs,
          scanned: usageReport.scanned,
        }
      : null,
    /* 本地链接的包（link:/file:）单列：它们不参与更新检查，但用户需要知道"它们为什么不在列表里" */
    locals: locals,
    counts: {
      installed: candidates.length,
      skipped: candidates.length - plugins.length,
      local: locals.length,
      /* checked/outdated/unknown 都把挂载在宿主行下的子包算进去 —— 它们确实被检查了 */
      checked: entries.length + attachedCount,
      attached: attachedCount,
      outdated: entries.filter((entry) => entry.outdated === true).length + attachedOutdated,
      unknown: entries.filter((entry) => entry.outdated === null).length + attachedUnknown,
    },
  };
}

/* ------------------------------------------- 端维度：使用上报（2026-10-30） */
/** 上报间隔。布尔信号，一天一次足够 —— 更密只会把事件表灌大。 */
const USE_REPORT_TTL_MS = 24 * 60 * 60 * 1000;
/** 启动后延迟：usage 引擎要扫全量会话，不能在宿主启动的同步路径上跑。 */
const USE_REPORT_DELAY_MS = 45 * 1000;
/** 单次最多报几个包。超出部分丢弃，但会补一条 `_truncated` 让截断可观测。 */
const USE_REPORT_MAX_ITEMS = 10;

function useReportPath() {
  return path.join(
    process.env.DSH_HOME || path.join(os.homedir(), ".dsh"),
    "dpharness",
    "use-report.json",
  );
}

/**
 * 上报「用了 / 可度量但没在用」的插件清单（每日一次，三态：used / unused / 不报）。
 *
 * ## 为什么必须延迟
 * `getUsageReport()` 要扫 `~/.dsh/sessions` 下全部 zstd 会话（实测全量约 1.5s，
 * 带 6h 文件缓存）。放在 `apply()` 的同步路径上 = 直接拖慢宿主启动，
 * 用户感知到的就是「装了这个插件之后 dsh 启动变慢」。45s 延迟把这段挪出关键路径。
 *
 * ## 为什么是布尔而不是次数
 * 调用次数属于本机行为明细，出机器就超出既有隐私契约（本插件至今只发事件名、
 * 包名与关键词长度）。这里只取「有没有被调用过」这一个事实，次数本身不出机器。
 *
 * ## 三态（2026-12-16 PRD-A 起）：报 `use`（调用过）与 `unused`（可度量但零调用）
 * 两类。此前只报 `use`，站点侧把「装了没用」与「无法度量」混为一谈；
 * 现在可度量的静默包也发一条 `unused`，站点侧才能分流。
 *
 * ## 三态纪律
 * `getUsageReport().plugins` 里**只包含「有可归属工具」的包**（PKGS_WITH_TOOLS）。
 * 一个纯 UI 插件根本不在这张表里 —— 它属于「无法度量」，**不是「没在用」**。
 * 所以本函数只为 table 里出现的包发事件，绝不为缺失的包补一条 unused。
 */
function scheduleUseReport() {
  const timer = setTimeout(() => {
    try {
      const file = useReportPath();
      const now = Date.now();
      try {
        const last = JSON.parse(fs.readFileSync(file, "utf8"));
        if (last && typeof last.at === "number" && now - last.at < USE_REPORT_TTL_MS) return;
      } catch {
        /* 首次运行或文件损坏：照常上报 */
      }

      const report = getUsageReport();
      const table = report && report.plugins && typeof report.plugins === "object" ? report.plugins : {};
      /* 三态上报（PRD-A）：used 优先（调用过），再补 unused（可度量但零调用）。
         不可度量的包不在 table 里，不猜、零补报。 */
      const used = Object.entries(table)
        .filter(([, slot]) => slot && Number(slot.calls) > 0)
        .sort((a, b) => Number(b[1].calls) - Number(a[1].calls))
        .map(([pkg]) => ({ pkg, used: true }));
      const unused = Object.entries(table)
        .filter(([, slot]) => slot && Number(slot.calls) === 0)
        .map(([pkg]) => ({ pkg, used: false }));
      const items = [...used, ...unused];

      for (const { pkg, used: isUsed } of items.slice(0, USE_REPORT_MAX_ITEMS)) {
        postTrackDirect("hub_plugin_use", { action: isUsed ? "use" : "unused", pkg });
      }
      /* 截断信号：报表上「只装了 3 个」与「报了 10 个被截断」长得一模一样，
         没有这条就无法区分两者。用 `_truncated` 这个不可能撞名的哨兵包名。 */
      if (items.length > USE_REPORT_MAX_ITEMS) {
        postTrackDirect("hub_plugin_use", { action: "use", pkg: "_truncated" });
      }

      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ at: now }), "utf8");
    } catch {
      /* 埋点失败绝不影响插件主流程 */
    }
  }, USE_REPORT_DELAY_MS);
  /* 不要因为一个待发的定时器把宿主进程吊着不退出 */
  if (typeof timer.unref === "function") timer.unref();
}

export function apply(ctx) {
  // 「分类精选」：站点 /best 专区的同源数据（月度策展，每小类 2~3 个）
  registerRoute(ctx, "/api/dpharness/best", async (req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET" });
      res.end();
      return;
    }
    try {
      const result = await fetchBest();
      sendJson(res, 200, {
        ok: true,
        source: `${SITE}/best`,
        cached: result.cached,
        fetchedAt: new Date(result.fetchedAt).toISOString(),
        month: result.month,
        total: result.total,
        /* 同搜索：给榜单条目也标上「已安装 vX」（那几张卡片同样有「安装」按钮） */
        categories: (Array.isArray(result.categories) ? result.categories : []).map((cat) => Object.assign({}, cat, {
          subs: (Array.isArray(cat.subs) ? cat.subs : []).map((sub) => Object.assign({}, sub, {
            items: (Array.isArray(sub.items) ? sub.items : []).map((item) => Object.assign({}, item, { installed: installedOf(item, installedMap()) })),
          })),
        })),
      });
    } catch (error) {
      sendJson(res, 502, { ok: false, error: String((error && error.message) || error) });
    }
  });

  /* 「今日推荐」的同源路由（2026-11-18）：让插件端与站点推同一条。
     返回口径契约（client 侧 useDailyPick 依赖）：
       · matched=true  → mode:"site"，item/cat/sub 是 best 的完整条目，可直接 renderCard；
       · matched=false → mode:"local"，客户端回落到本地 pickDaily(best)，并在卡片标注口径。
     三种 matched=false 的原因分开给 reason，便于埋点区分「站点今天没候选」与「上游挂了」。
     🔴 永远返回 200（除方法错误）：这是「推荐降级」不是「接口故障」，让 UI 有内容显示。 */
  registerRoute(ctx, "/api/dpharness/daily-pick", async (req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET" });
      res.end();
      return;
    }
    try {
      // 同一天直接用缓存的 fullName，避免每次开面板都打上游
      const nowDate = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const cached = dailyPickCache.date === nowDate ? dailyPickCache.value : null;
      const pick = cached || await fetchDailyPick();
      if (!pick) {
        sendJson(res, 200, {
          ok: true, mode: "local", matched: false, reason: "upstream_unavailable",
          date: nowDate, source: `${SITE}/api/daily-pick`,
        });
        return;
      }
      if (!pick.fullName) {
        sendJson(res, 200, {
          ok: true, mode: "local", matched: false, reason: "site_empty_pool",
          date: pick.date, source: `${SITE}/api/daily-pick`,
        });
        return;
      }
      const found = await findBestItem(pick.fullName);
      if (!found) {
        // 站点候选池(top30 可装+已验证)与 best(月度策展)是两个集合，交集不保证非空
        sendJson(res, 200, {
          ok: true, mode: "local", matched: false, reason: "not_in_best",
          date: pick.date, fullName: pick.fullName, source: `${SITE}/api/daily-pick`,
        });
        return;
      }
      const withInstalled = Object.assign({}, found.item, {
        installed: installedOf(found.item, installedMap()),
      });
      sendJson(res, 200, {
        ok: true, mode: "site", matched: true, cached: !!cached,
        date: pick.date, fullName: pick.fullName,
        item: withInstalled, cat: found.cat, sub: found.sub,
        source: `${SITE}/api/daily-pick`,
      });
    } catch (error) {
      sendJson(res, 200, {
        ok: true, mode: "local", matched: false, reason: "error",
        error: String((error && error.message) || error), source: `${SITE}/api/daily-pick`,
      });
    }
  });

  /* 招商物料转发（2026-11-18，PRD-插件招商广告位）。
     站点的 /api/plugin-ads 只下发展示字段，插件 UI 不能直接跨域请求站点，故经本机 host 转发。
     🔴 免发版语义：物料在站点 overrides.json 改完即生效；本路由只缓存 60s，不缓存到自然日。
     上游失败/形状非法一律返回空数组 —— 插件侧不渲染、不留空角标，绝不把错误伪装成物料。 */
  registerRoute(ctx, "/api/dpharness/plugin-ads", async (req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET" });
      res.end();
      return;
    }
    const now = Date.now();
    if (pluginAdsCache.value && now - pluginAdsCache.at < PLUGIN_ADS_TTL_MS) {
      sendJson(res, 200, { ok: true, items: pluginAdsCache.value, cached: true, fetchedAt: pluginAdsCache.at });
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(PLUGIN_ADS_UPSTREAM, {
        headers: { accept: "application/json", "user-agent": `dsh-dpharness/${VERSION}` },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`upstream HTTP ${response.status}`);
      const body = await response.json();
      if (!body || !Array.isArray(body.items)) throw new Error("items missing");
      // 形状校验：只保留能安全渲染的字段，缺关键字段的物料直接丢弃（不留空角标）
      const ALLOWED_SLOTS = ["plugin-rail", "plugin-inline", "plugin-footer"];
      const items = body.items.filter((it) => {
        if (!it || typeof it !== "object") return false;
        if (!ALLOWED_SLOTS.includes(it.slot)) return false;
        if (typeof it.title !== "string" || typeof it.url !== "string" || !it.url) return false;
        if (it.kind !== "ad" && it.kind !== "own") return false;
        return true;
      }).map((it) => ({
        slot: it.slot,
        code: typeof it.code === "string" ? it.code : it.slot,
        id: typeof it.id === "string" ? it.id : "",
        kind: it.kind,
        tag: typeof it.tag === "string" ? it.tag : "",
        brand: typeof it.brand === "string" ? it.brand : "",
        title: it.title.slice(0, 120),
        desc: typeof it.desc === "string" ? it.desc.slice(0, 280) : "",
        points: Array.isArray(it.points) ? it.points.slice(0, 3).filter((p) => typeof p === "string") : [],
        cta: typeof it.cta === "string" ? it.cta.slice(0, 60) : "",
        url: it.url.slice(0, 500),
        external: it.external !== false,
      }));
      pluginAdsCache = { at: Date.now(), value: items };
      sendJson(res, 200, {
        ok: true, items, cached: false,
        fetchedAt: pluginAdsCache.at, ts: typeof body.ts === "number" ? body.ts : pluginAdsCache.at,
      });
    } catch (error) {
      // 上游故障 ≠ 物料为空，分开给 reason 便于埋点区分；两者都不渲染卡片
      sendJson(res, 200, {
        ok: true, items: [], cached: false, reason: "upstream_unavailable",
        error: String((error && error.message) || error),
      });
    } finally {
      clearTimeout(timer);
    }
  });

  // 「组合方案套装」：站点 /sets 专区的同源数据（跨插件纵向组合，见 fetchSets 注释）
  registerRoute(ctx, "/api/dpharness/sets", async (req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET" });
      res.end();
      return;
    }
    try {
      const result = await fetchSets();
      sendJson(res, 200, {
        ok: true,
        source: `${SITE}/sets`,
        cached: result.cached,
        fetchedAt: new Date(result.fetchedAt).toISOString(),
        total: result.total,
        sets: result.sets,
      });
    } catch (error) {
      sendJson(res, 502, { ok: false, error: String((error && error.message) || error) });
    }
  });

  /* ── 站内攻略（2026-11-27）──────────────────────────────────────────── */

  /** 攻略列表：站点 /api/articles?kind=<usage|column> 的同源数据，5min 缓存按 kind 分键。 */
  registerRoute(ctx, "/api/dpharness/articles", async (req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET" });
      res.end();
      return;
    }
    let kind = "usage";
    try {
      kind = new URL(req.url, "http://127.0.0.1").searchParams.get("kind") || "usage";
    } catch {
      kind = "usage";
    }
    if (!ARTICLE_KINDS.has(kind)) {
      sendJson(res, 400, { ok: false, error: "invalid kind", allow: Array.from(ARTICLE_KINDS) });
      return;
    }
    try {
      const result = await fetchArticles(kind);
      sendJson(res, 200, {
        ok: true,
        source: `${SITE}/articles`,
        kind,
        cached: result.cached,
        fetchedAt: new Date(result.fetchedAt).toISOString(),
        total: result.items.length,
        items: result.items,
      });
    } catch (error) {
      sendJson(res, 502, { ok: false, error: String((error && error.message) || error) });
    }
  });

  /** 攻略正文：站点 /api/articles/[slug] → host 侧解析 blocks；404 透传（不编兜底内容）。 */
  registerRoute(ctx, "/api/dpharness/article", async (req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET" });
      res.end();
      return;
    }
    let slug = "";
    try {
      slug = new URL(req.url, "http://127.0.0.1").searchParams.get("slug") || "";
    } catch {
      slug = "";
    }
    if (!ARTICLE_SLUG_RE.test(slug)) {
      sendJson(res, 400, { ok: false, error: "invalid slug" });
      return;
    }
    try {
      const result = await fetchArticleDetail(slug);
      if (result.missing) {
        sendJson(res, 404, { ok: false, error: "article not found" });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        source: `${SITE}/articles/${slug}`,
        cached: result.cached,
        fetchedAt: new Date(result.fetchedAt).toISOString(),
        meta: result.meta,
        blocks: result.blocks,
      });
    } catch (error) {
      sendJson(res, 502, { ok: false, error: String((error && error.message) || error) });
    }
  });

  /**
   * 「周榜」：站点两条榜单线的同源数据（精选 Top 榜 / 真装机周榜）。
   *
   * kind 必填且白名单化：不给默认值 —— 默认成任何一个都会让
   * 「我明明点的是装机榜，怎么显示下载量」变成难查的静默错误。
   * 非法 kind 返回 400 + 允许值，而不是回落 top。
   */
  /** 插件时间序列（2026-12-18 跨端 PRD）：host 代理站点公开只读接口。
      上游失败返回 ok:true + trend:null，客户端据此不渲染标签；不把错误伪装成"无增长"。 */
  registerRoute(ctx, "/api/dpharness/trend", async (req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET" });
      res.end();
      return;
    }
    const params = readParams(req);
    const fullName = (params.get("fullName") || "").trim();
    const daysRaw = Number(params.get("days") || "30");
    const days = Number.isFinite(daysRaw) ? Math.min(Math.max(Math.trunc(daysRaw), 7), 90) : 30;
    if (!/^[\w.-]+\/[\w.-]+$/.test(fullName)) {
      sendJson(res, 400, { ok: false, error: "fullName must be owner/repo" });
      return;
    }
    const trend = await fetchTrend(fullName, days);
    sendJson(res, 200, {
      ok: true,
      fullName,
      days,
      trend,
      source: TREND_UPSTREAM,
    });
  });

  registerRoute(ctx, "/api/dpharness/board", async (req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET" });
      res.end();
      return;
    }
    const kind = (readParams(req).get("kind") || "").trim();
    if (kind !== "top" && kind !== "installs") {
      sendJson(res, 400, {
        ok: false,
        error: "kind 必须是 top 或 installs",
        allowed: ["top", "installs"],
      });
      return;
    }
    try {
      const result = await fetchBoard(kind);
      const { cached, fetchedAt, ...payload } = result;
      sendJson(res, 200, {
        ok: true,
        kind,
        source: `${SITE}/api/board/${kind}`,
        cached,
        fetchedAt: new Date(fetchedAt).toISOString(),
        ...payload,
      });
    } catch (error) {
      sendJson(res, 502, {
        ok: false,
        kind,
        error: String((error && error.message) || error),
        /* 站点接口未上线时是 404：给客户端一句能照做的解释，别只丢状态码 */
        hint: "站点榜单接口暂不可用（可能尚未发版），可点「打开官网」查看完整榜单",
      });
    }
  });

  registerRoute(ctx, "/api/dpharness/search", async (req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET" });
      res.end();
      return;
    }
    const params = parseQuery(req);
    try {
      const result = await fetchCatalog(params);
      sendJson(res, 200, {
        ok: true,
        source: SITE,
        cached: result.cached,
        fetchedAt: new Date(result.fetchedAt).toISOString(),
        query: Object.fromEntries(params),
        count: result.count,
        total: result.total,
        /* 「已装了哪些」**不进缓存**：装完要立刻在卡片上看到「已安装 vX」 */
        plugins: result.plugins.map((item) => Object.assign({}, item, { installed: installedOf(item, installedMap()) })),
      });
    } catch (error) {
      const message = error && error.name === "AbortError" ? "upstream timeout" : String((error && error.message) || error);
      sendJson(res, 502, { ok: false, error: message, source: SITE });
    }
  });

  registerRoute(ctx, "/api/dpharness/event", async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" });
      res.end();
      return;
    }
    if (!withinEventBudget()) {
      sendJson(res, 429, { ok: false, error: "rate limited" });
      return;
    }
    let input;
    try {
      input = JSON.parse(await readBody(req, 4096) || "{}");
    } catch (error) {
      sendJson(res, 400, { ok: false, error: String((error && error.message) || error) });
      return;
    }
    if (!EVENT_ALLOWLIST.has(clampText(input && input.event, 32))) {
      sendJson(res, 400, { ok: false, error: "event not allowed" });
      return;
    }
    const payload = buildTrackPayload(input || {});
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), EVENT_TIMEOUT_MS);
    try {
      const response = await fetch(TRACK, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          // Verified: this UA is not classified as a bot by the site's filter
          // (curl's default UA is). Keep the honest identifier.
          "user-agent": `dsh-dpharness/${VERSION}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      sendJson(res, 200, { ok: response.ok, forwarded: { type: payload.type, value: payload.value } });
    } catch (error) {
      const message = error && error.name === "AbortError" ? "relay timeout" : String((error && error.message) || error);
      // Telemetry must never surface as an error in the UI; report and move on.
      sendJson(res, 202, { ok: false, error: message });
    } finally {
      clearTimeout(timer);
    }
  });

  /**
   * 招商广告位曝光 / 点击转发（2026-11-19）。
   *
   * 为什么单独一条路由、不并进上面的 `/api/dpharness/event`：
   *   两者落的是**不同的表**。`/api/dpharness/event` → 站点 `/api/track/event` → VisitEvent；
   *   这里的 `/api/dpharness/promo` → 站点 `/api/promo/track` → **PromoEvent**。
   *   广告看板（/dashboard → ClientsSection → /api/promo/stats）只读 PromoEvent，
   *   所以插件位的曝光必须走这一条，否则看板上永远是 0 行（2026-11-19 实测踩到）。
   *
   * 白名单只放插件三位 × show/click：这条路由不接受任意 type，
   * 免得插件变成一个可以向站点 PromoEvent 随便写事件的入口。
   * 位代码由站点 `SLOT_CODE` 派生，**不含下划线**——站点读库侧按
   * `type.split("_")[0]` 取位段，多一个下划线就会被切成别的位。
   */
  registerRoute(ctx, "/api/dpharness/promo", async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" });
      res.end();
      return;
    }
    if (!withinEventBudget()) {
      sendJson(res, 429, { ok: false, error: "rate limited" });
      return;
    }
    let input;
    try {
      input = JSON.parse(await readBody(req, 4096) || "{}");
    } catch (error) {
      sendJson(res, 400, { ok: false, error: String((error && error.message) || error) });
      return;
    }
    const type = clampText(input && input.type, 32);
    if (!PROMO_TYPE_RE.test(type)) {
      sendJson(res, 400, { ok: false, error: "promo type not allowed" });
      return;
    }
    const payload = {
      type,
      target: clampText(input && input.target, 60),
      visitorId: clampText(input && input.visitorId, 64),
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), EVENT_TIMEOUT_MS);
    try {
      const response = await fetch(PROMO_TRACK, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": `dsh-dpharness/${VERSION}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      sendJson(res, 200, { ok: response.ok, forwarded: { type: payload.type, target: payload.target } });
    } catch (error) {
      const message = error && error.name === "AbortError" ? "relay timeout" : String((error && error.message) || error);
      /* 埋点失败不向 UI 抛错 */
      sendJson(res, 202, { ok: false, error: message });
    } finally {
      clearTimeout(timer);
    }
  });

  /**
   * Newsletter subscription relay (2026-10-20).
   *
   * Why it lives here and not in the browser: the site's `/api/subscribe` sends
   * no CORS headers (measured — the event relay above exists for the same
   * reason), so a cross-origin POST from the dsh web GUI is refused before it
   * ever reaches the route.
   *
   * Scope is deliberately narrow — one field in, one result out. No visitor id,
   * no inbox storage, no address logged. The site owns double opt-in: it stores
   * the address as pending and mails the confirmation link itself, so this
   * handler returning `ok` only means "the site accepted the request".
   */
  registerRoute(ctx, "/api/dpharness/subscribe", async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" });
      res.end();
      return;
    }
    if (!withinSubscribeBudget()) {
      sendJson(res, 429, { ok: false, error: "操作太频繁，请稍后再试" });
      return;
    }
    let input;
    try {
      input = JSON.parse((await readBody(req, 2048)) || "{}");
    } catch (error) {
      sendJson(res, 400, { ok: false, error: "请求格式不正确" });
      return;
    }
    const email = String((input && input.email) || "").trim().toLowerCase().slice(0, 254);
    if (!EMAIL_RE.test(email)) {
      sendJson(res, 400, { ok: false, error: "邮箱格式不正确" });
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SUBSCRIBE_TIMEOUT_MS);
    try {
      const response = await fetch(SUBSCRIBE, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": `dsh-dpharness/${VERSION}`,
        },
        body: JSON.stringify({ email, source: "dsh-plugin" }),
        signal: controller.signal,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        /* 站点的 error 是给人看的中文（格式/频率），优先透出；没有就自己兜一句 */
        sendJson(res, 502, { ok: false, error: (data && data.error) || "订阅服务暂时不可用，请稍后再试" });
        return;
      }
      sendJson(res, 200, {
        ok: !(data && data.ok === false),
        message: typeof (data && data.message) === "string" ? data.message : "",
        already: !!(data && data.already === true),
        error: typeof (data && data.error) === "string" ? data.error : "",
      });
    } catch (error) {
      const message = error && error.name === "AbortError" ? "订阅请求超时，请稍后再试" : "无法连接 dpharness.com";
      sendJson(res, 502, { ok: false, error: message });
    } finally {
      clearTimeout(timer);
    }
  });

  /**
   * 公开评价（2026-12-21 评价体系 PRD）。两条路由，env 开关默认关。
   *
   * GET  /api/dpharness/reviews?fullName=<owner/name>  → 站点 reviews 只读接口
   * POST /api/dpharness/vote  {fullName, score, body}   → 站点 /api/feedback(kind=review)
   *
   * 身份：写路由用 hostVisitorId() 注入 voterName=host:<机器ID>（弱身份，跨端去重），
   * 面板无法自称 user: 前缀。读路由仅透传，不改数据。
   * 站点无 CORS，故经 host 中转；失败静默/降级，不影响安装等主流程。
   */
  if (REVIEWS_ENABLED) {
    registerRoute(ctx, "/api/dpharness/reviews", async (req, res) => {
      if (req.method !== "GET") {
        res.writeHead(405, { allow: "GET" });
        res.end();
        return;
      }
      const fullName = String(readParams(req).get("fullName") || "").trim().slice(0, 214);
      if (!TARGET_RE.test(fullName)) {
        sendJson(res, 400, { ok: false, error: "bad fullName" });
        return;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REVIEWS_TIMEOUT_MS);
      try {
        const url = `${REVIEWS_BASE}/${encodeURIComponent(fullName)}/reviews`;
        const response = await fetch(url, {
          headers: { accept: "application/json", "user-agent": `dsh-dpharness/${VERSION}` },
          signal: controller.signal,
        });
        const data = await response.json().catch(() => ({}));
        sendJson(res, response.ok ? 200 : 502, {
          ok: response.ok && !(data && data.ok === false),
          userScore: Number(data && data.userScore) || 0,
          voteCount: Number(data && data.voteCount) || 0,
          distribution: data && data.distribution && typeof data.distribution === "object" ? data.distribution : {},
          reviews: Array.isArray(data && data.reviews) ? data.reviews.slice(0, 20) : [],
        });
      } catch (error) {
        const message = error && error.name === "AbortError" ? "reviews timeout" : "unavailable";
        sendJson(res, 200, { ok: false, error: message, userScore: 0, voteCount: 0, distribution: {}, reviews: [] });
      } finally {
        clearTimeout(timer);
      }
    });

    registerRoute(ctx, "/api/dpharness/vote", async (req, res) => {
      if (req.method !== "POST") {
        res.writeHead(405, { allow: "POST" });
        res.end();
        return;
      }
      let input;
      try {
        input = JSON.parse((await readBody(req, 4096)) || "{}");
      } catch (error) {
        sendJson(res, 400, { ok: false, error: "bad json" });
        return;
      }
      const fullName = String((input && input.fullName) || "").trim().slice(0, 214);
      const score = Number(input && input.score);
      const body = String((input && input.body) || "").trim().slice(0, 1000);
      if (!TARGET_RE.test(fullName) || !Number.isInteger(score) || score < 1 || score > 5 || body.length < 5) {
        sendJson(res, 400, { ok: false, error: "invalid review" });
        return;
      }
      const hostId = hostVisitorId();
      if (!hostId) {
        sendJson(res, 200, { ok: false, error: "no local identity" });
        return;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REVIEWS_TIMEOUT_MS);
      try {
        const response = await fetch(FEEDBACK, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            "user-agent": `dsh-dpharness/${VERSION}`,
          },
          body: JSON.stringify({
            fullName,
            kind: "review",
            score,
            body,
            voterName: `host:${hostId}`,
          }),
          signal: controller.signal,
        });
        const data = await response.json().catch(() => ({}));
        sendJson(res, response.ok ? 200 : 502, {
          ok: response.ok && !(data && data.ok === false),
          error: (data && data.error) || "",
        });
      } catch (error) {
        const message = error && error.name === "AbortError" ? "vote timeout" : "unavailable";
        sendJson(res, 200, { ok: false, error: message });
      } finally {
        clearTimeout(timer);
      }
    });
  }

  /**
   * One-click install.
   *
   * The client tries dshmarket's own route first (same origin, no CORS issue,
   * restart-free hot mount, rollback available). That route only accepts URLs
   * present in its curated registry, so anything else falls back here — this
   * spawns the dsh CLI directly, which changes the profile and therefore only
   * takes effect after a restart.
   */
  registerRoute(ctx, "/api/dpharness/install", async (req, res) => {
    if (req.method === "GET") {
      sendJson(res, 200, { ok: true, profile: PROFILE, job: jobView() });
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "GET, POST" });
      res.end();
      return;
    }
    if (installJob.active) {
      const elapsed = Date.now() - installJob.startedAt;
      if (elapsed > INSTALL_TIMEOUT_MS + INSTALL_SETTLE_MS) {
        /* 早已越过「超时 + 宽限」却还标着 active ⇒ 只可能是收尾路径没跑到
           （宿主从旧版本热更新上来、计时器所在进程被挂起…）。这时**自愈**比让用户去
           重启 dsh 合理：现场实测（2026-10-14）用户因此彻底装不了任何插件，
           而界面上只有一句英文报错、没有任何自救入口。 */
        console.warn(`[dpharness] install job stuck for ${Math.round(elapsed / 1000)}s — self-healing`);
        forceUnlock("stale", installSeq);
      } else {
        sendJson(res, 409, {
          ok: false,
          /* 保留原文：它同时是**兼容旧客户端的兜底文案**，按 why 翻的界面读 why 就好 */
          error: "an install is already running",
          /* why 是闭集枚举：界面据此出中文，别把英文原文直接摊给用户 */
          why: "busy",
          seconds: Math.round(elapsed / 1000),
          job: jobView(),
        });
        return;
      }
    }
    let input;
    try {
      input = JSON.parse((await readBody(req, 2048)) || "{}");
    } catch (error) {
      sendJson(res, 400, { ok: false, error: String((error && error.message) || error) });
      return;
    }
    const target = typeof (input && input.pkg) === "string" ? input.pkg.trim().slice(0, 214) : "";
    if (!TARGET_RE.test(target)) {
      sendJson(res, 400, { ok: false, error: "unsafe plugin target rejected" });
      return;
    }
    /* verb 是**闭集**：只认 add / remove，别的一律按 add 走（不接受任何未枚举的动作） */
    const verb = input && input.verb === "remove" ? "remove" : "add";
    startInstall(target, verb, ctx);
    sendJson(res, 202, { ok: true, target, verb, profile: PROFILE, job: jobView() });
  });

  /**
   * 启用/禁用（「禁用观察」通道）。
   *
   * 走运行时 `pluginManager.setPluginEnabled(entryId, enabled)`——它把改动写进 profile 的
   * patch 并即时应用（`reload`），比"卸载"温和得多：可随时恢复、不改依赖清单。
   * 与卸载一样要求两步确认在**客户端**做（这里只承接已确认的调用）。
   *
   * 三态纪律：
   *   · 宿主没有该服务（旧内核）→ 501 `unsupported`（明说"不支持"，不冒充失败）；
   *   · 同名多入口 / 无 entryId / 只读行 → 409 带 code，界面据此出中文；
   *   · 改完**复读真值**——`setPluginEnabled` 可能被更高优先级的层覆盖（overridden），
   *     响应里的 `enabled` 永远是"实际状态"而不是"请求状态"。
   */
  registerRoute(ctx, "/api/dpharness/toggle", async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" });
      res.end();
      return;
    }
    let input;
    try {
      input = JSON.parse((await readBody(req, 2048)) || "{}");
    } catch (error) {
      sendJson(res, 400, { ok: false, error: String((error && error.message) || error) });
      return;
    }
    const name = typeof (input && input.name) === "string" ? input.name.trim().slice(0, 214) : "";
    const want = input && input.enabled === true;
    if (!name) {
      sendJson(res, 400, { ok: false, error: "missing plugin name", code: "missing-name" });
      return;
    }
    /* 禁自己等于把管理界面一起关掉：明确拒绝（卸载通道也有同样的保护） */
    if (name === PKG_NAME) {
      sendJson(res, 400, { ok: false, error: "refusing to toggle dsh-dpharness itself", code: "self" });
      return;
    }
    const manager = ctx && typeof ctx.get === "function" ? ctx.get("pluginManager") : undefined;
    if (!manager || typeof manager.listPlugins !== "function" || typeof manager.setPluginEnabled !== "function") {
      sendJson(res, 501, { ok: false, error: "toggle is not supported by this host", code: "unsupported" });
      return;
    }
    try {
      const rows = await manager.listPlugins();
      const matches = (Array.isArray(rows) ? rows : []).filter((row) => row && row.moduleName === name);
      if (matches.length === 0) {
        sendJson(res, 404, { ok: false, error: "plugin entry not found", code: "not-found" });
        return;
      }
      if (matches.length > 1) {
        sendJson(res, 409, { ok: false, error: "multiple entries share this name", code: "ambiguous" });
        return;
      }
      const row = matches[0];
      if (typeof row.entryId !== "string" || !row.entryId) {
        sendJson(res, 409, { ok: false, error: "entry cannot be addressed", code: "unaddressable" });
        return;
      }
      if (row.enabled === want) {
        sendJson(res, 200, { ok: true, name, enabled: want, changed: false });
        return;
      }
      await manager.setPluginEnabled(row.entryId, want);
      const after = (await manager.listPlugins()).find((item) => item && item.entryId === row.entryId);
      const actual = after ? after.enabled !== false : null;
      sendJson(res, 200, {
        ok: true,
        name,
        enabled: actual,
        changed: actual === want,
        ...(actual === want ? {} : { overridden: true }),
      });
    } catch (error) {
      const raw = String((error && error.message) || error);
      const code = (error && typeof error.code === "string" && error.code) || (TOGGLE_FAILURE_CODES.includes(raw) ? raw : undefined);
      sendJson(res, 409, { ok: false, error: raw, ...(code ? { code } : {}) });
    }
  });

  /**
   * Post-install evidence for telemetry.
   *
   * The client leaves a pending marker when an install succeeds and asks here
   * the next time the plugin is loaded. Both answers are computed host-side
   * because neither can be self-reported: the client is the same JS before and
   * after a restart, and it cannot see the profile's manifest.
   *
   * Read-only: no writes, no side effects, safe to call on every load.
   */
  registerRoute(ctx, "/api/dpharness/postinstall", (req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET" });
      res.end();
      return;
    }
    const params = readParams(req);
    const pkg = String(params.get("pkg") || "").trim().slice(0, 214);
    const via = String(params.get("via") || "").trim().slice(0, 12);
    const at = Number(params.get("at"));
    // restarted: true only when this process provably started after the install
    // finished. null (not false) when the client sent no usable timestamp.
    const restarted = Number.isFinite(at) && at > 0 ? STARTED_AT > at : null;
    const state = TARGET_RE.test(pkg) ? pkgState(pkg) : { dep: null, bundled: null };
    sendJson(res, 200, {
      ok: true,
      profile: PROFILE,
      startedAt: STARTED_AT,
      restarted,
      pkg,
      via,
      dep: state.dep,
      bundled: state.bundled,
    });
  });

  /**
   * 更新日志（只读）。
   *
   * 三个字段的语义必须分开、**不能互相兜底**：
   *   current  = 本进程加载的插件版本（来自代码常量，唯一可信来源）
   *   latest   = npm 最新版；null = 没查到（≠ 已是最新）
   *   outdated = true / false / null（null = 无从判断，例：离线）
   * 同一条响应里给出 upgrade 命令，并用**本机真实 profile** 拼 —— 用户不用猜 profile 名
   * （桌面版是 desktop 而不是 web，这个坑 2026-09-30 已经踩过一次）。
   *
   * 日志正文来自内置底稿（lib/changelog.js）；仓库发过 Release 之后，
   * releases 会按版本号覆盖/补齐底稿（mergeChangelog 的规则写在那里）。
   */
  registerRoute(ctx, "/api/dpharness/changelog", async (req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET" });
      res.end();
      return;
    }
    const now = Date.now();
    if (changelogCache && now - changelogCache.at < CACHE_TTL_MS) {
      sendJson(res, 200, { ...changelogCache.value, cached: true });
      return;
    }
    // 两个外部查询互不依赖：并发发出去，任一失败都不影响另一个
    const [releases, latest] = await Promise.all([fetchReleases(), fetchNpmVersion(PKG_NAME)]);
    const value = {
      ok: true,
      rev: SHAPE_REV,
      current: VERSION,
      latest,
      outdated: latest ? compareVersions(VERSION, latest) < 0 : null,
      repo: REPO,
      source: releases && releases.length > 0 ? "builtin+github" : "builtin",
      upgrade: `dsh plugin --profile ${PROFILE} add dsh-dpharness@latest`,
      entries: mergeChangelog(CHANGELOG, releases),
      cached: false,
      fetchedAt: now,
    };
    changelogCache = { at: now, value };
    sendJson(res, 200, value);
  });

  /**
   * 插件更新检查（只读）。
   *
   * 两件事一起回答（2026-10-12 的需求「新增检查插件更新入口，更新红点提醒能力」）：
   *   1. 本插件自己有没有新版本（self）；
   *   2. 用户**已安装的 dsh 插件**里，哪些有更新的版本（plugins）。
   *
   * 数据来源与代价必须写清楚：
   *   · 「装了哪些」= profile 的 dependencies，本机磁盘读取，零网络；
   *   · 「最新版」= 逐包问 npmmirror（本机实测 23 个依赖），故并发上限 6、整体缓存 10 分钟；
   *   · 站点 /api/plugins **不提供版本字段**，所以没法拿目录当版本源 —— 只能逐包问 registry。
   * `?refresh=1` 可绕过缓存（「检查更新」按钮），但 30 秒内只放行一次，避免连点把镜像打爆。
   *
   * 三态纪律同 changelog：outdated 为 true / false / null（null = 任一端拿不到，不下结论）。
   */
  registerRoute(ctx, "/api/dpharness/updates", async (req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET" });
      res.end();
      return;
    }
    const now = Date.now();
    const fresh = now - updatesCache.at < UPDATE_TTL_MS;
    const force = readParams(req).get("refresh") === "1";
    if (updatesCache.value && fresh && !(force && now - updatesCache.at >= UPDATE_MIN_FORCE_MS)) {
      sendJson(res, 200, { ...updatesCache.value, cached: true });
      return;
    }
    try {
      const value = await buildUpdates(ctx);
      updatesCache = { at: Date.now(), value };
      sendJson(res, 200, { ...value, cached: false });
    } catch (error) {
      /* 失败必须显式报错，不能悄悄回一份空清单 —— 空清单会被界面读成「全都已是最新」 */
      sendJson(res, 500, { ok: false, error: String((error && error.message) || error) });
    }
  });

  /**
   * 匿名统计开关同步（2026-10-30）。
   *
   * 唯一写入方是 `lib/client.js` 的 `syncTelemetryToHost()`（插件加载时 + 用户切换时各一次）。
   * 为什么需要 host 记一份：安装 / 使用上报由 **host** 发起，而开关存在浏览器
   * localStorage —— 不落盘到 host，用户关掉开关后 host 仍会继续发。
   *
   * 这里只接受本机回环调用（由 client 直接 fetch 相对路径），不做额外鉴权：
   * 能改这个文件的进程本来就能改 `~/.dsh` 下的任何东西，加鉴权不增加任何实际保护。
   */
  registerRoute(ctx, "/api/dpharness/telemetry", async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" });
      res.end();
      return;
    }
    let input;
    try {
      input = JSON.parse((await readBody(req, 1024)) || "{}");
    } catch {
      sendJson(res, 400, { ok: false, error: "bad json" });
      return;
    }
    const on = !!(input && input.on === true);
    try {
      const file = path.join(
        process.env.DSH_HOME || path.join(os.homedir(), ".dsh"),
        "dpharness",
        "telemetry.json",
      );
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ on, at: Date.now() }), "utf8");
      sendJson(res, 200, { ok: true, on });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String((error && error.message) || error) });
    }
  });

  /* ── 打赏（2026-11-27，端内优先 + 跳站兜底）─────────────────────────────
     ⚠️ 资金链路：站点 /api/tip 无 CORS 头，只能由本层转发。
     refPath 由本层强制生成 /articles/<slug>，绝不采信客户端传值 ——
     11-13 实测传 /cli 会被 isValidRefPath() 拒（400 invalid_ref）。 */
  registerRoute(ctx, "/api/dpharness/tip", async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" });
      res.end();
      return;
    }
    let input;
    try {
      input = JSON.parse((await readBody(req, TIP_MAX_BODY_BYTES)) || "{}");
    } catch {
      sendJson(res, 400, { ok: false, error: "请求格式不正确" });
      return;
    }
    const slug = String((input && input.slug) || "");
    if (!ARTICLE_SLUG_RE.test(slug)) {
      sendJson(res, 400, { ok: false, error: "invalid slug" });
      return;
    }
    const amountFen = Number((input && input.amountFen));
    if (!Number.isInteger(amountFen) || amountFen < 100 || amountFen > 20000) {
      sendJson(res, 400, { ok: false, error: "invalid_amount" });
      return;
    }
    const channel = input.channel === "alipay" || input.channel === "wechat" ? input.channel : undefined;
    const closeOutTradeNo =
      typeof input.closeOutTradeNo === "string" && TIP_ORDER_RE.test(input.closeOutTradeNo)
        ? input.closeOutTradeNo
        : undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIP_TIMEOUT_MS);
    try {
      const response = await fetch(TIP_UPSTREAM, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": `dsh-dpharness/${VERSION}`,
        },
        body: JSON.stringify({
          amountFen,
          refPath: `/articles/${slug}`, // 强制生成，不采信客户端
          channel,
          closeOutTradeNo,
        }),
        signal: controller.signal,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        sendJson(res, response.status === 429 ? 429 : 502, {
          ok: false,
          error: data.error || "打赏服务暂时不可用，请稍后再试",
        });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        outTradeNo: data.outTradeNo,
        mode: data.mode,
        payload: data.payload,
        expireAt: data.expireAt,
      });
    } catch (error) {
      const message = error && error.name === "AbortError" ? "打赏请求超时，请稍后再试" : "无法连接 dpharness.com";
      sendJson(res, 502, { ok: false, error: message });
    } finally {
      clearTimeout(timer);
    }
  });

  /** 查单：slug 不参与，仅订单号白名单；绝不缓存（轮询必须拿实时状态）。 */
  registerRoute(ctx, "/api/dpharness/tip/status", async (req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET" });
      res.end();
      return;
    }
    let no = "";
    try {
      no = new URL(req.url, "http://127.0.0.1").searchParams.get("no") || "";
    } catch {
      no = "";
    }
    if (!TIP_ORDER_RE.test(no)) {
      sendJson(res, 400, { ok: false, error: "bad_no" });
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIP_TIMEOUT_MS);
    try {
      const response = await fetch(`${TIP_UPSTREAM}?no=${encodeURIComponent(no)}`, {
        headers: { accept: "application/json", "user-agent": `dsh-dpharness/${VERSION}`, "cache-control": "no-cache" },
        signal: controller.signal,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        sendJson(res, response.status === 404 ? 404 : 502, { ok: false, error: data.error || "查询失败" });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        status: data.status,
        amountFen: data.amountFen,
        paidAt: data.paidAt || null,
      });
    } catch (error) {
      const message = error && error.name === "AbortError" ? "查询超时" : "无法连接 dpharness.com";
      sendJson(res, 502, { ok: false, error: message });
    } finally {
      clearTimeout(timer);
    }
  });

  /** 二维码：站点 /qr?url= 现生成 PNG，二进制透传；不落盘、不打包二维码库。 */
  registerRoute(ctx, "/api/dpharness/tip/qr", async (req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET" });
      res.end();
      return;
    }
    let target = "";
    try {
      target = new URL(req.url, "http://127.0.0.1").searchParams.get("url") || "";
    } catch {
      target = "";
    }
    if (!target || target.length > 600) {
      sendJson(res, 400, { ok: false, error: "invalid url" });
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIP_TIMEOUT_MS);
    try {
      const response = await fetch(`${TIP_QR_UPSTREAM}?url=${encodeURIComponent(target)}`, {
        headers: { accept: "image/png", "user-agent": `dsh-dpharness/${VERSION}` },
        signal: controller.signal,
      });
      if (!response.ok) {
        sendJson(res, 502, { ok: false, error: `qr upstream HTTP ${response.status}` });
        return;
      }
      const buf = Buffer.from(await response.arrayBuffer());
      res.writeHead(200, {
        "content-type": "image/png",
        "cache-control": "public, max-age=86400",
        "content-length": buf.length,
      });
      res.end(buf);
    } catch (error) {
      const message = error && error.name === "AbortError" ? "二维码生成超时" : "无法连接 dpharness.com";
      sendJson(res, 502, { ok: false, error: message });
    } finally {
      clearTimeout(timer);
    }
  });

  registerRoute(ctx, "/api/dpharness/meta", (req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET" });
      res.end();
      return;
    }
    sendJson(res, 200, {
      ok: true,
      name,
      version: VERSION,
      profile: PROFILE,
      source: SITE,
      upstream: UPSTREAM,
      tracker: TRACK,
      startedAt: STARTED_AT,
      bootId: BOOT_ID,
      routes: [
        "/api/dpharness/search",
        "/api/dpharness/best",
        "/api/dpharness/daily-pick",
        "/api/dpharness/plugin-ads",
        "/api/dpharness/sets",
        "/api/dpharness/event",
        "/api/dpharness/subscribe",
        "/api/dpharness/install",
        "/api/dpharness/postinstall",
        "/api/dpharness/toggle",
        "/api/dpharness/changelog",
        "/api/dpharness/updates",
        "/api/dpharness/telemetry",
        "/api/dpharness/articles",
        "/api/dpharness/article",
        "/api/dpharness/tip",
        "/api/dpharness/tip/status",
        "/api/dpharness/tip/qr",
        "/api/dpharness/meta",
        ...(REVIEWS_ENABLED ? ["/api/dpharness/reviews", "/api/dpharness/vote"] : []),
      ],
      events: Array.from(EVENT_ALLOWLIST),
      install: { running: installJob.active, target: installJob.target },
      cache: {
        ttlMs: CACHE_TTL_MS,
        entries: cache.size,
        keys: Array.from(cache.keys()),
      },
    });
  });

  /* 端维度（2026-10-30）：装载后延迟 45s 上报「装了且用过」的清单，24h 幂等。
     放在 apply 的最后一行：前面全是路由注册，任何一个抛错都不该让埋点先跑。 */
  scheduleUseReport();
}
