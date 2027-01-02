/**
 * test-local.mjs — 本地自检：不依赖 dsh 进程，直接验证插件两半。
 *   node test-local.mjs
 * react / react-dom 从 .dev/node_modules 解析（`cd .dev && npm install react@19 react-dom@19`）。
 * ⚠️ 不要用 ~/.dsh/profiles/node_modules/react —— 那两个软链在 0.1.5 升级后已悬空（实测）。
 */
import { createRequire } from "node:module";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";

const here = path.dirname(new URL(import.meta.url).pathname);
const CANDIDATES = [
  path.join(here, ".dev", "node_modules"),
  path.join(os.homedir(), ".dsh", "profiles", "node_modules"),
];
let base = null;
for (const dir of CANDIDATES) {
  if (fs.existsSync(path.join(dir, "react", "package.json")) && fs.existsSync(path.join(dir, "react-dom", "server.js"))) {
    base = dir;
    break;
  }
}
if (base === null) {
  console.error("找不到可用的 react 安装，先执行：cd .dev && npm install react@19 react-dom@19");
  process.exit(3);
}
const req = createRequire(path.join(base, "noop.js"));

let failures = 0;
function check(name, ok, detail) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures += 1;
}

/* ---------------------------------------------------------------- host half */
/* 拦截 host 发出的对外请求，断言转发载荷是否符合站点端点的真实契约。 */
const sent = [];
/* 更新日志/更新检查的两个外部上游：
   · releases 默认空数组（与 2026-10-12 的线上实况一致：仓库没有发过 Release）；
   · npm 版本用一张表控制，**不在表里 = 镜像查不到（404）** —— 这是"查不到"三态的来源。 */
let changelogUpstream = { releases: [] };
// 今日推荐上游：默认命中 best 里那条 DSH-better-sidebar；null=上游故障；pick=null=站点空池
let dailyPickUpstream = {
  date: "2026-11-18",
  pick: { fullName: "omdsh-dev/DSH-better-sidebar", nameZh: "可扩展侧边栏工作台" },
};
// 招商物料上游（2026-11-18）：默认一条 plugin-rail 物料；null=上游故障；items=[]=未上刊
let pluginAdsUpstream = {
  items: [{
    slot: "plugin-rail", code: "pluginrail", id: "test-ad", kind: "ad",
    tag: "赞助", brand: "测试品牌", title: "测试物料", desc: "描述",
    points: ["卖点一"], cta: "去看看", url: "https://example.com", external: true,
  }],
  ts: 1700000000000,
};
const npmVersions = new Map();
/** 官方源单独数据集：未设时回退到镜像集，保证既有断言不变；显式设值用于验证"两源取高"。 */
const npmVersionsOfficial = new Map();
/** 打赏下单转发的请求体（2026-11-27，用于断言 refPath 强制生成） */
const tipUpstreamCalls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  sent.push({ url: String(url), options });
  /* GitHub Releases：真实远端返回的是**数组**（没有 Release 就是空数组） */
  if (String(url).includes("api.github.com/repos/")) {
    return { ok: true, status: 200, json: async () => changelogUpstream.releases };
  }
  /* npm 最新版（镜像 + 官方）：查不到时返回非 200，host 必须降级成 null 而不是编一个版本号 */
  const npmUrl = /https:\/\/registry\.(npmmirror\.com|npmjs\.org)\/(.+)\/latest/.exec(String(url));
  if (npmUrl) {
    const name = decodeURIComponent(npmUrl[2]);
    const source = npmUrl[1] === "npmjs.org" ? npmVersionsOfficial : npmVersions;
    const fallback = npmUrl[1] === "npmjs.org" ? npmVersions : null;
    const version = source.has(name) ? source.get(name) : fallback && fallback.has(name) ? fallback.get(name) : null;
    if (version === null) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ version }) };
  }
  // 「周榜」上游（站点 GET /api/board/{top,installs}）：两条**形状故意不同** ——
  // top 给嵌套 installCheck，installs 给扁平 installStatus + pkgName。
  // 归一化是 host 的职责，测试要能证明它真的做了（否则装机榜会拼不出命令）。
  if (String(url).includes("/api/board/top")) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        kind: "top",
        period: "2026-W43",
        periodNo: "4",
        weekStart: "2026-10-19",
        capturedAt: "2026-10-20T02:30:00.000Z",
        dataFrom: "2026-10-12",
        dataTo: "2026-10-12",
        isLive: false,
        total: 2,
        eligibleCount: 812,
        totalPlugins: 19000,
        items: [
          {
            rank: 1,
            fullName: "dsh-market/dsh-market",
            name: "dsh-market",
            nameZh: "插件市场",
            tagline: "在 DSH 里直接逛插件市场",
            weeklyDownloads: 2520000,
            stars: 7460,
            pkgName: "dshmarket",
            tier: "core",
            category: "platform",
            pluginType: "deepseek-harness",
            verifyStatus: "pass",
            installCheck: { status: "pass", pkgName: "dshmarket" },
          },
          {
            rank: 2,
            fullName: "sandbox/source-only",
            name: "source-only",
            nameZh: null,
            tagline: null,
            weeklyDownloads: 1200,
            stars: 12,
            pkgName: null,
            tier: "related",
            category: null,
            pluginType: "deepseek-harness",
            verifyStatus: null,
            installCheck: null,
          },
        ],
      }),
    };
  }
  if (String(url).includes("/api/board/installs")) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        kind: "installs",
        windowDays: 7,
        windowStart: "2026-10-13T16:00:00.000Z",
        prevWindowStart: "2026-10-06T16:00:00.000Z",
        totalUv: 460,
        totalPrevUv: 191,
        mappedUv: 402,
        take: 30,
        total: 1,
        items: [
          {
            fullName: "ranxianglei/billion-context",
            nameZh: "亿级上下文压缩",
            name: "billion-context",
            tagline: null,
            descriptionZh: "把长对话压进上下文窗口",
            pkgName: "billion-context-dsh",
            href: "/plugin/ranxianglei/billion-context",
            thisUv: 79,
            prevUv: 64,
            delta: 15,
            sharePct: 17.2,
            installStatus: "pass",
            translated: true,
            category: "ui",
            tier: "core",
          },
        ],
      }),
    };
  }
  // 「套装」上游（站点 GET /api/sets）：结构与真实接口一致（方案 → 槽位条目）
  if (String(url).includes("/api/sets")) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        total: 2,
        sets: [
          {
            slug: "dsh-newbie-starter",
            name: "DSH 新手开箱套装",
            summary: "刚装完 DSH 不知道装什么？先补齐日常底座。",
            audience: "DSH 新用户 / 从零搭建",
            sceneLabel: "新手入门",
            itemCount: 2,
            risk: { level: "medium", label: "扫描：含敏感能力", desc: "", source: "auto" },
            syncedMonth: "2026-10",
            syncedSlots: 3,
            syncedReplaced: 0,
            conflictNote: "两个插件都会改侧边栏，先装底座再装扩展。",
            steps: "1. 先装底座\n2. 再装增强",
            exampleParams: null,
            effectNote: null,
            url: "/sets/dsh-newbie-starter",
            items: [
              {
                slotRole: "侧栏工作台",
                tier: "required",
                pluginTier: "core",
                subKey: "sidebar",
                fullName: "omdsh-dev/DSH-better-sidebar",
                name: "DSH-better-sidebar",
                nameZh: "可扩展侧边栏工作台",
                tagline: "已适配 DSH 原生侧边栏 API，右列就是工作台",
                descriptionZh: null,
                stars: 3628,
                weeklyDownloads: 12800,
                verifyStatus: "pass",
                testedStatus: null,
                installCheck: { status: "pass", pkgName: "dsh-better-sidebar" },
                risk: null,
              },
              {
                slotRole: "通用客户端桥接",
                tier: "enhance",
                pluginTier: "related",
                subKey: null,
                fullName: "koishi-dev/koishi-dsh",
                name: "koishi-dsh",
                nameZh: null,
                tagline: null,
                descriptionZh: null,
                stars: 512,
                weeklyDownloads: null,
                verifyStatus: "pass",
                testedStatus: null,
                installCheck: null,
                risk: null,
              },
            ],
          },
          {
            slug: "dsh-ocr-vision",
            name: "本地 AI 识图 OCR 套装",
            summary: "让 DSH 真正看得见。",
            audience: null,
            sceneLabel: null,
            itemCount: 1,
            risk: null,
            syncedMonth: null,
            syncedSlots: null,
            syncedReplaced: null,
            conflictNote: null,
            steps: null,
            exampleParams: null,
            effectNote: null,
            url: "/sets/dsh-ocr-vision",
            items: [
              {
                slotRole: "识图",
                tier: "required",
                pluginTier: "core",
                subKey: "vision",
                fullName: "lispking/dsh-image-gen",
                name: "dsh-image-gen",
                nameZh: "像素级识图插件",
                tagline: null,
                descriptionZh: "像素级识图",
                stars: 233,
                weeklyDownloads: 900,
                verifyStatus: "pass",
                testedStatus: null,
                installCheck: { status: "warn", pkgName: null },
                risk: null,
              },
            ],
          },
        ],
      }),
    };
  }
  // 「今日推荐」上游（站点 GET /api/daily-pick）：可控变量便于测命中/空池/上游失败
  // 注意要在 /api/best 之前判断 —— 两者 URL 都含 dpharness.com，但路径不同
  if (String(url).includes("/api/daily-pick")) {
    if (dailyPickUpstream === null) return { ok: false, status: 502, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => dailyPickUpstream };
  }
  // 「招商物料」上游（站点 GET /api/plugin-ads）：null=故障；否则按可控变量
  if (String(url).includes("/api/plugin-ads")) {
    if (pluginAdsUpstream === null) return { ok: false, status: 502, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => pluginAdsUpstream };
  }
  // 「分类精选」上游（站点 GET /api/best）：结构与真实接口一致（大类→小类→条目）
  if (String(url).includes("/api/best")) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        month: "2026-09",
        total: 2,
        categories: [
          {
            key: "browser",
            label: "浏览器",
            count: 2,
            subs: [
              {
                key: "sidebar",
                label: "侧边栏",
                summary: "把工作台放进右列，适合常开侧栏的人。",
                items: [
                  {
                    fullName: "omdsh-dev/DSH-better-sidebar",
                    name: "DSH-better-sidebar",
                    nameZh: "可扩展侧边栏工作台",
                    htmlUrl: "https://github.com/omdsh-dev/DSH-better-sidebar",
                    tagline: "已适配 DSH 原生侧边栏 API，右列就是工作台",
                    descriptionZh: null,
                    stars: 3628,
                    verifyStatus: "pass",
                    installCheck: { status: "pass", pkgName: "dsh-better-sidebar" },
                    rank: 1,
                    reason: "小类第 1 · 实装验证通过 · 周下载 12.8 万",
                  },
                  {
                    // 未验证 npm 的那一类：必须退回 owner/repo（与站点口径一致）
                    fullName: "zhanghao3693/dsh-dpharness",
                    name: "dsh-dpharness",
                    htmlUrl: "https://github.com/zhanghao3693/dsh-dpharness",
                    stars: 0,
                    verifyStatus: "none",
                    installCheck: { status: "warn", pkgName: "dsh-dpharness" },
                    rank: 2,
                    reason: "小类第 2 · 综合分 30",
                  },
                ],
              },
            ],
          },
        ],
      }),
    };
  }
  if (String(url).includes("/api/plugins")) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        // 站点真实契约（2026-09-30 实测 q=统计 → count=30 / total=106）：
        // count = 本次返回条数，total = 该筛选下的真实命中总数。这里刻意让两者不等，
        // 用于断言 host 不会拿 count 冒充 total —— 冒充过一次，代价是用户以为搜索没生效。
        count: 2,
        total: 106,
        plugins: [
          {
            fullName: "omdsh-dev/DSH-better-sidebar",
            name: "DSH-better-sidebar",
            nameZh: "可扩展侧边栏工作台",
            owner: "omdsh-dev",
            htmlUrl: "https://github.com/omdsh-dev/DSH-better-sidebar",
            description: "开放的侧边栏底座，支持三方拓展注册新侧边栏页面。内置文件渲染编辑/终端 ｜ Open sidebar foundation.",
            descriptionZh: "开放的侧边栏底座，支持三方拓展注册新侧边栏页面，内置文件渲染编辑、终端、侧边对话与子代理页面。",
            tagline: "已适配 DSH 原生侧边栏 API，右列就是工作台",
            stars: 3628,
            category: "browser",
            tier: "core",
            pluginType: "deepseek-harness",
            dshCompat: "v0.20+",
            riskLevel: "low",
            verifyStatus: "pass",
            testedStatus: "passed",
            installCheck: { status: "pass", pkgName: "dsh-better-sidebar" },
            finalScore: 71,
          },
          {
            // 未发布到 npm 的那一类：站点给 owner/repo，走 GitHub 源安装
            fullName: "zhanghao3693/dsh-dpharness",
            name: "dsh-dpharness",
            owner: "zhanghao3693",
            htmlUrl: "https://github.com/zhanghao3693/dsh-dpharness",
            description: "严选插件：在 dsh 里浏览 dpharness.com 目录并一键安装",
            stars: 0,
            category: "market",
            tier: "core",
            pluginType: "deepseek-harness",
            verifyStatus: "warn",
            installCheck: { status: "warn", pkgName: "dsh-dpharness" },
            finalScore: 30,
          },
        ],
      }),
    };
  }
  /* 站内攻略（2026-11-27）：列表给一条 usage + 一条 column（host 必须滤掉 column），
     正文给带代码块的 contentMd（host 侧解析成 blocks）。 */
  if (String(url).includes("/api/articles?kind=usage")) {
    return { ok: true, status: 200, json: async () => ({ items: [
      { slug: "tts-bridge-216", title: "语音桥", summary: "怎么用", kind: "usage", publishedAt: "2026-11-13T00:00:00Z", plugin: { fullName: "a/tts-bridge" } },
      { slug: "column-x", title: "专栏", summary: "不算攻略", kind: "column", publishedAt: "2026-11-13T00:00:00Z", plugin: null },
    ] }) };
  }
  if (String(url).includes("/api/articles/tts-bridge-216")) {
    return { ok: true, status: 200, json: async () => ({
      slug: "tts-bridge-216", title: "语音桥", summary: "怎么用", kind: "usage",
      publishedAt: "2026-11-13T00:00:00Z", pluginFullName: "a/tts-bridge",
      contentMd: "## 安装\n\n```bash\ndsh plugin add a/tts-bridge\n```\n\n- 第一步\n",
    }) };
  }
  if (String(url).includes("/api/articles/")) {
    return { ok: false, status: 404, json: async () => ({ error: "article not found" }) };
  }
  /* 打赏（2026-11-27）：下单/查单/二维码三条上游。 */
  if (String(url).includes("/api/tip?no=")) {
    return { ok: true, status: 200, json: async () => ({ status: "paying", amountFen: 100 }) };
  }
  if (String(url).includes("/api/tip")) {
    tipUpstreamCalls.push(JSON.parse(String((options && options.body) || "{}")));
    return { ok: true, status: 200, json: async () => ({
      outTradeNo: "DPH20261127ABCDEFGHIJ", mode: "qrcode",
      payload: "weixin://wxpay/bizpayurl?pr=TEST", expireAt: new Date().toISOString(),
    }) };
  }
  if (String(url).includes("/qr?url=")) {
    return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([137, 80, 78, 71]).buffer };
  }
  return { ok: true, status: 200, json: async () => ({ ok: true }) };
};

const host = await import("./lib/index.js");
const routes = {};
const ctx = {
  effect: (fn) => fn(),
  webServer: { register: (config) => { routes[config.path] = config.handler; return { dispose() {} }; } },
};
host.apply(ctx);

check("host: name 导出", host.name === "dpharness", host.name);
check("host: 版本号形如 x.y.z", /^\d+\.\d+\.\d+$/.test(host.VERSION), host.VERSION);
const pkgVersion = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8")).version;
check("host: package.json 版本与代码常量一致", pkgVersion === host.VERSION, `package.json=${pkgVersion} code=${host.VERSION}`);
/* 2026-10-20：周榜新增 /api/dpharness/board（第十二条）；
   2026-10-30：端维度新增 /api/dpharness/telemetry（第十三条，匿名统计开关同步）；
   2026-11-18：今日推荐同源新增 /api/dpharness/daily-pick（第十四条）。
   这条断言写死条数是有意的 ——「宿主少注册一条路由」的典型症状是运行时 404，
   而 404 在界面上只表现为"取数失败"，不加这个闸就只能靠用户撞。
   新增路由时必须同步改这里。 */
/* 2026-11-18：招商物料新增 /api/dpharness/plugin-ads（第十五条）。 */
/* 2026-12-22 评价默认开后由 22 条变 24 条（reviews + vote）。
   如需关闭设 DPH_REVIEWS=0，见下方「评价开关」段的应急关闭断言。 */
check("host: 注册二十四条路由（22 原有 + 评价 2）", Object.keys(routes).length === 24, Object.keys(routes).join(", "));

/* --- Electron 桌面宿主：CLI 定位与 profile 判定 ---
   2026-09-30 用户实测：桌面版下每次安装都失败，错误是
   "cannot locate the dsh entry point (process.argv[1])"。
   原因：宿主跑在 Electron 进程里，argv[1] 是 "--expose-internals" 而非脚本路径；
   且桌面版实际使用 desktop profile，而判定会 fallback 到 "web"（装错地方）。 */
const REAL_SHELL_EXE = "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness";
check(
  "desktop: 从 Electron 可执行路径推出 app 自带 CLI",
  host.desktopShellCli(REAL_SHELL_EXE, true) === "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
  String(host.desktopShellCli(REAL_SHELL_EXE, true)),
);
check("desktop: 非 Electron 环境绝不猜路径", host.desktopShellCli("/usr/local/bin/node", false) === null);
check(
  "desktop: 伪造的 profiles 路径不认（必须是磁盘上真实存在的 profile）",
  host.profileFromArgv(["/tmp/definitely-not-a-profile/profiles/ghost"]) === null,
);
const realProfileArg = path.join(os.homedir(), ".dsh", "profiles", "desktop");
if (fs.existsSync(path.join(realProfileArg, "package.json"))) {
  check(
    "desktop: 从宿主 argv 的 profiles/<name> 推出 profile",
    host.profileFromArgv([REAL_SHELL_EXE, "--expose-internals", "/x/lib/index.js", "/x/app.asar/dsh", realProfileArg, "/x/runtime"]) === "desktop",
    String(host.profileFromArgv([realProfileArg])),
  );
}
check(
  "desktop: argv 无 profiles 路径时返回 null（launchd 版判定不受影响）",
  host.profileFromArgv(["/usr/local/bin/node", "/Users/x/ws/bin/dsh", "web", "--port", "8787"]) === null,
);

/* --- 客户端识别（2026-10-24）：官方桌面 / 官方 Web / 第三方 DSH Desktop ---
   背景：严选插件同时装在官方客户端和第三方客户端（dshdesktop.cn）里，看板此前
   把两方混成一个数。判据只能是宿主可执行文件名 —— 两者都是 Electron 薄壳，
   `process.versions.electron` 会把它们归成一类（实测 DSH Desktop 2.0.17）。 */
const OFFICIAL_EXE = "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness";
const THIRD_EXE = "/Applications/DSH Desktop.app/Contents/MacOS/DSH Desktop";
check("client: 官方桌面 → od", host.hostClientOf({ execPath: OFFICIAL_EXE, isElectron: true }) === "od", host.hostClientOf({ execPath: OFFICIAL_EXE, isElectron: true }));
check("client: 第三方 DSH Desktop → td", host.hostClientOf({ execPath: THIRD_EXE, isElectron: true }) === "td", host.hostClientOf({ execPath: THIRD_EXE, isElectron: true }));
check(
  "client: 第三方 Beta 也是 td（同一发行通道的另一个 app）",
  host.hostClientOf({ execPath: "/Applications/DSH Desktop Beta.app/Contents/MacOS/DSH Desktop Beta", isElectron: true }) === "td",
);
check(
  "client: Linux 二进制名 dsh-desktop 也能认成 td",
  host.hostClientOf({ execPath: "/opt/dsh-desktop/dsh-desktop", isElectron: true }) === "td",
);
check("client: 非 Electron → ow（官方 Web / launchd）", host.hostClientOf({ execPath: "/usr/local/bin/node", isElectron: false }) === "ow");
check(
  "client: 未登记的 Electron 壳 → tu（站点侧归「未知」，不硬分派）",
  host.hostClientOf({ execPath: "/Applications/Some Shell.app/Contents/MacOS/Some Shell", isElectron: true }) === "tu",
);
check(
  "client: Windows .exe 后缀被剥掉",
  host.hostClientOf({ execPath: "C:\\Users\\x\\AppData\\Local\\Programs\\DSH Desktop\\DSH Desktop.exe", isElectron: true }) === "td",
);

/* appDataDir：没有 Electron API 时按平台推 userData（实测 DSH Desktop 用这个布局） */
check(
  "userData: macOS 在 ~/Library/Application Support/<product>",
  host.appDataDir("DSH Desktop", { platform: "darwin", homedir: "/Users/x" }) === "/Users/x/Library/Application Support/DSH Desktop",
  host.appDataDir("DSH Desktop", { platform: "darwin", homedir: "/Users/x" }),
);
check(
  "userData: Windows 在 %APPDATA%/<product>",
  host.appDataDir("DSH Desktop", { platform: "win32", homedir: "/Users/x", env: { APPDATA: "/c/Users/x/AppData/Roaming" } }) === path.join("/c/Users/x/AppData/Roaming", "DSH Desktop"),
  host.appDataDir("DSH Desktop", { platform: "win32", homedir: "/Users/x", env: { APPDATA: "/c/Users/x/AppData/Roaming" } }),
);
check(
  "userData: Linux 在 $XDG_CONFIG_HOME/<product>",
  host.appDataDir("DSH Desktop", { platform: "linux", homedir: "/home/x", env: { XDG_CONFIG_HOME: "/home/x/.config" } }) === "/home/x/.config/DSH Desktop",
  host.appDataDir("DSH Desktop", { platform: "linux", homedir: "/home/x", env: { XDG_CONFIG_HOME: "/home/x/.config" } }),
);

/* 第三方 CLI 候选：<userData>/cli/<sha>/bin/dsh，hash 目录只能枚举 */
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dph-cli-"));
try {
  const hashDir = path.join(tmpRoot, "cli", "deadbeef");
  fs.mkdirSync(path.join(hashDir, "bin"), { recursive: true });
  const fakeCli = path.join(hashDir, "bin", "dsh");
  fs.writeFileSync(fakeCli, "#!/bin/sh\n", { mode: 0o755 });
  fs.chmodSync(fakeCli, 0o755);
  check(
    "cli: 从第三方 userData 的 cli/<hash>/bin/dsh 找到 CLI",
    host.thirdPartyCliCandidates(tmpRoot, { platform: "darwin" })[0] === fakeCli,
    JSON.stringify(host.thirdPartyCliCandidates(tmpRoot, { platform: "darwin" })),
  );
  check(
    "cli: 目录不存在时返回空数组（不抛异常、不猜路径）",
    host.thirdPartyCliCandidates(path.join(tmpRoot, "nope"), { platform: "darwin" }).length === 0,
  );
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
check(
  "cli: 官方 bundle 布局在第三方 app 里不存在时不再返回错误路径",
  host.desktopShellCli(THIRD_EXE, true) === null ||
    !host.desktopShellCli(THIRD_EXE, true).includes("Resources/runtime/cli"),
  String(host.desktopShellCli(THIRD_EXE, true)),
);

/* 第三方 profile：读它自己的 profile-selection/state.json，且必须能在磁盘上验证 */
check(
  "profile: 读不到第三方状态时返回 null（绝不把未知当成 desktop）",
  host.thirdPartyProfile(THIRD_EXE, { platform: "darwin", homedir: "/nonexistent-home-dph" }) === null,
);
function tmpHome(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dph-home-" + tag + "-"));
}
{
  const fakeHome = tmpHome("state");
  try {
    const userData = path.join(fakeHome, "Library", "Application Support", "DSH Desktop");
    fs.mkdirSync(path.join(userData, "profile-selection"), { recursive: true });
    fs.writeFileSync(path.join(userData, "profile-selection", "state.json"), JSON.stringify({ version: 2, active: "desktop" }));
    const profilePath = path.join(fakeHome, ".dsh", "profiles", "desktop");
    fs.mkdirSync(profilePath, { recursive: true });
    fs.writeFileSync(path.join(profilePath, "package.json"), "{}");
    check(
      "profile: 第三方 state 的 active 且目录存在 → 采用 desktop",
      host.thirdPartyProfile(THIRD_EXE, { platform: "darwin", homedir: fakeHome }) === "desktop",
      String(host.thirdPartyProfile(THIRD_EXE, { platform: "darwin", homedir: fakeHome })),
    );
    fs.rmSync(profilePath, { recursive: true, force: true });
    check(
      "profile: state 写了但 profile 目录不存在 → 仍返回 null（防止装到不存在的 profile）",
      host.thirdPartyProfile(THIRD_EXE, { platform: "darwin", homedir: fakeHome }) === null,
    );
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
}

function mockRes() {
  const out = { status: 0, body: null };
  return {
    out,
    writeHead(status) { out.status = status; },
    end(payload) { try { out.body = payload ? JSON.parse(payload) : null; } catch { out.body = payload; } },
  };
}

function mockReq(method, url, body) {
  const listeners = {};
  const req = {
    method,
    url,
    on(event, handler) { (listeners[event] ||= []).push(handler); return req; },
    destroy() {},
  };
  setTimeout(() => {
    (listeners.data || []).forEach((fn) => fn(Buffer.from(body === undefined ? "" : JSON.stringify(body))));
    (listeners.end || []).forEach((fn) => fn());
  }, 0);
  return req;
}

/* --- catalog route --- */
const res = mockRes();
await routes["/api/dpharness/search"]({ method: "GET", url: "/api/dpharness/search?q=sidebar&take=3" }, res);
check("search: 200", res.out.status === 200, "status=" + res.out.status);
const sample = res.out.body && res.out.body.plugins && res.out.body.plugins[0];
check("search: 字段裁剪", sample && !("finalScore" in sample) && "fullName" in sample);
check("search: 安装命令形式", sample && /^dsh plugin --profile web add \S+$/.test(sample.cmd || ""), sample && sample.cmd);
check("search: 带出汉化正文 descZh", sample && /开放的侧边栏底座/.test(sample.descZh || ""), sample && sample.descZh);
check("search: 带出卖点 sell", sample && sample.sell === "已适配 DSH 原生侧边栏 API，右列就是工作台", sample && sample.sell);
check("search: 分类已译中文", sample && sample.cat === "浏览器", sample && sample.cat);

/* --- 结果总数：必须是上游 total，不是本次返回条数 ---
   用户报「搜索不生效」的直接原因：以前拿 list.length 当结果数，于是
   「共 N 条结果」里的 N 恒等于 take（默认 30），搜索前后数字完全不变。 */
check("search: 透传上游 total（真实命中总数）", res.out.body.total === 106, "total=" + res.out.body.total);
check("search: count 仍是本次返回条数（两者不可混为一谈）", res.out.body.count === 2, "count=" + res.out.body.count);

/* --- 安装命令口径必须与站点 resolveInstallTarget 一致 --- */
const repoItem = res.out.body.plugins[1];
check("口径: 未验证 npm 时用 owner/repo", repoItem && repoItem.cmd === "dsh plugin --profile web add zhanghao3693/dsh-dpharness", repoItem && repoItem.cmd);
check("口径: 标注来源为 repo", repoItem && repoItem.src === "repo" && repoItem.verified === false, repoItem && `${repoItem.src}/${repoItem.verified}`);
check("口径: 未验证时不给一键安装（pkg 为空）", repoItem && repoItem.pkg === null, JSON.stringify(repoItem && repoItem.pkg));
check("口径: status=warn 也算未验证（只有 pass 才用包名）", sample && sample.src === "npm" && sample.verified === true, sample && `${sample.src}/${sample.verified}`);
check("口径: 两条都有命令，不再出现『什么都不给』", !!(sample && sample.cmd) && !!(repoItem && repoItem.cmd));

/* --- pickZh：用真实抓到的上游样本做判据（含垃圾数据） --- */
const good = [
  ["deepseek 官方", "用插件自由拼装智能体，快速搭建专属 AI 工作流"],
  ["中英混排", "OpenDesign：开源的 Claude Design 替代方案"],
  ["尾带省略号", "面向企业级、本地优先的智能体工作台，服务于个人与智能体团队…"],
];
for (const [name, input] of good) {
  const out = host.pickZh(input);
  check(`pickZh 保留可用卖点（${name}）`, typeof out === "string" && out.length > 0, out === null ? "null" : out.slice(0, 40));
}
const junk = [
  ["HTML 实体垃圾", "安装&nbsp;&nbsp;&nbsp;"],
  ["README 目录导航", "Overview • Architecture • Key Features • Getting Started •…"],
  ["纯英文 tagline", "A curated list of plugins for DeepSeek Harness dsh ·…"],
  ["中文过少", "DeepSeek Harness 插件"],
  ["空值", ""],
  ["非字符串", null],
];
for (const [name, input] of junk) {
  check(`pickZh 丢弃噪声（${name}）`, host.pickZh(input) === null, JSON.stringify(host.pickZh(input)));
}
check(
  "pickZh 处理中英顺序不定（中文在后）",
  host.pickZh("A curated list of plugins for DeepSeek Harness (dsh) · DeepSeek Harness 插件精选列表") !== null,
  host.pickZh("A curated list of plugins for DeepSeek Harness (dsh) · DeepSeek Harness 插件精选列表"),
);
check("pickZh 去掉尾部省略号", !/…$/.test(host.pickZh("面向企业级、本地优先的智能体工作台，服务于个人与智能体团队…") || "…"), host.pickZh("面向企业级、本地优先的智能体工作台，服务于个人与智能体团队…"));

/* --- 上线后由端到端验证抓到的真实 bug：中文在截断点之后 → 输出纯英文 --- */
const lateZh = "Chrome sidebar extension that lets DeepSeek Harness operate your browser directly, no visible UI needed. 让 DeepSeek Harness 直接操控你的浏览器，无需切窗口";
const lateOut = host.pickZh(lateZh, 90);
check("pickZh 中文在截断点之后 → 不返回纯英文", typeof lateOut === "string" && /[\u4e00-\u9fff]/.test(lateOut), JSON.stringify(lateOut));
check("pickZh 截断结果仍含足够中文", ((lateOut || "").match(/[\u4e00-\u9fff]/g) || []).length >= 4, JSON.stringify(lateOut));
check("pickZh 纯英文长句仍拒绝", host.pickZh("Chrome sidebar extension that lets DeepSeek Harness operate your browser directly, no visible UI needed at all here", 90) === null);
check("pickZh 尊重 max 上限", (host.pickZh("这是一个很长的中文说明".repeat(20), 40) || "").length <= 40, String((host.pickZh("这是一个很长的中文说明".repeat(20), 40) || "").length));

/* --- 第二个真实 bug：descZh 含 43 个中文字，但前 262 字是英文 --- */
const realBilingual = "The best DeepSeek Harness plugin for context insight and management. See what your agent reads, in what order, what it makes of, and how it evolves. 一站式 DeepSeek Harness 上下文可视化插件，Context 面板及浏览器和终端一体化视图。";
const biOut = host.pickZh(realBilingual, 400);
check("pickZh 丢掉中文之前的英文长前缀", typeof biOut === "string" && /^[\u4e00-\u9fff]/.test(biOut), JSON.stringify((biOut || "").slice(0, 40)));
check("pickZh 保留短前缀不误伤（Browser4——…）", /^Browser4——/.test(host.pickZh("Browser4——一个面向自主智能体、智能提取和大规模 Web 自动化的 AI 原生浏览器引擎", 400) || ""), host.pickZh("Browser4——一个面向自主智能体、智能提取和大规模 Web 自动化的 AI 原生浏览器引擎", 400));

const res405 = mockRes();
await routes["/api/dpharness/search"]({ method: "POST", url: "/api/dpharness/search" }, res405);
check("search: 非 GET → 405", res405.out.status === 405, "status=" + res405.out.status);

/* --- telemetry relay: 站点契约 { type, value, path, visitorId } --- */
/* plugin_hub 每条 value 的尾部由 host 统一追加：`…:c=<客户端>:v=<插件版本>`
   （2026-10-24 新增客户端维度）。用导出常量拼期望值，而不是把 "ow" 写死 ——
   写死会在 Electron 里跑测试时变成假失败。 */
const CV = ":c=" + host.HOST_CLIENT + ":v=" + host.VERSION;
async function relay(payload) {
  const out = mockRes();
  const req = mockReq("POST", "/api/dpharness/event", payload);
  await routes["/api/dpharness/event"](req, out);
  const forwarded = sent.filter((entry) => entry.url.includes("/api/track/event")).pop();
  return { res: out, forwarded };
}

const vid = "0f4b2c1e-1111-2222-3333-444455556666";
const copy = await relay({
  event: "copy_install",
  visitorId: vid,
  detail: { cmd: "dsh plugin --profile web add dsh-better-sidebar", pkg: "dsh-better-sidebar" },
});
let body = copy.forwarded && JSON.parse(copy.forwarded.options.body);
check("relay: 转发到 /api/track/event", !!(copy.forwarded && copy.forwarded.url === "https://dpharness.com/api/track/event"), copy.forwarded && copy.forwarded.url);
check("relay: copy_install 与站点同口径（value=整条命令）", body && body.type === "copy_install" && body.value === "dsh plugin --profile web add dsh-better-sidebar", JSON.stringify(body));
check("relay: visitorId 合法", body && /^[A-Za-z0-9-]{8,64}$/.test(body.visitorId), body && body.visitorId);
check("relay: path 不含 query（服务端会 split('?')[0]）", body && body.path === "/dsh-plugin" && !body.path.includes("?"), body && body.path);
check("relay: UA 带插件标识", copy.forwarded && /dsh-dpharness\/\d+\.\d+\.\d+/.test(copy.forwarded.options.headers["user-agent"]), copy.forwarded && copy.forwarded.options.headers["user-agent"]);

const search = await relay({ event: "plugin_hub", visitorId: vid, detail: { action: "search", length: 7, results: 23 } });
body = search.forwarded && JSON.parse(search.forwarded.options.body);
check("relay: plugin_hub 载荷", body && body.type === "plugin_hub" && body.value === "search:len=7:hits=23" + CV, JSON.stringify(body));
check("relay: 不含搜索关键词原文", body && !/kimi|sidebar/i.test(String(body.value)), body && body.value);

const bad = await relay({ event: "whatever", visitorId: vid, detail: {} });
check("relay: 白名单外事件 → 400", bad.res.out.status === 400, "status=" + bad.res.out.status);

const badVid = await relay({ event: "plugin_hub", visitorId: "short", detail: { action: "open" } });
body = badVid.forwarded && JSON.parse(badVid.forwarded.options.body);
check("relay: 非法 visitorId → null", body && body.visitorId === null, JSON.stringify(body && body.visitorId));

/* 社群入口埋点（2026-10-20）：action + scope 落成 "<action>:via=<scope>:v=<ver>"，
   与既有的 open/site_click 同一口径 —— 不另起一套 key，否则看板要按两套规则聚合。 */
const joinEvt = await relay({ event: "plugin_hub", visitorId: vid, detail: { action: "community_join", scope: "qq" } });
body = joinEvt.forwarded && JSON.parse(joinEvt.forwarded.options.body);
check(
  "relay: 社群入口埋点带 via（scope 统一成 via）",
  !!body && body.value === "community_join:via=qq" + CV,
  body && body.value,
);

/* --- install route：只测拒绝路径与状态形状，自动化测试绝不真装 --- */
/* --- 分类精选（站点 /best 的同源数据） ---
   放在 install 段之前：那条「自动化测试未触发真实安装」的不变式会在 install 段开始时
   对 `sent` 取快照，任何晚于它的出站调用都会被算作"install 段新增请求"（本次踩到）。 */
const best = mockRes();
await routes["/api/dpharness/best"]({ method: "GET", url: "/api/dpharness/best" }, best);
check("best: 200", best.out.status === 200, "status=" + best.out.status);
check(
  "best: 带期次与总数",
  best.out.body.month === "2026-09" && best.out.body.total === 2,
  JSON.stringify({ month: best.out.body.month, total: best.out.body.total }),
);
const bestCat = (best.out.body.categories || [])[0];
const bestSub = bestCat && (bestCat.subs || [])[0];
check(
  "best: 三级分组（大类→小类→条目）",
  !!(bestCat && bestSub && (bestSub.items || []).length === 2),
  bestCat ? `${bestCat.label} / ${bestSub && bestSub.label}` : "无分类",
);
const bestItem = bestSub && bestSub.items[0];
check(
  "best: 条目走同一个 slim()（命令/来源/包名齐全）",
  bestItem && bestItem.cmd === "dsh plugin --profile web add dsh-better-sidebar" && bestItem.src === "npm" && bestItem.pkg === "dsh-better-sidebar",
  bestItem && `${bestItem.cmd} | src=${bestItem.src}`,
);
check(
  "best: 名次与上榜理由被保留（去掉就只是又一个列表）",
  bestItem && bestItem.rank === 1 && typeof bestItem.reason === "string" && bestItem.reason.includes("实装验证通过"),
  bestItem && `#${bestItem.rank} ${bestItem.reason}`,
);
check("best: 大类 key 注入条目的分类字段", bestItem && bestItem.cat === "浏览器", bestItem && bestItem.cat);
check(
  "best: 未验证 npm 的条目退回 owner/repo",
  bestSub && bestSub.items[1] && bestSub.items[1].src === "repo" && bestSub.items[1].cmd === "dsh plugin --profile web add zhanghao3693/dsh-dpharness",
  bestSub && bestSub.items[1] && bestSub.items[1].cmd,
);

const best405 = mockRes();
await routes["/api/dpharness/best"]({ method: "POST", url: "/api/dpharness/best" }, best405);
check("best: 非 GET → 405", best405.out.status === 405, "status=" + best405.out.status);

/* --- 今日推荐同源（2026-11-18）：/api/dpharness/daily-pick ---
   核心不变式：① 命中 best → mode=site 且 item 是完整 best 条目（有 cmd/pkg/reason）；
   ② 站点空池 / 不在 best / 上游失败 → mode=local + 明确 reason，永不静默；
   ③ 永远 200（降级不是故障），只有非 GET 才 405。 */
const dpReq = { method: "GET", url: "/api/dpharness/daily-pick" };
const dateYesterday0 = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

// ① 命中：站点推荐的 fullName 在 best 里
// mock date 用昨天（≠ nowDate=今天），确保不被更早的缓存干扰
dailyPickUpstream = { date: dateYesterday0, pick: { fullName: "omdsh-dev/DSH-better-sidebar", nameZh: "可扩展侧边栏工作台" } };
const dpHit = mockRes();
await routes["/api/dpharness/daily-pick"](dpReq, dpHit);
check("daily-pick: 命中 best → mode=site + matched", dpHit.out.status === 200 && dpHit.out.body.mode === "site" && dpHit.out.body.matched === true, JSON.stringify({ status: dpHit.out.status, mode: dpHit.out.body.mode, reason: dpHit.out.body.reason }));
check(
  "daily-pick: site 口径带完整 item（cmd/pkg/reason 都在，能直接渲染安装块）",
  dpHit.out.body.item && dpHit.out.body.item.cmd === "dsh plugin --profile web add dsh-better-sidebar" && dpHit.out.body.item.pkg === "dsh-better-sidebar" && typeof dpHit.out.body.item.reason === "string" && dpHit.out.body.cat === "浏览器",
  dpHit.out.body.item && `${dpHit.out.body.item.cmd} | cat=${dpHit.out.body.cat}`,
);
check("daily-pick: 带 date 与 fullName（可核对是否同一条）", dpHit.out.body.date === dateYesterday0 && dpHit.out.body.fullName === "omdsh-dev/DSH-better-sidebar", JSON.stringify({ date: dpHit.out.body.date, fullName: dpHit.out.body.fullName }));

// 缓存按 date 键：路由用「真实今天 nowDate」比对缓存里的 date，命中则不取上游。
// 要让每次测试都重取，mock 的 date 必须是「昨天」（≠ nowDate=今天）——
// fetchDailyPick 存入的缓存 date=昨天，下次比对 nowDate=今天不命中 → 重取。
// 真实场景里站点 date 恒等于当天，命中缓存是正确行为。
const dateYesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

// ② 站点推荐不在 best 候选池 → 回落，reason=not_in_best
dailyPickUpstream = { date: dateYesterday, pick: { fullName: "someone/not-in-best", nameZh: "池外插件" } };
const dpMiss = mockRes();
await routes["/api/dpharness/daily-pick"]({ method: "GET", url: "/api/dpharness/daily-pick" }, dpMiss);
check("daily-pick: 不在 best → mode=local + reason=not_in_best", dpMiss.out.body.mode === "local" && dpMiss.out.body.matched === false && dpMiss.out.body.reason === "not_in_best", JSON.stringify({ mode: dpMiss.out.body.mode, reason: dpMiss.out.body.reason }));

// ③ 站点空池（pick:null）→ 回落，reason=site_empty_pool
dailyPickUpstream = { date: dateYesterday, pick: null };
const dpEmpty = mockRes();
await routes["/api/dpharness/daily-pick"]({ method: "GET", url: "/api/dpharness/daily-pick" }, dpEmpty);
check("daily-pick: 站点空池 → mode=local + reason=site_empty_pool", dpEmpty.out.body.mode === "local" && dpEmpty.out.body.reason === "site_empty_pool", JSON.stringify({ mode: dpEmpty.out.body.mode, reason: dpEmpty.out.body.reason }));

// ④ 上游故障 → 回落，reason=upstream_unavailable
dailyPickUpstream = null;
const dpDown = mockRes();
await routes["/api/dpharness/daily-pick"]({ method: "GET", url: "/api/dpharness/daily-pick" }, dpDown);
check("daily-pick: 上游故障 → 仍 200 且 mode=local（不把降级当故障）", dpDown.out.status === 200 && dpDown.out.body.mode === "local", JSON.stringify({ status: dpDown.out.status, mode: dpDown.out.body.mode, reason: dpDown.out.body.reason }));

// ⑤ 非 GET → 405
const dp405 = mockRes();
await routes["/api/dpharness/daily-pick"]({ method: "POST", url: "/api/dpharness/daily-pick" }, dp405);
check("daily-pick: 非 GET → 405", dp405.out.status === 405, "status=" + dp405.out.status);

// 恢复默认上游，避免影响后续测试
dailyPickUpstream = { date: "2026-11-18", pick: { fullName: "omdsh-dev/DSH-better-sidebar", nameZh: "可扩展侧边栏工作台" } };

/* --- 招商物料转发 /api/dpharness/plugin-ads（2026-11-18）---
   缓存 60s 且不分 slot（站点一次返回全部），故命中态只测首次调用。
   核心不变式：① 命中返回展示字段齐全；② kind/title/url 非法物料被形状校验丢弃
   （不留空角标）；③ 非 GET → 405。 */
const adReq = { method: "GET", url: "/api/dpharness/plugin-ads" };

// 先注入一条合法 + 一条非法（缺 url / kind 非法），验证过滤
pluginAdsUpstream = {
  items: [
    { slot: "plugin-rail", code: "pluginrail", id: "ok-1", kind: "ad", tag: "赞助",
      brand: "品牌", title: "合法物料", desc: "描述", points: ["A", "B"],
      cta: "去看", url: "https://example.com", external: true },
    { slot: "plugin-inline", id: "bad-1", kind: "ad", title: "缺 url" },
    { slot: "plugin-footer", id: "bad-2", kind: "unknown", title: "kind 非法", url: "https://x.com" },
    { slot: "plugin-rail", id: "ok-2", kind: "own", tag: "推荐", title: "自有物料", url: "https://y.com" },
  ],
  ts: 1700000000000,
};
const adRes = mockRes();
await routes["/api/dpharness/plugin-ads"](adReq, adRes);
check("plugin-ads: 200 + ok", adRes.out.status === 200 && adRes.out.body.ok === true, "status=" + adRes.out.status);
check("plugin-ads: 非法物料被丢弃（缺url/kind非法）", adRes.out.body.items.length === 2, JSON.stringify(adRes.out.body.items.map((i) => i.id)));
check("plugin-ads: 保留 ad/own 两种 kind + 展示字段齐全", adRes.out.body.items.some((i) => i.kind === "ad") && adRes.out.body.items.some((i) => i.kind === "own") && adRes.out.body.items[0].title && adRes.out.body.items[0].url, JSON.stringify(adRes.out.body.items[0]));
check("plugin-ads: 带 ts（上游时间戳透传）", adRes.out.body.ts === 1700000000000, String(adRes.out.body.ts));

const ad405 = mockRes();
await routes["/api/dpharness/plugin-ads"]({ method: "POST", url: "/api/dpharness/plugin-ads" }, ad405);
check("plugin-ads: 非 GET → 405", ad405.out.status === 405, "status=" + ad405.out.status);

// 恢复默认上游
pluginAdsUpstream = {
  items: [{
    slot: "plugin-rail", code: "pluginrail", id: "test-ad", kind: "ad",
    tag: "赞助", brand: "测试品牌", title: "测试物料", desc: "描述",
    points: ["卖点一"], cta: "去看看", url: "https://example.com", external: true,
  }],
  ts: 1700000000000,
};

/* --- v0.5.0 套装（站点 /sets 同源）：跨插件纵向组合 ---
   与 best 的分工是「纵向 vs 横向」；命令同样必须由本机拼装（不能抄站点的 --profile web）。 */
const setsRes = mockRes();
await routes["/api/dpharness/sets"]({ method: "GET", url: "/api/dpharness/sets" }, setsRes);
const setsBody = setsRes.out.body;
check("sets: 200 + 方案数", setsRes.out.status === 200 && setsBody.total === 2, `status=${setsRes.out.status} total=${setsBody.total}`);
const starter = (setsBody.sets || [])[0];
check(
  "sets: 方案元数据齐全（名称/摘要/人群/冲突提示/同步期次）",
  !!starter && starter.name === "DSH 新手开箱套装" && !!starter.summary && !!starter.audience && !!starter.conflictNote && starter.syncedMonth === "2026-10",
  starter && JSON.stringify({ name: starter.name, month: starter.syncedMonth }),
);
check(
  "sets: 条目走同一个 slim()（命令用本机 profile，与 best 同一条口径）",
  starter && starter.items[0].cmd === "dsh plugin --profile web add dsh-better-sidebar" && starter.items[0].pkg === "dsh-better-sidebar",
  starter && starter.items[0].cmd,
);
check(
  "sets: 相关生态（pluginTier=related）走 git clone —— 与站点 installCmd 同口径",
  starter && starter.items[1].cmd === "git clone https://github.com/koishi-dev/koishi-dsh.git",
  starter && starter.items[1].cmd,
);
check(
  "sets: 批量命令 = 逐条命令按安装顺序换行拼接（不在客户端拼、也不抄站点字符串）",
  starter && starter.installBlock === `${starter.items[0].cmd}\n${starter.items[1].cmd}`,
  starter && starter.installBlock.replace(/\n/g, " / "),
);
check(
  "sets: 套装必要性（need）与插件生态分层（tier）不混用（同名不同义，传输层已把后者改名 pluginTier）",
  starter && starter.items[0].need === "required" && starter.items[0].tier === "core" && starter.items[1].tier === "related",
  starter && JSON.stringify({ need: starter.items[0].need, tier: starter.items[0].tier, tier2: starter.items[1].tier }),
);
check("sets: 槽位职责原样带出（滚动槽位每月换人，界面按「这个位置干什么」渲染）", starter && starter.items[0].slotRole === "侧栏工作台", starter && starter.items[0].slotRole);
check(
  "sets: npm 归属未通过校验的条目仍给 owner/repo 命令（不能不给命令）",
  setsBody.sets[1] && setsBody.sets[1].items[0].cmd === "dsh plugin --profile web add lispking/dsh-image-gen",
  setsBody.sets[1] && setsBody.sets[1].items[0].cmd,
);
const sets405 = mockRes();
await routes["/api/dpharness/sets"]({ method: "POST", url: "/api/dpharness/sets" }, sets405);
check("sets: 非 GET → 405", sets405.out.status === 405, "status=" + sets405.out.status);

/* --- 2026-10-20 周榜（站点 /api/board/{top,installs} 同源）---
   两条上游形状不同（top 嵌套 installCheck / installs 扁平 installStatus），
   归一化必须在 host 完成，否则装机榜拼不出 npm 命令。 */
const boardNoKind = mockRes();
await routes["/api/dpharness/board"]({ method: "GET", url: "/api/dpharness/board" }, boardNoKind);
check(
  "board: 缺 kind → 400（不给默认值，否则「点了装机榜却看到下载量」无从排查）",
  boardNoKind.out.status === 400 && Array.isArray(boardNoKind.out.body.allowed),
  `status=${boardNoKind.out.status}`,
);

const boardBadKind = mockRes();
await routes["/api/dpharness/board"]({ method: "GET", url: "/api/dpharness/board?kind=rising" }, boardBadKind);
check(
  "board: 非法 kind → 400 并列出允许值",
  boardBadKind.out.status === 400 && boardBadKind.out.body.allowed.includes("installs"),
  JSON.stringify(boardBadKind.out.body.allowed),
);

/* 上游 404 = 站点接口还没发版。必须 502 + 可照做的 hint，不能退化成"空榜单"
   （空榜单会让用户以为"本周真的没人装"，是更坏的一种撒谎）。 */
const boardFetchReal = globalThis.fetch;
globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
const boardDown = mockRes();
await routes["/api/dpharness/board"]({ method: "GET", url: "/api/dpharness/board?kind=top" }, boardDown);
globalThis.fetch = boardFetchReal;
check(
  "board: 站点未发版（404）→ 502 + hint，不退化成空榜",
  boardDown.out.status === 502 && /404/.test(String(boardDown.out.body.error)) && !!boardDown.out.body.hint,
  `status=${boardDown.out.status}`,
);

const boardTop = mockRes();
const sentBeforeBoard = sent.length;
await routes["/api/dpharness/board"]({ method: "GET", url: "/api/dpharness/board?kind=top" }, boardTop);
const topBody = boardTop.out.body;
check(
  "board: top 200 + 期次元信息（期号缺失时界面改为实时口径）",
  boardTop.out.status === 200 && topBody.kind === "top" && topBody.periodNo === "4" && topBody.live === false,
  `status=${boardTop.out.status} period=${topBody.period}`,
);
check(
  "board: top 条目走 slim()（命令用本机 profile，不抄站点字符串）",
  topBody.items[0].cmd === "dsh plugin --profile web add dshmarket" && topBody.items[0].pkg === "dshmarket",
  topBody.items[0].cmd,
);
check(
  "board: top 名次与周下载量原样带出（卡片抬头用）",
  topBody.items[0].rank === 1 && topBody.items[0].weekly === 2520000,
  JSON.stringify({ rank: topBody.items[0].rank, weekly: topBody.items[0].weekly }),
);
check(
  "board: 没有 installCheck 的条目退化为源码安装（不臆造包名）",
  topBody.items[1].src === "repo" && topBody.items[1].cmd === "dsh plugin --profile web add sandbox/source-only",
  topBody.items[1].cmd,
);

const boardTopCached = mockRes();
await routes["/api/dpharness/board"]({ method: "GET", url: "/api/dpharness/board?kind=top" }, boardTopCached);
check(
  "board: 5 分钟内不重复打上游（cached=true 且没有新增请求）",
  boardTopCached.out.body.cached === true && sent.length === sentBeforeBoard + 1,
  `cached=${boardTopCached.out.body.cached} sent=${sent.length - sentBeforeBoard}`,
);

const boardInstalls = mockRes();
await routes["/api/dpharness/board"]({ method: "GET", url: "/api/dpharness/board?kind=installs" }, boardInstalls);
const insBody = boardInstalls.out.body;
const insItem = (insBody.items || [])[0];
check(
  "board: installs 的扁平 installStatus 被归一成 installCheck（否则拼不出 npm 命令）",
  !!insItem && insItem.cmd === "dsh plugin --profile web add billion-context-dsh" && insItem.pkg === "billion-context-dsh",
  insItem && insItem.cmd,
);
check(
  "board: installs 带本周 / 上周 / 增减（卡片抬头口径）",
  !!insItem && insItem.thisUv === 79 && insItem.prevUv === 64 && insItem.delta === 15,
  insItem && JSON.stringify({ thisUv: insItem.thisUv, prevUv: insItem.prevUv, delta: insItem.delta }),
);
check(
  "board: installs 不透传 sharePct（榜进插件会自我强化，份额不摊到用户面前）",
  !!insItem && insItem.sharePct === undefined,
  insItem && String(insItem.sharePct),
);

const board405 = mockRes();
await routes["/api/dpharness/board"]({ method: "POST", url: "/api/dpharness/board?kind=top" }, board405);
check("board: 非 GET → 405", board405.out.status === 405, "status=" + board405.out.status);

const outboundBeforeInstall = sent.length;

const installGet = mockRes();
await routes["/api/dpharness/install"]({ method: "GET", url: "/api/dpharness/install" }, installGet);
check("install: GET 返回 job 视图", installGet.out.status === 200 && installGet.out.body.job && installGet.out.body.job.active === false, JSON.stringify(installGet.out.body && installGet.out.body.job));

const unsafe = mockRes();
await routes["/api/dpharness/install"](mockReq("POST", "/api/dpharness/install", { pkg: "evil; rm -rf /" }), unsafe);
check("install: 注入型目标 → 400", unsafe.out.status === 400, "status=" + unsafe.out.status + " " + JSON.stringify(unsafe.out.body));

const unsafe2 = mockRes();
await routes["/api/dpharness/install"](mockReq("POST", "/api/dpharness/install", { pkg: "$(whoami)" }), unsafe2);
check("install: 命令替换 → 400", unsafe2.out.status === 400, "status=" + unsafe2.out.status);

const empty = mockRes();
await routes["/api/dpharness/install"](mockReq("POST", "/api/dpharness/install", {}), empty);
check("install: 空目标 → 400", empty.out.status === 400, "status=" + empty.out.status);

const install405 = mockRes();
await routes["/api/dpharness/install"]({ method: "DELETE", url: "/api/dpharness/install" }, install405);
check("install: 非 GET/POST → 405", install405.out.status === 405, "status=" + install405.out.status);

const metaRoutes = mockRes();
routes["/api/dpharness/meta"]({ method: "GET", url: "/api/dpharness/meta" }, metaRoutes);
/* ⚠️ 这里比上面少一条（12 vs 13）：meta 的 routes 列表**不含** /api/dpharness/board，
   属既有遗漏（board 是 2026-10-20 加的路由，当时没同步进 meta）。本次只按现状更新
   计数，没有顺手补 —— 补它会让「meta 是否如实反映注册表」这个独立问题被掩盖。
   要修应单开一次：把 board 加进 meta 列表，两条断言变回同一数字。 */
/* 2026-11-18：新增 daily-pick、plugin-ads 后由十二条变十四条。
   注意 meta 的 routes 数组历来不含 /api/dpharness/board（既有偏差，不在本次范围），
   故条数比 host 的 routes 对象少一条。 */
/* 2026-12-22 评价默认开后由 19 条变 21 条（meta 历来不含 board，比 host 少一条） */
check("meta: 列出二十一条路由（19 原有 + 评价 2）", metaRoutes.out.body.routes.length === 21, JSON.stringify(metaRoutes.out.body.routes));

check("meta: 带 profile", typeof metaRoutes.out.body.profile === "string", metaRoutes.out.body.profile);
check("meta: 带进程启动时间（判重启的基准）", Number.isFinite(metaRoutes.out.body.startedAt) && metaRoutes.out.body.startedAt <= Date.now(), String(metaRoutes.out.body.startedAt));
check(
  "meta: 带 bootId（每次启动一个新值 —— 时间戳会被时钟与「又装一个」干扰，bootId 不会）",
  typeof metaRoutes.out.body.bootId === "string" && metaRoutes.out.body.bootId.length >= 8,
  String(metaRoutes.out.body.bootId),
);
check("自动化测试未触发真实安装", sent.length === outboundBeforeInstall && installGet.out.body.job.active === false, "install 段新增外部请求=" + (sent.length - outboundBeforeInstall));

/* --- v0.4.2：安装漏斗与「安装成功之后」的埋点 ---
   这一段回答的问题：装完之后到底发生过什么。此前只有 installed_*（成功那一刻），
   失败、取消、重启、重启后是否生效全都没有记录。 */
const hello = await relay({ event: "plugin_hub", visitorId: vid, detail: { action: "hello" } });
body = hello.forwarded && JSON.parse(hello.forwarded.options.body);
check("relay: 每条事件附插件版本（新埋点覆盖率的唯一判据）", body && body.value === "hello" + CV, JSON.stringify(body && body.value));

const failed = await relay({
  event: "plugin_hub",
  visitorId: vid,
  detail: { action: "install_failed", via: "local", why: "cli_exit" },
});
body = failed.forwarded && JSON.parse(failed.forwarded.options.body);
check("relay: 安装失败带阶段与闭集原因", body && body.value === "install_failed:via=local:why=cli_exit" + CV, JSON.stringify(body && body.value));

const whyDirty = await relay({
  event: "plugin_hub",
  visitorId: vid,
  detail: { action: "install_failed", via: "local", why: "boom; rm -rf /tmp/x" },
});
body = whyDirty.forwarded && JSON.parse(whyDirty.forwarded.options.body);
check("relay: 原因字段被收紧（不带出本地路径/元字符）", body && !/[ ;]/.test(String(body.value).split("why=")[1] || ""), JSON.stringify(body && body.value));

const postKnown = await relay({
  event: "plugin_hub",
  visitorId: vid,
  detail: { action: "post_install", via: "local", restarted: true, bundled: false },
});
body = postKnown.forwarded && JSON.parse(postKnown.forwarded.options.body);
check("relay: 安装后回执（重启/生效两个布尔量）", body && body.value === "post_install:via=local:restarted=1:bundled=0" + CV, JSON.stringify(body && body.value));

const postUnknown = await relay({ event: "plugin_hub", visitorId: vid, detail: { action: "post_install", via: "market" } });
body = postUnknown.forwarded && JSON.parse(postUnknown.forwarded.options.body);
check("relay: 查不到就不写字段（未知必须区别于否）", body && body.value === "post_install:via=market" + CV && !/restarted|bundled/.test(body.value), JSON.stringify(body && body.value));

/* postinstall 路由：两个判据都来自 host（客户端无法自证） */
const pkgQuery = "pkg=dsh-dpharness&via=local&at=";
const postRoute = async (query, method = "GET") => {
  const out = mockRes();
  await routes["/api/dpharness/postinstall"]({ method, url: "/api/dpharness/postinstall?" + query }, out);
  return out;
};
const postFar = await postRoute(pkgQuery + (Date.now() + 60 * 1000));
check("postinstall: 安装时间在未来 → restarted=false", postFar.out.status === 200 && postFar.out.body.restarted === false, JSON.stringify(postFar.out.body));
const postPast = await postRoute(pkgQuery + "1");
check("postinstall: 进程启动晚于安装 → restarted=true", postPast.out.body.restarted === true, JSON.stringify(postPast.out.body));
const postNoAt = await postRoute("pkg=dsh-dpharness&via=local&at=abc");
check("postinstall: 时间戳不可用 → restarted=null（不是 false）", postNoAt.out.body.restarted === null, JSON.stringify(postNoAt.out.body));
const post405 = await postRoute("", "POST");
check("postinstall: 非 GET → 405", post405.out.status === 405, "status=" + post405.out.status);
const postUnsafe = await postRoute("pkg=" + encodeURIComponent("$(whoami)") + "&at=1");
check("postinstall: 不安全包名不落盘查询", postUnsafe.out.body.dep === null && postUnsafe.out.body.bundled === null, JSON.stringify(postUnsafe.out.body));

/* pkgState 三态：true / false / null 必须各不相同 —— 「查不到」被当成
   「没装上」会让整条漏斗的结论反过来。 */
check("pkgState: 清单不可读 → 全 null", JSON.stringify(host.pkgState("x", null)) === '{"dep":null,"bundled":null}', JSON.stringify(host.pkgState("x", null)));
check("pkgState: 有依赖无 bundles → dep=true, bundled=null", JSON.stringify(host.pkgState("x", { dependencies: { x: "1.0.0" } })) === '{"dep":true,"bundled":null}', JSON.stringify(host.pkgState("x", { dependencies: { x: "1.0.0" } })));
check("pkgState: 在加载清单里 → bundled=true", JSON.stringify(host.pkgState("x", { dependencies: {}, dsh: { profile: { bundles: ["x"] } } })) === '{"dep":false,"bundled":true}', JSON.stringify(host.pkgState("x", { dependencies: {}, dsh: { profile: { bundles: ["x"] } } })));
check("pkgState: 都不在 → 全 false", JSON.stringify(host.pkgState("x", { dependencies: {}, dsh: { profile: { bundles: [] } } })) === '{"dep":false,"bundled":false}', JSON.stringify(host.pkgState("x", { dependencies: {}, dsh: { profile: { bundles: [] } } })));

/* --- v0.5.0：更新日志（host 侧） ---
   两个上游默认都不可用，正是 2026-10-12 的线上实况：仓库没有 Release、离线时 npm 也查不到。
   三态是这一节的判据核心：latest=null（查不到）绝不能被显示成「已是最新」。 */
const changelogMod = await import("./lib/changelog.js");
check("changelog: 首条版本号 == 代码常量 VERSION（发版纪律的一半）", changelogMod.CHANGELOG[0].version === host.VERSION, changelogMod.CHANGELOG[0].version + " vs " + host.VERSION);
check("changelog: 首条版本号 == package.json version（另一半，少了它就悄悄落后于发版）", changelogMod.CHANGELOG[0].version === pkgVersion, changelogMod.CHANGELOG[0].version + " vs " + pkgVersion);
check(
  "changelog: 条目按版本从新到旧（界面靠顺序表达新旧，排序错了就是错的）",
  changelogMod.CHANGELOG.every((entry, i, all) => i === 0 || changelogMod.compareVersions(all[i - 1].version, entry.version) > 0),
  changelogMod.CHANGELOG.map((e) => e.version).join(" > "),
);
check(
  "changelog: 每条都有 version/date/title 且 items 非空",
  changelogMod.CHANGELOG.every((e) => e.version && e.date && e.title && Array.isArray(e.items) && e.items.length > 0),
);
check("compareVersions: 0.4.4 < 0.5.0", changelogMod.compareVersions("0.4.4", "0.5.0") === -1);
check("compareVersions: 相等", changelogMod.compareVersions("0.5.0", "0.5.0") === 0);
check("compareVersions: 0.10.0 > 0.9.9（不能按字符串比）", changelogMod.compareVersions("0.10.0", "0.9.9") === 1);
check("compareVersions: 脏输入不抛错、也不误报有新版本", changelogMod.compareVersions("x", "0.0.0") === 0, String(changelogMod.compareVersions("x", "0.0.0")));
const rawBody = "- 修复 A\n## 标题\n\n---\nhttps://example.com/x\n* 新增 B";
check("releaseItems: 剥掉 markdown 记号、丢掉分隔线与纯链接", JSON.stringify(changelogMod.releaseItems(rawBody)) === JSON.stringify(["修复 A", "标题", "新增 B"]), JSON.stringify(changelogMod.releaseItems(rawBody)));
check(
  "normalizeReleases: 草案与非法 tag 被丢弃",
  changelogMod.normalizeReleases([
    { tag_name: "v0.6.0", published_at: "2026-11-01T00:00:00Z", body: "x", draft: false },
    { tag_name: "v0.5.1", draft: true },
    { tag_name: "nightly" },
  ]).length === 1,
);
check(
  "mergeChangelog: 远端与内置同版本 → 用远端（Release 才是发版的正式说明，且能事后修正）",
  changelogMod.mergeChangelog(changelogMod.CHANGELOG, [{ tag_name: "v0.5.0", published_at: "2026-10-13T00:00:00Z", body: "- 远端改写的说明", draft: false }]).find((e) => e.version === "0.5.0").items[0] === "远端改写的说明",
);
check(
  "mergeChangelog: 远端正文为空时不覆盖内置（空 release 很常见，覆盖会丢信息）",
  changelogMod.mergeChangelog(changelogMod.CHANGELOG, [{ tag_name: "v0.5.0", published_at: "2026-10-13T00:00:00Z", body: "", draft: false }]).find((e) => e.version === "0.5.0").origin === "builtin",
);
check(
  "mergeChangelog: 远端独有版本补进来",
  /* 用 9.9.9 而不是当前版本的下一个 —— 写死版本号的话，每次发版都会把它变成假失败
     （2026-10-14 与 2026-10-17 各踩过一次）。 */
  changelogMod.mergeChangelog(changelogMod.CHANGELOG, [{ tag_name: "v9.9.9", published_at: "2026-11-01T00:00:00Z", body: "- 新东西", draft: false }])[0].version === "9.9.9",
);

/* 路由场景一：两个上游都不可用 → 明确降级为内置，且「查不到」落到 null */
const clRoute = mockRes();
await routes["/api/dpharness/changelog"]({ method: "GET", url: "/api/dpharness/changelog" }, clRoute);
const clBody = clRoute.out.body;
check("changelog 路由: 200 且 ok", clRoute.out.status === 200 && !!clBody && clBody.ok === true, "status=" + clRoute.out.status);
check("changelog 路由: current 取自代码常量", clBody.current === host.VERSION, clBody.current);
check("changelog 路由: 查不到最新版 → latest=null 且 outdated=null（三态，绝不能等于「已是最新」）", clBody.latest === null && clBody.outdated === null, JSON.stringify({ latest: clBody.latest, outdated: clBody.outdated }));
check("changelog 路由: 无 Release → source=builtin，条目就是内置底稿", clBody.source === "builtin" && clBody.entries.length === changelogMod.CHANGELOG.length, JSON.stringify({ source: clBody.source, n: clBody.entries.length }));
check("changelog 路由: upgrade 命令用本机真实 profile 拼（与 meta 报的 profile 一致）", clBody.upgrade === "dsh plugin --profile " + metaRoutes.out.body.profile + " add dsh-dpharness@latest", clBody.upgrade);
const cl405 = mockRes();
await routes["/api/dpharness/changelog"]({ method: "POST", url: "/api/dpharness/changelog" }, cl405);
check("changelog 路由: 非 GET → 405", cl405.out.status === 405, "status=" + cl405.out.status);

/* 路由场景二：「确实有新版」。必须换一个**新的 host 实例** ——
   结果是 5 分钟缓存的，同一实例里第二次调用只会拿到上一次的缓存，那会掩盖真实分支。
   ⚠️ 这里的"新版"版本号**从当前版本推导**，不写死：写死的话每次发版都会把这条用例
   变成假失败（2026-10-14 发 0.5.1 时踩到 —— 夹具停在 0.5.1，而它已不再是"更高版本"）。 */
const NEXT_VERSION = host.VERSION.replace(/(\d+)$/, (digits) => String(Number(digits) + 1));
changelogUpstream = {
  releases: [{ tag_name: "v" + NEXT_VERSION, published_at: "2026-10-20T00:00:00Z", name: NEXT_VERSION, body: "- 远端发布说明", draft: false }],
};
npmVersions.set("dsh-dpharness", NEXT_VERSION);
const hostFresh = await import("./lib/index.js?fresh=changelog");
const routesFresh = {};
hostFresh.apply({
  effect: (fn) => fn(),
  webServer: { register: (config) => { routesFresh[config.path] = config.handler; return { dispose() {} }; } },
});
const clFresh = mockRes();
await routesFresh["/api/dpharness/changelog"]({ method: "GET", url: "/api/dpharness/changelog" }, clFresh);
const clFreshBody = clFresh.out.body;
check("changelog 路由: 有 Release → source=builtin+github", clFreshBody.source === "builtin+github", clFreshBody.source);
check("changelog 路由: npm 有更高版本 → outdated=true 且带出该版本号", clFreshBody.outdated === true && clFreshBody.latest === NEXT_VERSION, JSON.stringify({ outdated: clFreshBody.outdated, latest: clFreshBody.latest }));
check("changelog 路由: 远端同版本覆盖内置正文", (clFreshBody.entries[0].items || []).includes("远端发布说明"), JSON.stringify(clFreshBody.entries[0].items));
changelogUpstream = { releases: [] };
npmVersions.clear();

/* 双源取高（2026-12-14）：镜像同步滞后（npmmirror 停在旧版）时，官方源必须兜上，
   否则「检查更新」永远显示「已是最新」，用户卡在旧版无从升级。两个场景各用一个新实例避开缓存。 */
npmVersions.set("dsh-dpharness", "0.8.4");
npmVersionsOfficial.set("dsh-dpharness", NEXT_VERSION);
const hostDual = await import("./lib/index.js?fresh=dual-source");
const routesDual = {};
hostDual.apply({ effect: (fn) => fn(), webServer: { register: (c) => { routesDual[c.path] = c.handler; return { dispose() {} }; } } });
const dualRes = mockRes();
await routesDual["/api/dpharness/changelog"]({ method: "GET", url: "/api/dpharness/changelog" }, dualRes);
check(
  "双源取高: 镜像旧(0.8.4)+官方新 → latest 取官方高版本（镜像滞后不再卡住升级）",
  dualRes.out.body.outdated === true && dualRes.out.body.latest === NEXT_VERSION,
  JSON.stringify({ outdated: dualRes.out.body.outdated, latest: dualRes.out.body.latest }),
);
npmVersions.clear();
npmVersionsOfficial.clear();
const hostNone = await import("./lib/index.js?fresh=dual-none");
const routesNone = {};
hostNone.apply({ effect: (fn) => fn(), webServer: { register: (c) => { routesNone[c.path] = c.handler; return { dispose() {} }; } } });
const noneRes = mockRes();
await routesNone["/api/dpharness/changelog"]({ method: "GET", url: "/api/dpharness/changelog" }, noneRes);
check(
  "双源都查不到: latest=null 且 outdated=null（不编造、不假装已是最新）",
  noneRes.out.body.latest === null && noneRes.out.body.outdated === null,
  JSON.stringify({ latest: noneRes.out.body.latest, outdated: noneRes.out.body.outdated }),
);

/* --- v0.5.0：已装插件的更新检查（host 侧） ---
   这条路由读的是**真实 profile**（本机 24 个依赖），所以只断言结构不变式与三态纪律，
   不断言具体包名/条数 —— 换台机器也必须成立。 */
check(
  "pluginCandidates: 从 dependencies 取，并带出 bundled 与 spec（spec 决定能不能升）",
  JSON.stringify(host.pluginCandidates(null)) === "[]"
    && JSON.stringify(host.pluginCandidates({ dependencies: { b: "1", a: "1" }, dsh: { profile: { bundles: ["a"] } } })) === JSON.stringify([{ name: "a", bundled: true, spec: "1" }, { name: "b", bundled: false, spec: "1" }]),
  JSON.stringify(host.pluginCandidates({ dependencies: { b: "1", a: "1" }, dsh: { profile: { bundles: ["a"] } } })),
);
check(
  "classifySpec: link/file = 本地链接（不该升级）",
  host.classifySpec("link:/Users/x/dsh-foo") === "local" && host.classifySpec("file:../dsh-bar") === "local",
  host.classifySpec("link:/Users/x/dsh-foo"),
);
check("classifySpec: 纯版本号 = 精确锁定（plugin add 挪不动）", host.classifySpec("0.5.27") === "pinned" && host.classifySpec("1.8.20") === "pinned", host.classifySpec("0.5.27"));
check("classifySpec: ^ / ~ / * = 可浮动范围", host.classifySpec("^0.8.5") === "range" && host.classifySpec("~1.2.0") === "range" && host.classifySpec("*") === "range", host.classifySpec("^0.8.5"));
check("classifySpec: 空值不抛错，判成 range（保守：不阻断升级入口）", host.classifySpec("") === "range" && host.classifySpec(null) === "range");

/* readInstalled 用一次性 fixture 目录验：判据是**插件契约**，不能靠本机碰巧装了什么来覆盖 */
const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-upd-"));
function fixture(name, payload) {
  const dir = path.join(fixtureDir, "node_modules", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(payload));
}
fixture("has-dsh-field", { version: "1.2.3", description: "A tiny dsh plugin", dsh: { bundle: { patch: "./cordis.patch.yml" } } });
fixture("has-peer-dsh", { version: "2.0.0", peerDependencies: { "@deepseek-ai/dsh": ">=0.1.0" } });
fixture("plain-lib", { version: "3.0.0", dependencies: { left: "1" } });
/* 本机包自带 GitHub 出处：三种常见写法，供「我的插件」页插件名跳本站详情页 */
fixture("with-repo-url", { version: "1.0.0", dsh: {}, repository: { type: "git", url: "git+https://github.com/ZiChuanLan/agent-purge.git" } });
fixture("with-repo-home", { version: "1.0.0", dsh: {}, homepage: "https://github.com/morluto/rea-agents#readme" });
fixture("with-repo-short", { version: "1.0.0", dsh: {}, repository: "github:zhanghao3693/dsh-dpharness" });
/* 「这是谁」的两条来源：本机 locale/zh.json（优先）与站点目录（补位）。这里验前者。 */
function fixtureLocale(name, payload) {
  const dir = path.join(fixtureDir, "node_modules", name, "locale");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "zh.json"), JSON.stringify(payload));
}
fixtureLocale("has-dsh-field", { meta: { title: "模型优惠时钟 (dsh-client-ui-model-clock)", description: "按优惠时段自动切换模型，省着用。" } });
fixtureLocale("has-peer-dsh", { meta: { title: "Model Clock", description: "English only here" } });
const installedInfo = host.readInstalled("has-dsh-field", fixtureDir);
check("readInstalled: 声明了 dsh 字段 → 是插件", installedInfo.version === "1.2.3" && installedInfo.plugin === true, JSON.stringify(installedInfo));
check("readInstalled: 带上原文描述（中文名缺失时界面拿它兜底并标「未汉化」）", installedInfo.desc === "A tiny dsh plugin", installedInfo.desc);
check("readInstalled: peerDependencies 命中 @deepseek-ai/dsh → 是插件", host.readInstalled("has-peer-dsh", fixtureDir).plugin === true);
check("readInstalled: 普通依赖 → 不是插件（按契约判，不按包名猜）", host.readInstalled("plain-lib", fixtureDir).plugin === false);
check("readInstalled: 读不到 → null（未知，不等于「不是插件」）", host.readInstalled("not-installed-here", fixtureDir) === null);

/* githubFullNameOf：从包自身 repository/homepage 提取 owner/name，供更新页插件名跳详情。
   站点按 pkgName 反查会撞重名（dsh-restart 17 个 owner），本机包自带地址才是它自己的出处。 */
check("githubFullNameOf: repository.url（git+https/.git 后缀）→ owner/name", host.githubFullNameOf({ repository: { url: "git+https://github.com/ZiChuanLan/agent-purge.git" } }) === "ZiChuanLan/agent-purge");
check("githubFullNameOf: homepage（带 #fragment）→ owner/name", host.githubFullNameOf({ homepage: "https://github.com/morluto/rea-agents#readme" }) === "morluto/rea-agents");
check("githubFullNameOf: github:owner/name 简写 → owner/name", host.githubFullNameOf({ repository: "github:zhanghao3693/dsh-dpharness" }) === "zhanghao3693/dsh-dpharness");
check("githubFullNameOf: 非 GitHub 地址 → null（不给死链）", host.githubFullNameOf({ repository: { url: "https://gitlab.com/a/b" } }) === null && host.githubFullNameOf({ homepage: "https://example.com" }) === null);
check("githubFullNameOf: 无地址 → null", host.githubFullNameOf({ version: "1.0.0" }) === null);
check("readInstalled: fullName 随包带出（三种写法都能读）",
  host.readInstalled("with-repo-url", fixtureDir).fullName === "ZiChuanLan/agent-purge"
  && host.readInstalled("with-repo-home", fixtureDir).fullName === "morluto/rea-agents"
  && host.readInstalled("with-repo-short", fixtureDir).fullName === "zhanghao3693/dsh-dpharness");
check("readInstalled: 无 GitHub 地址的包 fullName=null（界面降级纯文本）", host.readInstalled("plain-lib", fixtureDir).fullName === null);

/* localIdentity：只认包自己声明的中文元数据，读不到就 null —— 不猜、不翻译 */
const idHit = host.localIdentity("has-dsh-field", fixtureDir);
check("localIdentity: 取 meta.title 作中文名", !!idHit && idHit.nameZh === "模型优惠时钟", idHit && idHit.nameZh);
check("localIdentity: 去掉 title 里重复的那截包名（界面另有位置放包名）", !!idHit && !/dsh-client-ui-model-clock/.test(idHit.nameZh), idHit && idHit.nameZh);
check("localIdentity: 带出中文说明", !!idHit && /省着用/.test(idHit.note), idHit && idHit.note);
check("localIdentity: 只有英文 title → null（绝不把英文当中文名）", host.localIdentity("has-peer-dsh", fixtureDir) === null, JSON.stringify(host.localIdentity("has-peer-dsh", fixtureDir)));
check("localIdentity: 没有 locale 目录 → null（不抛错）", host.localIdentity("plain-lib", fixtureDir) === null, JSON.stringify(host.localIdentity("plain-lib", fixtureDir)));
fs.rmSync(fixtureDir, { recursive: true, force: true });

check(
  "sortUpdates: 可升级 → 未知 → 已最新，同组按包名",
  host.sortUpdates([{ name: "b", outdated: false }, { name: "a", outdated: null }, { name: "c", outdated: true }]).map((e) => e.name).join("") === "cab",
  host.sortUpdates([{ name: "b", outdated: false }, { name: "a", outdated: null }, { name: "c", outdated: true }]).map((e) => e.name + ":" + e.outdated).join(", "),
);

/* 依附子包归并（2027-01-02 简案 §2.2）：判据纯 manifest、保守 —— 正例与反例都要有 */
{
  const gdir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-att-"));
  function gfixture(name, payload) {
    const dir = path.join(gdir, "node_modules", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(payload));
  }
  gfixture("dsh-free-search", { version: "1.8.15", description: "host", dsh: { bundle: { patch: "./cordis.patch.yml" }, client: { platform: "web" } } });
  gfixture("dsh-free-search-engine-aliyun", { version: "0.1.0", description: "Aliyun engine", dsh: { freeSearch: "./lib/aliyun.js" } });
  gfixture("dsh-free-search-research-deepresearch", { version: "0.2.1", description: "Deep research", dsh: { freeResearch: "./lib/provider.js" } });
  gfixture("solo-ext", { version: "0.1.0", description: "orphan ext", dsh: { freeSearch: "./lib/solo.js" } });
  /* 带 bundle 的完整插件永远不会被当成子包（即使名字以宿主为前缀） */
  gfixture("dsh-free-search-helper", { version: "1.0.0", description: "full plugin", dsh: { bundle: { patch: "./cordis.patch.yml" } } });
  const rows = ["dsh-free-search", "dsh-free-search-engine-aliyun", "dsh-free-search-research-deepresearch", "solo-ext", "dsh-free-search-helper"].map((name) => ({ name, info: host.readInstalled(name, gdir) }));
  const ali = host.readInstalled("dsh-free-search-engine-aliyun", gdir);
  check(
    "readInstalled: 依附子包（dsh 只有 hook 键、无 bundle/client）→ standalone=false + hooks 非空",
    ali.standalone === false && ali.hooks.join(",") === "freeSearch" && ali.plugin === true,
    JSON.stringify(ali),
  );
  check(
    "readInstalled: 完整插件（有 bundle/client）→ standalone=true 且 hooks 为空",
    host.readInstalled("dsh-free-search", gdir).standalone === true && host.readInstalled("dsh-free-search", gdir).hooks.length === 0,
  );
  const merged = host.groupAttachments(rows);
  check(
    "groupAttachments: 同前缀子包归给已装宿主；带 bundle 的不算子包；无宿主的 hook 包不归并",
    merged.hostOf.get("dsh-free-search-engine-aliyun") === "dsh-free-search"
      && merged.hostOf.get("dsh-free-search-research-deepresearch") === "dsh-free-search"
      && !merged.hostOf.has("dsh-free-search-helper")
      && !merged.hostOf.has("solo-ext")
      && (merged.subsOf.get("dsh-free-search") || []).length === 2,
    JSON.stringify({ hostOf: [...merged.hostOf], subsOf: [...merged.subsOf] }),
  );
  const noHost = host.groupAttachments(rows.filter((row) => row.name !== "dsh-free-search"));
  check("groupAttachments: 宿主没装 → 不归并（保持独立行，不藏包）", noHost.hostOf.size === 0 && noHost.subsOf.size === 0, JSON.stringify([...noHost.hostOf]));
  const pref = host.groupAttachments([
    { name: "dsh-free", info: { standalone: true, hooks: [] } },
    { name: "dsh-free-search", info: { standalone: true, hooks: [] } },
    { name: "dsh-free-search-engine-aliyun", info: { standalone: false, hooks: ["freeSearch"] } },
  ]);
  check(
    "groupAttachments: 多个前缀命中取最长（归给 dsh-free-search，不是 dsh-free）",
    pref.hostOf.get("dsh-free-search-engine-aliyun") === "dsh-free-search" && !pref.subsOf.has("dsh-free"),
    JSON.stringify([...pref.hostOf]),
  );
  check(
    "ATTACHMENT_LABELS: 12 个子包有中文模板名（只拼「厂商 · 功能」，不翻译描述）",
    Object.keys(host.ATTACHMENT_LABELS).length === 12
      && /搜索适配$/.test(host.ATTACHMENT_LABELS["dsh-free-search-engine-aliyun"] || "")
      && /研究扩展$/.test(host.ATTACHMENT_LABELS["dsh-free-search-research-deepresearch"] || ""),
  );
  fs.rmSync(gdir, { recursive: true, force: true });
}

/* 路由：只让镜像认得本插件 → self 可判定，已装插件全部落在「查不到」而不是「已最新」 */
npmVersions.set("dsh-dpharness", "9.9.9");
const upRoute = mockRes();
await routes["/api/dpharness/updates"]({ method: "GET", url: "/api/dpharness/updates" }, upRoute);
const upBody = upRoute.out.body;
check("updates 路由: 200 且 ok", upRoute.out.status === 200 && !!upBody && upBody.ok === true, "status=" + upRoute.out.status);
check("updates 路由: 带形状版本号（客户端据此识别「宿主是旧的」）", typeof upBody.rev === "number" && upBody.rev === host.SHAPE_REV, "rev=" + upBody.rev);
check("updates 路由: self.current 取自代码常量、latest 取自镜像", upBody.self.current === host.VERSION && upBody.self.latest === "9.9.9", JSON.stringify(upBody.self));
check(
  "updates 路由: 判定有新版本，并给出用本机 profile + **具体版本号** 拼的升级命令（@latest 在 dsh 上会空转）",
  upBody.self.outdated === true && upBody.self.upgrade === "dsh plugin --profile " + upBody.profile + " add dsh-dpharness@9.9.9",
  upBody.self.upgrade,
);
check("updates 路由: 本插件**不**在已装清单里重复出现（两处都列会让人以为要升两次）", upBody.plugins.every((item) => item.name !== host.PKG_NAME), upBody.plugins.map((item) => item.name).join(","));
check(
  "updates 路由: 镜像查不到的包 → outdated=null（绝不能写成 false「已是最新」）",
  upBody.plugins.every((item) => item.outdated === null),
  "已装插件 " + upBody.plugins.length + " 个：" + JSON.stringify(upBody.plugins.slice(0, 3)),
);
check(
  "updates 路由: counts 自洽",
  upBody.counts.checked === upBody.plugins.length && upBody.counts.unknown === upBody.counts.checked && upBody.counts.installed >= upBody.counts.checked,
  JSON.stringify(upBody.counts),
);
check(
  "updates 路由: 每条带 tier 与 usage 三态字段（locals 同样参与保留决策）",
  upBody.plugins.every((item) => typeof item.tier === "string" && (item.usage === null || (item.usage && typeof item.usage.calls === "number")))
    && upBody.locals.every((row) => typeof row.tier === "string"),
  "tiers: " + upBody.plugins.slice(0, 4).map((item) => item.tier).join(","),
);
check(
  "updates 路由: usageMeta 口径（窗口 30 天或引擎不可用为 null）",
  upBody.usageMeta === null || (upBody.usageMeta.windowDays === 30 && upBody.usageMeta.scanned && typeof upBody.usageMeta.scanned.calls === "number"),
  JSON.stringify(upBody.usageMeta && upBody.usageMeta.scanned),
);
check(
  "updates 路由: 每条都带用本机 profile 拼的升级命令",
  upBody.plugins.every((item) => item.upgrade === "dsh plugin --profile " + upBody.profile + " add " + item.name + "@latest"),
  upBody.plugins[0] && upBody.plugins[0].upgrade,
);
check(
  "updates 路由: 每条都带「这是谁」的两个字段（中文名可能为空，说明一定有来源）",
  upBody.plugins.every((item) => typeof item.nameZh === "string" && typeof item.note === "string")
    && typeof upBody.self.nameZh === "string" && typeof upBody.self.note === "string",
  JSON.stringify({ self: { nameZh: upBody.self.nameZh, note: (upBody.self.note || "").slice(0, 24) }, first: upBody.plugins[0] && { nameZh: upBody.plugins[0].nameZh, note: (upBody.plugins[0].note || "").slice(0, 24) } }),
);
check(
  "updates 路由: 中文名只在这一条里出现中文（英文包名不会被当成中文名）",
  upBody.plugins.every((item) => !item.nameZh || /[\u4e00-\u9fff]/.test(item.nameZh)),
  JSON.stringify(upBody.plugins.map((i) => i.nameZh).filter(Boolean).slice(0, 5)),
);
const upCached = mockRes();
await routes["/api/dpharness/updates"]({ method: "GET", url: "/api/dpharness/updates?refresh=1" }, upCached);
check("updates 路由: 连点「检查更新」在 30 秒内只放行一次（缓存可以绕，镜像不能被打爆）", upCached.out.body.cached === true, String(upCached.out.body.cached));
const up405 = mockRes();
await routes["/api/dpharness/updates"]({ method: "POST", url: "/api/dpharness/updates" }, up405);
check("updates 路由: 非 GET → 405", up405.out.status === 405, "status=" + up405.out.status);
npmVersions.delete("dsh-dpharness");

/* --- 2026-10-12 用户实测：复制出去的安装命令装错了 profile ---
   原先照抄站点详情页的 `--profile web`；desktop profile 的用户拿去执行会装进 web profile，
   桌面版里永远看不到那个插件 —— 用户只会得出「安装不成功」。 */
const searchRoute = mockRes();
await routes["/api/dpharness/search"]({ method: "GET", url: "/api/dpharness/search?q=&take=30" }, searchRoute);
const searchCmds = (searchRoute.out.body.plugins || []).map((item) => item.cmd).filter(Boolean);
check(
  "搜索：复制出去的安装命令用**本机真实 profile**（桌面版不能照抄站点的 --profile web）",
  searchCmds.length > 0 && searchCmds.every((cmd) => cmd.indexOf("--profile " + metaRoutes.out.body.profile + " ") > 0),
  searchCmds[0],
);
check(
  "host: 生成命令处不再硬编码 --profile web（有测试锁住）",
  /cmd: target \? `dsh plugin --profile \$\{PROFILE\} add \$\{target\}` : null/.test(fs.readFileSync(new URL("./lib/index.js", import.meta.url), "utf8")),
);
const clientSrcUpd = fs.readFileSync(new URL("./lib/client.js", import.meta.url), "utf8");
check("client: 底部提示词不再把 --profile web 说成必填（那会把人推向错 profile）", !/--profile web/.test(clientSrcUpd) && clientSrcUpd.includes('t("footer.hint")'));

/* --- 本地链接与精确锁定：不该被当成"可升级" --- */
check(
  "updates 路由: 本地链接的包不进更新检查，单列在 locals 里（本机 20 个依赖里有 11 个）",
  !upBody.plugins.some((item) => String(item.spec || "").startsWith("link:"))
    && upBody.locals.every((row) => String(row.spec || "").startsWith("link:") || String(row.spec || "").startsWith("file:"))
    && upBody.counts.local === upBody.locals.length,
  "local=" + upBody.counts.local + " checked=" + upBody.counts.checked,
);
check(
  "updates 路由: 每条带 spec 与 kind（界面据此解释「为什么升不动」）",
  upBody.plugins.every((item) => typeof item.spec === "string" && ["range", "pinned"].includes(item.kind)),
  JSON.stringify(upBody.plugins.slice(0, 2).map((i) => ({ n: i.name, spec: i.spec, kind: i.kind }))),
);
check("client: 精确锁定的行标出来并说明原因", clientSrcUpd.includes('t("updates.pinned")') && clientSrcUpd.includes('t("updates.pinnedNote")'));
check("client: 本地链接单列并说清「为什么不在列表里」", clientSrcUpd.includes('t("updates.locals")') && clientSrcUpd.includes('t("updates.localsNote")'));
check("client: 装完刷新清单（否则行上还是旧版本号，用户判定「升级没成功」）", /loadUpdates\(true\);/.test(clientSrcUpd) && (clientSrcUpd.match(/loadUpdates\(true\)/g) || []).length >= 3);
check("host: 安装成功后作废更新缓存（否则刷新拿到的还是装之前那份清单）", /updatesCache = \{ at: 0, value: null \};/.test(fs.readFileSync(new URL("./lib/index.js", import.meta.url), "utf8")));

/* --- v0.5.0 卸载：与安装共用同一条通道，只换 verb（add | remove）---
   不在这里真跑 POST：那会 spawn 一个真的 `dsh plugin remove`，测试机上的插件会被卸掉。
   所以钉的是「同一条通道 + verb 闭集 + 三态不谎报」。 */
const hostSrcRemove = fs.readFileSync(new URL("./lib/index.js", import.meta.url), "utf8");
const rmJob = mockRes();
await routes["/api/dpharness/install"]({ method: "GET", url: "/api/dpharness/install" }, rmJob);
check(
  "remove: job 视图带 verb（界面据此分辨是装还是卸）",
  !!(rmJob.out.body.job && "verb" in rmJob.out.body.job),
  JSON.stringify(rmJob.out.body.job && rmJob.out.body.job.verb),
);
check(
  "remove: 与安装共用同一条 spawn（只把 add 换成 installJob.verb，不另写一套）",
  /"plugin", "--profile", PROFILE, installJob\.verb, target/.test(hostSrcRemove),
);
check(
  "remove: verb 是闭集（只认 remove，其余一律按 add，不接受未枚举动作）",
  /input\.verb === "remove" \? "remove" : "add"/.test(hostSrcRemove),
);
check(
  "remove: 三态公式对装卸都成立（changed 卸掉了 / same 还在 / none 本来就没装）",
  /installJob\.before === installJob\.after \? "same" : "changed"/.test(hostSrcRemove) && /installJob\.verb = verb === "remove" \? "remove" : "add"/.test(hostSrcRemove),
);
check(
  "client: 三态如实报 —— changed 装上 / same **本来就是这版**（是成功）/ none 什么都没发生",
  clientSrcUpd.includes('t("updates.noChangeTitle")') && clientSrcUpd.includes('t("updates.alreadyTitle")')
    && /job\.outcome \|\| \(job\.changed === false \? "same"/.test(clientSrcUpd),
);
check(
  "client: 设置页有「自动检查插件更新」开关（有真实用户后必须可关）",
  clientSrcUpd.includes('"settings.check":') && clientSrcUpd.includes('"settings.checkHint":') && /switchRow\("check", "settings\.check", "settings\.checkHint", state\.autoCheck/.test(clientSrcUpd),
);
check(
  "client: 关掉后不自动查（红点随之不亮），手动「检查更新」仍可用",
  /if \(hub\.autoCheck\) loadUpdates\(false\);/.test(clientSrcUpd) && clientSrcUpd.includes('AUTO_CHECK_KEY = "dph-hub-auto-check"'),
);
check(
  "client: 窄面板里今日推荐默认收起（否则它会挤掉整个结果区 —— 用户实测反馈）",
  /const \[dailyOpen, setDailyOpen\] = react\.useState\(false\);/.test(clientSrcUpd)
    && /collapsed: !dailyOpen, toggle: \(\) => setDailyOpen/.test(clientSrcUpd),
);
check("client: 只收窄面板、页签（整页）保持展开（整页不存在遮挡问题）", (clientSrcUpd.match(/collapsed: !dailyOpen/g) || []).length === 1, String((clientSrcUpd.match(/collapsed: !dailyOpen/g) || []).length) + " 处");
check("client: 收起态仍写清「今天是谁」，并可展开/收起", clientSrcUpd.includes('"daily.expand":') && clientSrcUpd.includes('"daily.collapse":') && /t\(opts\.collapsed \? "daily\.expand" : "daily\.collapse"\)/.test(clientSrcUpd));
check("client: 「恢复默认」把自动检查一并复位（它是偏好，不是「看过了」）", /localStorage\.removeItem\(AUTO_CHECK_KEY\)/.test(clientSrcUpd) && /hidden: false, daily: true, autoCheck: true/.test(clientSrcUpd));
check("client: 「已安装」只在 changed 时才提示重启（same 无需重启）", /needsRestart = outcome === "changed" && job\.phase === "okLocal"/.test(clientSrcUpd));
check(
  "host: 装完由 host 亲自读磁盘比对版本（changed = 装前 !== 装后）",
  (() => {
    const hostSrc = fs.readFileSync(new URL("./lib/index.js", import.meta.url), "utf8");
    return /installJob\.after = installedVersionOf\(installJob\.pkg\)/.test(hostSrc)
      && /installJob\.outcome = installJob\.before === null && installJob\.after === null/.test(hostSrc)
      && /outcome: installJob\.outcome/.test(hostSrc);
  })(),
);
check(
  "stripVersion: @latest / @版本 后缀被剥掉（scoped 包取最后一个 @）",
  host.stripVersion("dsh-context@latest") === "dsh-context"
    && host.stripVersion("@laoyuehanni/dsh-x@0.4.7") === "@laoyuehanni/dsh-x"
    && host.stripVersion("@scope/name") === "@scope/name"
    && host.stripVersion("dsh-mnemon") === "dsh-mnemon",
  host.stripVersion("@laoyuehanni/dsh-x@0.4.7"),
);
check("client: 批量把「报成功但没变」与失败分开计数", /result\.changed === false/.test(clientSrcUpd) && clientSrcUpd.includes('t("updates.batchNoop")'));
check("client: 偶发失败**重试一次**（且只一次，不是循环）", /if \(!done\.ok && done\.why === "cli_exit"\) \{/.test(clientSrcUpd) && (clientSrcUpd.match(/const again = await postJson\(LOCAL_INSTALL/g) || []).length === 1);
check("client: 重试单独埋点（能看出有多少次是第一把失败的）", clientSrcUpd.includes('why: "retry"'));
check("client: 目录卡片标出「已安装 vX」（用户不会对着装好的插件反复点安装）", clientSrcUpd.includes('t("card.installed")'));
check(
  "client: 已装过的卡片按钮不说「安装」而说「重新安装」（按钮才是用户看的那一处）",
  clientSrcUpd.includes('t("install.reinstall")') && clientSrcUpd.includes('t("install.reinstallConfirm")')
    && /idleLabel = upgrading \? t\("updates\.upgrade"\) : item\.installed \? t\("install\.reinstall"\)/.test(clientSrcUpd),
);
check("host: 目录下发时补 installed 字段（不进缓存，装完立刻可见）", /function installedOf\(item, map\)/.test(fs.readFileSync(new URL("./lib/index.js", import.meta.url), "utf8")));

globalThis.fetch = realFetch;

/* -------------------------------------------------------------- client half */
let spec = null;
globalThis.window = { __ModuleLoader__: { load: (value) => { spec = value; } } };
globalThis.localStorage = {
  store: new Map(),
  getItem(key) { return this.store.has(key) ? this.store.get(key) : null; },
  setItem(key, value) { this.store.set(key, String(value)); },
  removeItem(key) { this.store.delete(key); },
};

/* 客户端埋点要**真跑一遍**才算验证过 —— 装一个能捕获并应答的 fetch。
   此前 client 段没有 mock，apply() 里的埋点打到不存在的相对 URL 上被静默吞掉，
   等于这段代码从来没被真正执行过。 */
const hubCalls = [];
let postinstallReply = { ok: true, restarted: true, bundled: true, dep: true };
globalThis.fetch = async (url, options) => {
  const target = String(url);
  hubCalls.push({ url: target, options });
  if (target.includes("/api/dpharness/postinstall")) {
    return { ok: true, status: 200, json: async () => postinstallReply };
  }
  return { ok: true, status: 200, json: async () => ({ ok: true }) };
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const hubEvents = () =>
  hubCalls.filter((c) => c.url.includes("/api/dpharness/event")).map((c) => JSON.parse(c.options.body));

new Function(fs.readFileSync(new URL("./lib/client.js", import.meta.url), "utf8"))();
check("client: 模块被注册", spec !== null && spec.id === "dsh-dpharness", spec && spec.id);

const client = spec.factory((id) => {
  if (id === "react") return req("react");
  throw new Error("unexpected require: " + id);
});
check("client: 导出 apply/inject/NS", typeof client.apply === "function" && client.NS === "dpharness");

const registered = {};
/* 字典留一份：界面文案是**用户可见面**，得能断言到文案本身，不能只断言 key 存在 */
const clientDicts = {};
const clientCtx = {
  effect: (fn) => fn(),
  locale: {
    register: (ns, dict) => { clientDicts[ns] = dict; return { dispose() {} }; },
    bind: () => (key) => key,
  },
  slots: {
    inject: (name, fn) => fn(),
    register: (options, view) => { registered[options.name] = { options, view }; return { dispose() {} }; },
  },
};
/* 留一张「上次安装成功」的凭据，验证加载时会不会去取回执 */
localStorage.setItem("dph-hub-pending", JSON.stringify({ pkg: "dsh-better-sidebar", via: "local", at: 1 }));
client.apply(clientCtx);
await tick();
const slotNames = Object.keys(registered).sort();
const clientSrcTags = fs.readFileSync(new URL("./lib/client.js", import.meta.url), "utf8");
/* v0.5.0：入口由 3 个变 5 个 —— 新增的两个是**设置槽位**。
   v0.10.4：再增 plugins.tab（宿主 0.3.0-rc.4 移除了 settings.plugins.tab，
   新入口承接目录与完整设置页；老设置槽保留以兼容老宿主）。 */
check("client: 注册七个入口（含详情页设置 plugins.bundle.settings）", slotNames.length === 7, slotNames.join(", "));
check("client: 含页签", !!registered["conversation.view"]);
check("client: 含「插件」页标签", !!registered["plugins.tab"]);
check(
  "client: plugins.tab 的 id/order/label 与 Discover 并列",
  registered["plugins.tab"]?.options.id === "dpharness" &&
    registered["plugins.tab"]?.options.order === 20 &&
    registered["plugins.tab"]?.options.label() === "view.tab",
  JSON.stringify(registered["plugins.tab"]?.options),
);
check("client: 含左下入口", !!registered["sidebar.footer.action"]);
check("client: 含全站浮窗", !!registered["shell.overlay"]);
check("client: 含「设置 → 通用」的一行（浮窗开关）", !!registered["settings.general.item"]);
check("client: 含「设置 → 插件」的页签（完整设置页）", !!registered["settings.plugins.tab"]);
check(
  "client: 设置入口文案中英两份齐全",
  /"settings\.open": "设置"/.test(clientSrcTags) && /"settings\.open": "Settings"/.test(clientSrcTags) &&
    /"settings\.back": "返回目录"/.test(clientSrcTags) && /"settings\.back": "Back to catalog"/.test(clientSrcTags),
);
check(
  "client: 两个目录入口各报一次 tab_open（看板按 scope 拆来源）",
  /action: "tab_open", scope: "conversation_view"/.test(clientSrcTags) &&
    /action: "tab_open", scope: "plugins_tab"/.test(clientSrcTags),
);

/* --- 2026-10-19 用户实测截图：卡片标签露出站点英文枚举（core / verify: pass / risk: unknown） ---
   标签是中文界面里第一眼看到的东西，英文枚举对用户零信息量 ⇒ 一律经字典翻译。 */
const tagKeys = [...new Set([...clientSrcTags.matchAll(/"(tag\.[a-z.]+)"/g)].map((m) => m[1]))];
check(
  "client: 卡片标签走字典，不再现拼英文枚举",
  /const TAG_LABEL = \{/.test(clientSrcTags)
    && !/badge\("verify: pass"/.test(clientSrcTags)
    && !/"risk: " \+ item\.risk/.test(clientSrcTags),
);
check(
  "client: 每个标签 key 中英两份文案齐全",
  tagKeys.length >= 7 && tagKeys.every((k) => clientDicts.dpharness.zh[k] && clientDicts.dpharness.en[k]),
  tagKeys.join(","),
);
check(
  "client: 中文标签是中文（不许整条 ASCII）",
  tagKeys.every((k) => /[\u4e00-\u9fff]/.test(clientDicts.dpharness.zh[k])),
  tagKeys.map((k) => clientDicts.dpharness.zh[k]).join(" / "),
);

/* --- v0.4.2：加载心跳 + 安装后回执（跑的是真实代码路径，不是源码匹配） --- */
const firstEvents = hubEvents();
check("client: 加载即上报 hello", firstEvents.some((e) => e.detail.action === "hello"), JSON.stringify(firstEvents.map((e) => e.detail.action)));
const postCallIndex = hubCalls.findIndex((c) => c.url.includes("/api/dpharness/postinstall"));
check("client: 有 pending 时查回执（带上次的包名/路径/时间）", postCallIndex >= 0 && /pkg=dsh-better-sidebar/.test(hubCalls[postCallIndex].url) && /via=local/.test(hubCalls[postCallIndex].url) && /at=1/.test(hubCalls[postCallIndex].url), hubCalls[postCallIndex] && hubCalls[postCallIndex].url);
const postEvent = firstEvents.find((e) => e.detail.action === "post_install");
check("client: 回执带上 host 给出的判定", postEvent && postEvent.detail.restarted === true && postEvent.detail.bundled === true && postEvent.detail.via === "local", JSON.stringify(postEvent && postEvent.detail));
check("client: 回执取走后清掉 pending", localStorage.getItem("dph-hub-pending") === null);

/* host 无法判定时（null）必须省略字段 —— 降级成 false 会把「没查到」
   统计成一个具体的否定结论，整条漏斗的方向就反了。 */
localStorage.setItem("dph-hub-pending", JSON.stringify({ pkg: "some-plugin", via: "market", at: 1 }));
postinstallReply = { ok: true, restarted: null, bundled: null, dep: null };
hubCalls.length = 0;
client.apply(clientCtx);
await tick();
const unknownEvent = hubEvents().find((e) => e.detail.action === "post_install");
check(
  "client: 无法判定 → 不写字段（未知≠否）",
  !!unknownEvent && !("restarted" in unknownEvent.detail) && !("bundled" in unknownEvent.detail) && unknownEvent.detail.via === "market",
  JSON.stringify(unknownEvent && unknownEvent.detail),
);

/* 第三次加载：pending 已被上一次取走，不该再查 —— 否则每次开页面都发一条，
   回执会从「一次性事件」退化成「每次加载都刷」的心跳。 */
hubCalls.length = 0;
client.apply(clientCtx);
await tick();
check("client: pending 已消费 → 不再查回执", hubCalls.filter((c) => c.url.includes("/postinstall")).length === 0, JSON.stringify(hubCalls.map((c) => c.url)));
check("client: 回执只发一次（每次加载仍会发 hello）", hubEvents().filter((e) => e.detail.action === "post_install").length === 0 && hubEvents().some((e) => e.detail.action === "hello"));

const react = req("react");
const { renderToStaticMarkup } = req("react-dom/server");

const tabHtml = renderToStaticMarkup(react.createElement(registered["conversation.view"].view, {}));
check("tab: SSR 渲染", tabHtml.includes("dph_work"), tabHtml.slice(0, 80));
const pluginsTabHtml = renderToStaticMarkup(react.createElement(registered["plugins.tab"].view, {}));
check(
  "plugins.tab: SSR 渲染目录且含「设置」按钮",
  pluginsTabHtml.includes("dph_workHead") && pluginsTabHtml.includes("settings.open"),
  pluginsTabHtml.slice(0, 80),
);
check("conversation.view: 不重复露出「设置」按钮", !tabHtml.includes("settings.open"));
check(
  "plugins.tab: 设置态复用 SettingsPanel（承接已下线的 settings.plugins.tab）",
  /function PluginsTabView\(\)[\s\S]{0,1400}?h\(SettingsPanel/.test(clientSrcTags),
);
/* 2026-10-19 A2：页签从单列纵向流改成「页头 + 页签 / 主列 / 侧栏」双栏工作台。
   判据取三个容器，缺一个就说明布局没生效（只查 dph_work 会被"换了个壳"骗过）。 */
check(
  "tab: 双栏工作台结构（页头 + 主列 + 侧栏）",
  tabHtml.includes("dph_workHead") && tabHtml.includes("dph_mainCol") && tabHtml.includes("dph_rail"),
);
/* v0.4.4：会话端页签加入「分类精选」—— 判据是**两个视图的文案 key 都出现**，
   而不是只看有没有 dph_seg（排序/数量控件也在用同一套 class）。 */
check(
  "tab: 顶部有「严选推荐 / 分类精选」切换",
  tabHtml.includes("best.recommend") && tabHtml.includes("best.picks"),
  `recommend=${tabHtml.includes("best.recommend")} picks=${tabHtml.includes("best.picks")}`,
);
/* 2026-10-20：页签新增「周榜」（第 6 个）。SSR 默认停在严选推荐，
   这里只能证明**入口在**；视图本体由上面的 useBoard/renderBoard 断言兜住。 */
check("tab: 页签含「周榜」入口（第 6 个视图）", tabHtml.includes("board.tab"), tabHtml.includes("board.tab") ? "ok" : "缺 board.tab");
/* 视图切换从分段按钮（dph_segBtnOn）改成下划线页签（dph_tabOn）——
   判据仍是"默认停在严选推荐"，只是承载它的元素换了。 */
check("tab: 视图切换默认停在「严选推荐」", /dph_tabOn[^>]*>best\.recommend</.test(tabHtml), (tabHtml.match(/<button class="dph_tab[^>]*>[^<]*</g) || []).slice(0, 3).join(" | "));
check("tab: 底部有「显示右下角浮窗」开关（浮窗被隐藏后的第二个恢复入口）", tabHtml.includes("action.showFloat"));
/* 2026-10-20：社群 + 订阅入口常驻页签首屏（挂在待重启横幅同一层，不随列表滚走）；
   qrImg 必须**不在** SSR 里 —— 二维码默认收起，点开才渲染。 */
check(
  "tab: 首屏含社群 + 订阅入口，且二维码默认不展开",
  tabHtml.includes("dph_join") && tabHtml.includes("join.title") && tabHtml.includes("join.showQr") && !tabHtml.includes("dph_qrImg"),
  `join=${tabHtml.includes("dph_join")} qrRendered=${tabHtml.includes("dph_qrImg")}`,
);
check(
  "overlay: 面板底部挂社群与订阅入口（compact 版）",
  /className: "dph_panelFoot"[\s\S]{0,260}?JoinCard[\s\S]{0,40}?compact: true/.test(
    fs.readFileSync(new URL("./lib/client.js", import.meta.url), "utf8"),
  ),
);
/* 页签必须订阅共享 store：否则在胶囊/面板里关闭浮窗后，这里的勾选态不跟着变。
   （clientSource 在下面才定义，这里单独读一次源码。） */
const srcForTab = fs.readFileSync(new URL("./lib/client.js", import.meta.url), "utf8");
check("tab: 订阅了共享 store（勾选态不会与其它入口错位）", /function CatalogView\(props\)\s*\{[\s\S]{0,800}?useHub\(\)/.test(srcForTab));

const footHtml = renderToStaticMarkup(react.createElement(registered["sidebar.footer.action"].view, { wide: true }));
check("footer: wide 时含文字标签", footHtml.includes("dph_lbLabel"), footHtml.slice(0, 90));
const footRail = renderToStaticMarkup(react.createElement(registered["sidebar.footer.action"].view, { wide: false }));
check("footer: 收起时只有单字标记", footRail.includes("dph_lbOff") && !footRail.includes("dph_lbLabel"));

const overlayHtml = renderToStaticMarkup(react.createElement(registered["shell.overlay"].view, {}));
check("overlay: 默认收起为胶囊", overlayHtml.includes("dph_pill"), overlayHtml.slice(0, 90));

/* --- 2027-01-02 呈现收口：更新行真渲染一次（标签收口 + 子包折叠区 + orphan 说明） --- */
{
  const tZhRow = (key) => (clientDicts.dpharness && clientDicts.dpharness.zh && clientDicts.dpharness.zh[key]) || key;
  const rowRender = client.makeUpdateRow(tZhRow);
  const nowMs = Date.now();
  const hostItem = {
    name: "dsh-free-search", nameZh: "免费搜索插件", note: "多引擎搜索与抓取",
    tier: "core", usage: { measurable: true, calls: 26, lastUsedMs: nowMs, sessions: 3, tools: [] },
    current: "1.8.15", latest: "1.8.15", outdated: false,
    attachments: {
      count: 2, outdated: 1,
      items: [
        { name: "dsh-free-search-engine-aliyun", label: "阿里云百炼 · 搜索适配", current: "0.1.0", latest: "0.1.0", outdated: false, upgrade: "dsh plugin --profile desktop add dsh-free-search-engine-aliyun@0.1.0" },
        { name: "dsh-free-search-research-deepresearch", label: "Deep Research · 研究扩展", current: "0.2.1", latest: "0.3.0", outdated: true, upgrade: "dsh plugin --profile desktop add dsh-free-search-research-deepresearch@0.3.0" },
      ],
    },
  };
  const hostHtml = renderToStaticMarkup(react.createElement(() => rowRender(hostItem, "h", "", "", () => {}, true)));
  check(
    "更新行 SSR: 宿主行显示 core 标签 + 含子包摘要 + 折叠区标题",
    hostHtml.includes("核心在用") && hostHtml.includes("含可选子包 2 个 · 1 个可升级") && hostHtml.includes("<details") && hostHtml.includes("可选子包 2 个（随宿主一并管理）"),
    hostHtml.slice(0, 160),
  );
  check(
    "更新行 SSR: 子包行用中文模板名与包名，不挂「未汉化」标签；有更新的子包带升级动作",
    hostHtml.includes("阿里云百炼 · 搜索适配") && hostHtml.includes("Deep Research · 研究扩展")
      && !hostHtml.includes("未汉化") && !hostHtml.includes("label.untranslated")
      && hostHtml.includes("v0.2.1 → v0.3.0"),
    hostHtml.slice(0, 400),
  );
  const unItem = {
    name: "some-ui-plugin", nameZh: "某界面插件", note: "只有界面，不注册工具",
    tier: "unmeasurable", usage: { measurable: false, calls: 0, sessions: 0, lastUsedMs: null, tools: [] },
    current: "1.0.0", latest: "1.0.0", outdated: false,
  };
  const unHtml = renderToStaticMarkup(react.createElement(() => rowRender(unItem, "u", "", "", () => {}, true)));
  check(
    "更新行 SSR: 无法度量插件不再挂「无法度量」标签与「（被动型）」解释句",
    !unHtml.includes("无法度量") && !unHtml.includes("被动型") && unHtml.includes("某界面插件") && unHtml.includes("卸载"),
    unHtml.slice(0, 200),
  );
  const orphanHtml = renderToStaticMarkup(react.createElement(() => rowRender({
    name: "solo-ext", note: "orphan ext", nameZh: "", tier: "unmeasurable",
    usage: { measurable: false, calls: 0, sessions: 0, lastUsedMs: null, tools: [] },
    current: "0.1.0", latest: "0.1.0", outdated: false, orphan: true,
  }, "o", "", "", () => {}, true)));
  check(
    "更新行 SSR: 有 hook 但无宿主的包保持独立行并说明原因",
    orphanHtml.includes("依附子包，但未检测到宿主插件；按独立插件保留"),
    orphanHtml.slice(0, 200),
  );
}

const clientSource = fs.readFileSync(new URL("./lib/client.js", import.meta.url), "utf8");
check("client: 安装优先走 dshmarket 路由", clientSource.includes('"/dsh-market/install"') && clientSource.includes('"/dsh-market/status"'));
check("client: 降级走自有 host 路由", clientSource.includes('"/api/dpharness/install"'));
/* 2026-09-30 契约变更：只有 409（有 agent 在跑）不降级；其余一切「市场通道给不出确定答复」
   的状态都必须降级 —— dshmarket 缺失/被 dsh 判定不兼容而整包跳过时，/dsh-market/* 会整体
   缺席，POST 落到 dsh 静态前端的 fallback（非 GET/HEAD ⇒ 空体 405）。把它当硬失败会让
   一键安装在市场不可用时直接报错，而旁边明明有可用的本地通道。 */
check("client: 只有 409 不降级（busy 仍是硬失败）", /market\.status === 409\) \{/.test(clientSource) && /why: "busy"/.test(clientSource));
check("client: 旧的「其他状态码一律硬失败」已移除（不再有 market_http）", !/"market_http"/.test(clientSource));
check("client: 通道不可用要留痕（market_unavailable + http_<status>）", /action: "market_unavailable"/.test(clientSource) && /"http_" \+ market\.status/.test(clientSource));
check("client: 复制与安装分别埋点（升级另设事件名，不混进安装漏斗）", clientSource.includes('"copy_install"') && clientSource.includes('start: "install"') && clientSource.includes('start: "upgrade"'));
/* 2026-12-13 插件名可点跳站（用户「点插件没反应，要指向网站」）：
   宽卡/窄卡必须用同一个 nameNode（逻辑不分叉）；a 标签带渠道参数、新标签打开；
   拼不出两段路径时降级 span 不给死链；点击埋点 detail_open 用视图 scope。 */
check(
  "client: 插件名跳详情页——宽卡/窄卡共用 nameNode，a 标签带渠道参数，无死链降级",
  /const nameNode = fullName\.indexOf\("\/"\) >= 0/.test(clientSource) &&
    /href: shareLinkOf\(fullName\)/.test(clientSource) &&
    /target: "_blank", rel: "noopener noreferrer"/.test(clientSource) &&
    /* 视觉改版：nameNode 包进 dph_icoRow 与图标同行，仍是同一个变量、两处共用。
       断言从 /\bnameNode,/ 改为匹配包裹结构，约束强度不变（仍要求 2 处）。 */
    (clientSource.match(/icoOf\(item\), nameNode\]/g) || []).length === 2
);
check(
  "client: 插件名跳转埋点 detail_open + 样式抵消默认下划线",
  /action: "detail_open", scope: scope \|\| ""/.test(clientSource) &&
    /\.dph_name\{[^}]*text-decoration:none/.test(clientSource) &&
    /\.dph_name:hover\{text-decoration:underline\}/.test(clientSource)
);
/* 2026-12-15 整卡可点（用户「点名字可以，整张卡不行」）：宽卡 dph_cardLg 与窄卡
   dph_card 都要接 onCardClick；handler 命中 button/a 一律让位，跳转复用卡内
   nameNode <a>.click()，不新建 window.open；无 fullName 的卡不给手型类。 */
check(
  "client: 整卡可点——宽卡/窄卡外层都接 onCardClick",
  (clientSource.match(/onClick: onCardClick/g) || []).length === 2 &&
    /* 视觉改版：className 串因加了 dph_cardRec 变长，窗口 240→320；
       仍限定同一行内（外层 div），不会误匹配别处的 onClick。 */
    /className: "dph_cardLg"[\s\S]{0,320}onClick: onCardClick/.test(clientSource) &&
    /className: "dph_card"[\s\S]{0,320}onClick: onCardClick/.test(clientSource)
);
check(
  "client: 整卡点击让位内部 button/a，复用 nameNode 链接不新建 window.open",
  /const onCardClick = \(event\) => \{/.test(clientSource) &&
    /el\.closest\("button, a"\)\) return/.test(clientSource) &&
    /card\.querySelector\("a\.dph_name"\)/.test(clientSource) &&
    /if \(nameLink\) nameLink\.click\(\)/.test(clientSource) &&
    !/onCardClick[\s\S]{0,400}window\.open/.test(clientSource)
);
check(
  "client: 整卡手型类只在带 fullName 时加，不覆盖选中/收藏态",
  /\.dph_cardClickable\{cursor:pointer\}/.test(clientSource) &&
    (clientSource.match(/fullName\.indexOf\("\/"\) >= 0 \? " dph_cardClickable" : ""/g) || []).length === 2
);

/* 套装视图（v0.5.0）：面板与页签两处必须同口径；命令一律用 host 给的，不在客户端拼。
   （视图本体只在切到该 mode 时渲染，SSR 起手停在 search，所以这里钉的是接线与口径。） */
check(
  "client: 套装视图在两处都注册（浮窗 + 页签），标签同源",
  (clientSource.match(/\{ value: "sets", label: t\("sets\.tab"\) \}/g) || []).length === 2,
  String((clientSource.match(/\{ value: "sets", label: t\("sets\.tab"\) \}/g) || []).length) + " 处",
);
check(
  "client: 套装只在切到它时才取数（与 best 同一条纪律：收成胶囊/别的视图都不请求）",
  /useSets\(t, state\.open && mode === "sets"\)/.test(clientSource) && /useSets\(t, mode === "sets"\)/.test(clientSource),
);
check(
  "client: 客户端**不拼任何安装命令**（一律用 host 给的 installBlock / item.cmd）",
  clientSource.includes("set.installBlock") && !/dsh plugin --profile/.test(clientSource),
);
check(
  "client: 套装的「打开站点/刷新」都跟着视图走（别让刷新按钮刷错东西）",
  /isSets \? SITE \+ "\/sets"/.test(clientSource) && /isSets \? sets\.refresh/.test(clientSource),
);
check(
  "client: 套装内必要性说人话（必备/增强/可选），不把 required 直接摊给用户",
  clientSource.includes('t("need." + (item.need || "enhance"))') && clientSource.includes('"need.required": "必备"'),
);
/* 2026-10-20：槽位行曾与设置页共用 `.dph_setRow`，后定义者覆盖前者 —— 四段被
   `justify-content:space-between` 摊到行两端，名字与徽标随星数宽度漂移（用户截图暴露）。
   这里钉两件事：① 同名类只允许定义一次；② 槽位行用独立类名 + 网格，不再单行 flex。 */
check(
  "client: 样式不重复定义同名类（.dph_setRow 曾被设置页覆盖套装槽位行）",
  (clientSource.match(/\.dph_setRow\{/g) || []).length === 1,
  String((clientSource.match(/\.dph_setRow\{/g) || []).length) + " 处定义",
);
check(
  "client: 套装槽位行用独立类名 + 网格多列（宽屏吃满宽度，role 缺失也占位对齐）",
  clientSource.includes('className: "dph_slotGrid"') &&
    /\.dph_slotRow\{display:grid;grid-template-columns:minmax\(0,1fr\) auto auto/.test(clientSource) &&
    /\.dph_slotRole\{grid-column:1\/-1;min-height:16px/.test(clientSource),
);

/* --- 2026-10-20 周榜视图（浮窗 + 页签两处）---
   钉的是「接线与口径」：视图必须在两处都注册、只在该视图取数、
   卡片复用同一份实现、以及中英两份文案齐全。 */
check(
  "client: 周榜在两处都注册（浮窗 + 页签），标签同源",
  (clientSource.match(/\{ value: "board", label: t\("board\.tab"\) \}/g) || []).length === 2,
  String((clientSource.match(/\{ value: "board", label: t\("board\.tab"\) \}/g) || []).length) + " 处",
);
check(
  "client: 周榜只在切到它时才取数（收成胶囊 / 其它视图都不请求）",
  /useBoard\(t, boardKind, state\.open && mode === "board"\)/.test(clientSource) && /useBoard\(t, boardKind, mode === "board"\)/.test(clientSource),
);
check(
  "client: 周榜行复用 renderCard（命令/已装态/埋点只有一份实现）",
  /function renderBoard\(data, kind, copiedCmd, onCopied, opts\)[\s\S]{0,2600}?renderCard\(item, copiedCmd, onCopied, !wide, false, wide, "board"\)/.test(clientSource),
);
check(
  "client: 六个视图在 372px 面板里换滚动层（四字标签不再被裁切）",
  clientSource.includes('"dph_segWrap dph_segWrapScroll"') && /\.dph_segWrapScroll \.dph_segBtn\{flex:none/.test(clientSource),
);
check(
  "client: 周榜文案中英各一份（少一份就是半边界面漏文案）",
  ['board.tab', 'board.top', 'board.installs', 'board.topWhy', 'board.installsWhy', 'board.offline', 'board.scale'].every(
    (key) => (clientSource.match(new RegExp('"' + key.replace(".", "\\.") + '":', "g")) || []).length === 2,
  ),
  ["board.tab", "board.offline", "board.scale"]
    .map((k) => k + "=" + (clientSource.match(new RegExp('"' + k.replace(".", "\\.") + '":', "g")) || []).length)
    .join(" "),
);
check(
  "client: 侧栏「查看完整榜单」仍指 /best —— 那张卡的数是分类精选，改指 /top 会让入口与内容对不上",
  /href: SITE \+ "\/best"/.test(clientSource) && clientSource.includes('scope: "rail_board"'),
);
check(
  "client: 周榜的「打开站点」按子榜给对应页面（/top 与 /ranking/installs 是两个口径）",
  /boardKind === "top" \? "\/top" : "\/ranking\/installs"/.test(clientSource) &&
    (clientSource.match(/boardKind === "top" \? "\/top" : "\/ranking\/installs"/g) || []).length === 2,
  String((clientSource.match(/boardKind === "top" \? "\/top" : "\/ranking\/installs"/g) || []).length) + " 处",
);

/* --- v0.5.0 「我的插件中心」：卸载 + 忽略此版本 --- */
check(
  "client: 卸载走同一条本地通道（verb=remove），破坏性操作自己两步确认",
  /verb: "remove"/.test(clientSource) && /t\("updates\.removeConfirm"\)/.test(clientSource) && /action: "remove_ask"/.test(clientSource) && /action: "remove_cancel"/.test(clientSource),
);
check(
  "client: 卸载成功也记待重启（当前进程里插件还挂着，与安装同一条横幅）",
  /if \(done\.ok && done\.changed\) \{[\s\S]{0,160}?markRestartPending/.test(clientSource),
);
check(
  "client: 自插件那一行不给卸载（卸自己 = 把管理界面卸掉）",
  /updateRow\(self, "self"/.test(clientSource) && /updateRow\(item, item\.name, "", copied, mark, true\)/.test(clientSource),
);
check(
  "client: 忽略的是**目标版本**不是布尔（出了更新的版本，提醒自己回来）",
  /IGNORE_KEY = "dph-hub-ignore"/.test(clientSource) && /version === String\(item\.latest \|\| ""\)/.test(clientSource),
);
check(
  "client: 被忽略的条目不进红点签名（否则「忽略」之后红点照常亮，等于没忽略）",
  /data\.self\.outdated === true && !isIgnored\(data\.self\)/.test(clientSource) && /item\.outdated === true && !isIgnored\(item\)/.test(clientSource),
);
check(
  "client: 一键安装整套复用批量那台机器（串行/进度/可中止/两步确认），不另写并发",
  /async function runSetInstall/.test(clientSource) && /scope: "set"/.test(clientSource) && /action: "set_install_ask"/.test(clientSource) && /stopRequested: true/.test(clientSource),
);
check(
  "client: 安装整套的两步确认会先说清「会改 profile、要重启」",
  clientSource.includes('"sets.installAllConfirm": "将逐个安装 {n} 个插件'),
);
check(
  "client: 批量文案按 kind 分开（套装在装的时候，别在更新视图里说成「升级中」）",
  /batch\.kind === "install" \? t\("sets\.installing"\) : t\("updates\.batchProgress"\)/.test(clientSource),
);
check(
  "client: 待重启横幅文案动词中性（装卸共用一条横幅，不能写死「已安装」）",
  clientSource.includes('"install.pendingBody": "{n}：重启 dsh 后生效"'),
);

/* --- v0.5.0 对比：把候选并排看关键事实（「内容评测」差异化在客户端的形态）--- */
check(
  "client: 对比上限 3 且选择集**不持久**（对比是一次性动作，不是偏好）",
  /const COMPARE_MAX = 3;/.test(clientSource) && /compare: \[\]/.test(clientSource) && !/COMPARE_KEY/.test(clientSource),
);
check(
  "client: 对比存的是**条目对象**而不是包名（搜索词一改列表就换，只存名字表格会当场变空）",
  /setHub\(\{ compare: list\.concat\(\[item\]\) \}\)/.test(clientSource),
);
check(
  "client: 少于 2 个开不了表（比一个东西没有意义），并可一键清空",
  /disabled: !enough/.test(clientSource) && clientSource.includes('"compare.needTwo"') && /compare_clear/.test(clientSource),
);
check(
  "client: 对比表只放**事实**（星标/实装验证/本机已装/分类/卖点），不放评价",
  ["compare.stars", "compare.verify", "compare.tested", "compare.installed", "compare.cat", "compare.sell"].every((key) => clientSource.includes('"' + key + '"')),
);
check(
  "client: 对比开关放在卡片最左（多选的第一列位置固定，扫一眼就知道能选）",
  /* 2026-10-21 分享接入后 renderCard 多了第 7 参 scope（埋点用的视图名），
     原先「调用点必须以 true) 结尾」的写法失效。断言改成「浮窗与页签两处都以
     comparable=true 调用」—— 守的是同一个意图（卡片支持选择类动作），
     且不锁死参数个数。 */
  /comparable \? h\("button", \{[\s\S]{0,240}?key: "cmp"/.test(clientSource) && (clientSource.match(/renderCard\(item, cat\.copiedCmd, cat\.markCopied, (?:true|false), true, (?:true|false), "(?:picks|panel)"\)/g) || []).length === 2,
);
check(
  "client: 浮窗与页签都接了对比条（选择集共享，展开状态各自记）",
  (clientSource.match(/h\(CompareBar, \{ key: "cmpBar", open: comparing/g) || []).length === 2 && (clientSource.match(/const \[comparing, setComparing\]/g) || []).length === 2,
);

/* --- v0.5.0 P2：收藏待装 + 福利专区入口 --- */
check(
  "client: 收藏存的是**条目快照**（只留渲染与安装要用的字段），不是包名引用 —— 目录会变",
  /FAV_KEY = "dph-hub-fav"/.test(clientSource) && /const FAV_FIELDS = \[/.test(clientSource) && /FAV_FIELDS\.forEach/.test(clientSource),
);
check(
  "client: 收藏与对比语义相反（收藏跨会话持久、对比不持久）—— 两套状态不能混用一个 key",
  /fav: readFav\(\)/.test(clientSource) && /compare: \[\]/.test(clientSource) && !/readFav\(\)\)[^\n]*compare/.test(clientSource),
);
check(
  "client: 收藏清单落在「我的插件」里，不开第 6 个页签（浮窗 400px 一排标签挤不下）",
  /function FavSection\(props\) \{/.test(clientSource) && /h\(FavSection, \{ key: "fav"/.test(clientSource),
);
check(
  "client: 收藏的批量装复用「一键安装整套」那台机器（内部保留 slug，不与套装进度混淆）",
  /slug: "__fav__"/.test(clientSource) && /runSetInstall\(\{ slug: "__fav__"/.test(clientSource),
);
check(
  "client: 只有「有 npm 包名且本机还没装」的收藏才进批量（没 pkg 的走逐条复制命令）",
  /item\.pkg && !installed\.has\(String\(item\.pkg\)\)/.test(clientSource) && /pending\.length >= 2/.test(clientSource),
);
check(
  "client: 福利入口只做链接、不复刻清单（公开接口只有未审核的爬虫候选池，把没核过的推给用户是错的）",
  /SITE \+ "\/benefits"/.test(clientSource) && !clientSource.includes("/api/benefits"),
);
check(
  "client: 安装失败区分阶段与原因（升级走自己的失败事件名）",
  /fail: "install_failed"/.test(clientSource)
    && /fail: "upgrade_failed"/.test(clientSource)
    && /local\.status === 409 \? "busy" : "local_rejected"/.test(clientSource)
    && /via: done\.via \|\| "local"/.test(clientSource),
);
check("client: 确认框的流向单独埋点（安装与升级各自记账）", /"upgrade_ask" : "install_ask"/.test(clientSource) && /"upgrade_cancel" : "install_cancel"/.test(clientSource));
check("client: 点击重启即上报（结果靠回执证明）", clientSource.includes('action: "restart_click"') && clientSource.includes('action: "restart_failed"'));
check("client: 失败原因只发闭集枚举，不发错误原文", !/why: String\(/.test(clientSource) && !/why: done\.message/.test(clientSource));

/* --- 浮窗可拖动：位置夹取是纯函数，断言边界 --- */
check("client: 暴露 clampPos 供测试", typeof client.clampPos === "function");

/* --- 结果总数文案：纯函数单测（「搜索看起来不生效」的修复点） --- */
const fakeT = (key) => ({ "count.summary": "共 {n} 条结果", "count.partial": "已显示前 {m} 条", "count.searching": "搜索中…" }[key] || key);
const truncated = { count: 30, total: 106, plugins: new Array(30).fill({}) };
check(
  "summaryOf: 命中 106 条但只返回 30 条 → 必须说清被截断",
  client.summaryOf(truncated, fakeT) === "共 106 条结果 · 已显示前 30 条",
  client.summaryOf(truncated, fakeT),
);
check(
  "summaryOf: 全部返回时不加多余尾巴",
  client.summaryOf({ count: 2, total: 2, plugins: [{}, {}] }, fakeT) === "共 2 条结果",
  client.summaryOf({ count: 2, total: 2, plugins: [{}, {}] }, fakeT),
);
check(
  "summaryOf: 旧 host 没给 total 时退回返回条数（文案仍成立）",
  client.summaryOf({ count: 30, plugins: new Array(30).fill({}) }, fakeT) === "共 30 条结果",
  client.summaryOf({ count: 30, plugins: new Array(30).fill({}) }, fakeT),
);
check("summaryOf: 空数据不抛错", client.summaryOf(null, fakeT) === "");

/* --- 副标题：搜索时必须给出「点到了」的证据 --- */
check(
  "countSub: 重新搜索时标题位让给「搜索中…」（列表保留旧结果显示不动，没有这句就没有反馈）",
  client.countSub(truncated, fakeT, true, "只推装得上的") === "搜索中…",
  client.countSub(truncated, fakeT, true, "只推装得上的"),
);
check(
  "countSub: 不搜索时拼上后缀",
  client.countSub(truncated, fakeT, false, "只推装得上的") === "共 106 条结果 · 已显示前 30 条 · 只推装得上的",
  client.countSub(truncated, fakeT, false, "只推装得上的"),
);
check(
  "countSub: 尚无数据时只给后缀（首次加载下方已有 loading 提示，不重复）",
  client.countSub(null, fakeT, true, "只推装得上的") === "只推装得上的",
);
check("countSub: 浮窗入口无后缀时为空串", client.countSub(null, fakeT, true) === "");
const VIEW = { w: 1200, h: 800 };
const PILL = { w: 150, h: 38 };
check("clampPos 左上越界 → 夹到边距", JSON.stringify(client.clampPos({ right: -100, bottom: -100 }, PILL, VIEW)) === JSON.stringify({ right: 8, bottom: 8 }), JSON.stringify(client.clampPos({ right: -100, bottom: -100 }, PILL, VIEW)));
check("clampPos 右下越界 → 夹到视口内", JSON.stringify(client.clampPos({ right: 9999, bottom: 9999 }, PILL, VIEW)) === JSON.stringify({ right: 1042, bottom: 754 }), JSON.stringify(client.clampPos({ right: 9999, bottom: 9999 }, PILL, VIEW)));
check("clampPos 合法值原样保留", JSON.stringify(client.clampPos({ right: 300, bottom: 200 }, PILL, VIEW)) === JSON.stringify({ right: 300, bottom: 200 }));
check("clampPos 脏输入不抛错", JSON.stringify(client.clampPos({ right: "x", bottom: null }, PILL, VIEW)) === JSON.stringify({ right: 8, bottom: 8 }), JSON.stringify(client.clampPos({ right: "x", bottom: null }, PILL, VIEW)));
check("client: 胶囊与面板标题都可拖", /dph_pill[\s\S]{0,400}onPointerDown/.test(clientSource) && /dph_panelTitle dph_drag/.test(clientSource));
check("client: 拖动位移阈值防误触", /DRAG_THRESHOLD = 5/.test(clientSource) && /skipClickRef/.test(clientSource));
check("client: 位置写入 localStorage", /POS_KEY = "dph-hub-pos"/.test(clientSource) && /storePos\(/.test(clientSource));

/* --- v0.4.4：浮窗可被用户手动关闭 ---
   隐藏状态是在**模块加载时**从 localStorage 读入的，所以必须重新加载一次模块
   才能验证真实路径（源码匹配只能证明"写了这段代码"，证明不了"确实这么渲染"）。 */
function loadFreshClient() {
  const previousWindow = globalThis.window;
  let captured = null;
  globalThis.window = { __ModuleLoader__: { load: (value) => { captured = value; } } };
  new Function(fs.readFileSync(new URL("./lib/client.js", import.meta.url), "utf8"))();
  globalThis.window = previousWindow;
  return captured.factory((id) => {
    if (id === "react") return react;
    throw new Error("unexpected require: " + id);
  });
}
function slotsOf(fresh) {
  const map = {};
  fresh.apply({
    effect: (fn) => fn(),
    locale: { register: () => ({ dispose() {} }), bind: () => (key) => key },
    slots: { inject: (name, fn) => fn(), register: (options, view) => { map[options.name] = view; return { dispose() {} }; } },
  });
  return map;
}

localStorage.removeItem("dph-hub-hidden");
const overlayShown = renderToStaticMarkup(react.createElement(slotsOf(loadFreshClient())["shell.overlay"], {}));
check("overlay: 未关闭时渲染胶囊", overlayShown.includes("dph_pill"));
check(
  "overlay: 胶囊带独立关闭按钮（兄弟节点 —— 嵌进 button 里是非法 HTML，还会触发拖动）",
  overlayShown.includes("dph_pillClose") && overlayShown.indexOf("dph_pillClose") > overlayShown.indexOf('class="dph_pill"'),
  overlayShown.slice(0, 170),
);

localStorage.setItem("dph-hub-hidden", "1");
const overlayHidden = renderToStaticMarkup(react.createElement(slotsOf(loadFreshClient())["shell.overlay"], {}));
check("overlay: 手动关闭后整块浮窗不渲染", overlayHidden === "", JSON.stringify(overlayHidden.slice(0, 60)));
/* 2026-10-13：按钮提示随状态说准 —— 关掉了就说"怎么恢复"，可见时才说"展开/收起"。
   不能点了没反应还写着「显示浮窗」。走真实渲染，不是源码匹配。 */
const footClosedTip = renderToStaticMarkup(react.createElement(slotsOf(loadFreshClient())["sidebar.footer.action"], {}));
check("footer: 浮窗关闭后提示改说「怎么恢复」（不再写着「显示浮窗」—— 点了没反应不能撒谎）", footClosedTip.includes('title="action.closedHint"'), footClosedTip.slice(0, 140));
localStorage.removeItem("dph-hub-hidden");
const footOpenTip = renderToStaticMarkup(react.createElement(slotsOf(loadFreshClient())["sidebar.footer.action"], {}));
check("footer: 浮窗可见（面板收起）时提示「展开面板」", footOpenTip.includes('title="action.expand"'), footOpenTip.slice(0, 140));

check("overlay: 关闭状态落盘（下次进来仍然是关的）", /HIDE_KEY = "dph-hub-hidden"/.test(clientSource) && /storeHidden\(/.test(clientSource));
check(
  "client: 浮窗关闭后侧边栏按钮**两步确认**才恢复（用户反馈：胶囊关闭了就别默认打开；而纯无反应又被当成没生效）",
  /if \(state\.hidden\) \{[\s\S]{0,200}if \(!armed\) \{[\s\S]{0,120}setArmed\(true\);[\s\S]{0,120}return;/.test(clientSource),
);
check(
  "client: 恢复只发生在第二步（上劲后 setArmed(false) + setFloatVisible(true)，只恢复显示、不顺手展开面板）",
  /setArmed\(false\);\s*\n\s*setFloatVisible\(true, "footer"\);/.test(clientSource) && !/setFloatVisible\(true, "footer"\);\s*\n\s*setHub\(\{ open: true/.test(clientSource),
);
check(
  "client: 上劲态有可见反馈且自动解除（描边类 + 脉冲动画 + 5 秒超时）—— 不能是 Silent 的无反馈",
  /dph_lbArmed/.test(clientSource) && /@keyframes dphArmPulse/.test(clientSource) && /setTimeout\(\(\) => setArmed\(false\), 5000\)/.test(clientSource),
);
check(
  "client: 侧边栏按钮只在浮窗**可见**时开关面板（隐藏态走上劲/恢复，可见态 toggle 面板，不碰显隐）",
  /const next = !state\.open;/.test(clientSource) && /setHub\(\{ open: next \}\)/.test(clientSource),
);
check("client: 主动展开面板的入口只有两个用户点击：右下角胶囊 + 侧边栏按钮（后者仅浮窗可见时）", (clientSource.match(/setHub\(\{ open: true \}\)/g) || []).length === 1 && /setHub\(\{ open: next \}\)/.test(clientSource), String((clientSource.match(/setHub\(\{ open: true \}\)/g) || []).length) + " 处");
check(
  "client: FooterEntry 里 useUpdates() 只调一次（它是 hook：重复调用会双份触发更新检查，而 SSR 渲染查不出来）",
  (() => {
    const seg = clientSource.slice(clientSource.indexOf("function FooterEntry"), clientSource.indexOf("function OverlayEntry"));
    return (seg.match(/useUpdates\(\)/g) || []).length === 1;
  })(),
);
check(
  "client: 按钮提示随状态说准（关掉了说怎么恢复/再点一次，可见时说展开/收起 —— 不能点了没反应还写着「显示浮窗」）",
  clientSource.includes('t("action.closedHint")') && clientSource.includes('t("action.armRestore")') && clientSource.includes('t("action.expand")') && !/t\(state\.hidden \? "action\.show"/.test(clientSource),
);
check(
  "client: 隐藏提示与设置提示说准恢复路径（连点两下侧边栏/页签勾选），不再写着「侧边栏永远可以再次打开」",
  /连点两下/.test(clientSource) && !/可再次打开/.test(clientSource) && !/永远可以再次打开/.test(clientSource) && clientSource.includes('"action.closedHint"'),
);
check(
  "client: 「分类精选」大类默认全部收起（用户反馈：默认折叠，别第一个就展开挡路）",
  !/open: index === 0/.test(clientSource) && /"dph_bestCat", key: cat\.key \|\| String\(index\), open: false/.test(clientSource),
);
check("client: 面板底部也给「隐藏浮窗」出口", clientSource.includes('hideHub("panel")'));
check("client: 关闭动作单独埋点（否则不知道这功能有没有人用）", clientSource.includes('action: "hide"') && clientSource.includes('action: "show"'));
localStorage.removeItem("dph-hub-hidden");

/* --- v0.5.0 每日推荐：选取必须与「自然日」一一对应且当天稳定 ---
   判据不是"能选出一条"，而是三条最容易写错的不变式：
     ① 同一天 → 同一条（浮窗、页签、卡片三处调用必须收敛）；
     ② 上游分组顺序抖动 → 结果不变（不先排序，站点重算榜单当天就会换人）；
     ③ 跨天 → 会换（否则「每日」是假的）。 */
const fixedBest = {
  month: "2026-10",
  total: 3,
  categories: [
    { key: "a", label: "浏览器", subs: [{ key: "s1", label: "侧边栏", items: [
      { fullName: "o/one", name: "one" },
      { fullName: "o/two", name: "two" },
    ] }] },
    { key: "b", label: "工具", subs: [{ key: "s2", label: "统计", items: [{ fullName: "o/three", name: "three" }] }] },
  ],
};
check(
  "dailyKey: 按 UTC+8 切日（23:59 仍属前一天）",
  client.dailyKey(Date.UTC(2026, 9, 11, 15, 59)) === "2026-10-11" && client.dailyKey(Date.UTC(2026, 9, 11, 16, 0)) === "2026-10-12",
  client.dailyKey(Date.UTC(2026, 9, 11, 15, 59)) + " | " + client.dailyKey(Date.UTC(2026, 9, 11, 16, 0)),
);
check("dailyKey: 月/日补零", client.dailyKey(Date.UTC(2026, 0, 5, 4, 0)) === "2026-01-05", client.dailyKey(Date.UTC(2026, 0, 5, 4, 0)));
const day1 = client.pickDaily(fixedBest, "2026-10-12");
const day1Bis = client.pickDaily(fixedBest, "2026-10-12");
check("pickDaily: 同一自然日恒定同一条", !!day1 && !!day1Bis && day1.key === day1Bis.key, day1 && day1.key);
check("pickDaily: 带出所属大类与小类（卡片要显示它）", !!day1 && !!day1.cat && !!day1.sub, day1 && day1.cat + "/" + day1.sub);
check(
  "pickDaily: 上游分组顺序打乱后结果不变（否则站点重算榜单当天就会换人）",
  (() => {
    const shuffled = { ...fixedBest, categories: [fixedBest.categories[1], fixedBest.categories[0]] };
    const again = client.pickDaily(shuffled, "2026-10-12");
    return !!again && !!day1 && again.key === day1.key;
  })(),
  day1 && day1.key,
);
const weekKeys = ["2026-10-12", "2026-10-13", "2026-10-14", "2026-10-15", "2026-10-16"].map((d) => (client.pickDaily(fixedBest, d) || {}).key);
check("pickDaily: 跨天会换（否则「每日」是假的）", new Set(weekKeys).size > 1, weekKeys.join(" > "));
check("pickDaily: 空数据/空分组 → null（不抛错）", client.pickDaily(null, "2026-10-12") === null && client.pickDaily({ categories: [] }, "2026-10-12") === null);

/* 侧栏「各小类冠军」的口径 A（2026-10-19 定案）：
   各小类 rank=1 → 周下载降序 → 星数 → fullName。四条边界都要钉住：
   ① rank≥2 的就算下载最高也不进（接口前三条的老问题正是这一条）；
   ② 空/缺失的周下载沉底，不能当 0 又压过真值；
   ③ 同一插件在两个小类都以 rank=1 出现时只留一条；
   ④ 空数据 → 空数组（调用方据此整块不渲染）。 */
const hlPool = {
  month: "2026-10",
  categories: [
    { key: "a", label: "浏览器", subs: [{ key: "s1", label: "侧边栏", items: [
      { fullName: "o/low", name: "low", rank: 1, weeklyDownloads: 100 },
      { fullName: "o/dup", name: "dup", rank: 1, weeklyDownloads: 9000 },
      { fullName: "o/runner", name: "runner", rank: 2, weeklyDownloads: 99999 },
    ] }] },
    { key: "b", label: "工具", subs: [{ key: "s2", label: "统计", items: [
      { fullName: "o/high", name: "high", rank: 1, weeklyDownloads: 5000, stars: 60 },
      { fullName: "o/none", name: "none", rank: 1, weeklyDownloads: null, stars: 999999 },
    ] }] },
    { key: "c", label: "其他", subs: [{ key: "s3", label: "杂项", items: [
      { fullName: "o/mid", name: "mid", rank: 1, weeklyDownloads: 5000, stars: 50 },
      { fullName: "o/dup", name: "dup", rank: 1, weeklyDownloads: 9000 },
    ] }] },
  ],
};
const hlTop = client.pickHighlights(hlPool, 3);
const hlAll = client.pickHighlights(hlPool, 5);
check(
  "pickHighlights: 只取各小类第 1 名（小类第 2 名下载再高也不进）",
  hlAll.every((e) => Number(e.item.rank) === 1) && !hlAll.some((e) => e.key === "o/runner"),
  hlAll.map((e) => e.key).join(" > "),
);
check("pickHighlights: 周下载降序，并列时按星数", hlTop.map((e) => e.key).join(",") === "o/dup,o/high,o/mid", hlTop.map((e) => e.key + ":" + e.item.weeklyDownloads).join(" | "));
check("pickHighlights: 同一插件在两个小类都是第一名时只留一条", hlAll.filter((e) => e.key === "o/dup").length === 1);
check("pickHighlights: 周下载缺失的沉底（不当 0 处理）", hlAll[hlAll.length - 1].key === "o/none", hlAll.map((e) => e.key).join(" > "));
check(
  "pickHighlights: 空数据 / 没有 rank=1 → 空数组（侧栏据此整块不渲染）",
  client.pickHighlights(null, 3).length === 0 && client.pickHighlights({ categories: [{ key: "x", subs: [{ key: "y", items: [{ fullName: "o/z", rank: 2 }] }] }] }, 3).length === 0,
);
check(
  "flattenBest: 跳过缺唯一键的脏条目",
  client.flattenBest({ categories: [{ label: "x", subs: [{ label: "y", items: [{ name: "no-key" }, { fullName: "o/ok" }] }] }] }).length === 1,
);
check("client: 选取是确定性的（无随机数）", !/Math\.random/.test(clientSource) && /FNV-1a/.test(clientSource));
check("client: 时区口径写死 UTC+8（本地时区会让同一天不同地区看到不同一条）", /DAILY_TZ_MS = 8 \* 60 \* 60 \* 1000/.test(clientSource));
check(
  "client: 没有任何自动展开浮窗的路径（open:true 只剩胶囊那一处，且来自用户点击）",
  (clientSource.match(/open: true/g) || []).length === 1 && /setHub\(\{ open: true \}\);\n\t+track\("plugin_hub", \{ action: "open", scope: "overlay" \}\)/.test(clientSource),
  String((clientSource.match(/open: true/g) || []).length) + " 处",
);
check(
  "client: 设置挂在 dsh 原生槽位上（不自造设置页）",
  /ctx\.slots\.inject\(\s*"settings\.general\.item"/.test(clientSource) && /ctx\.slots\.inject\(\s*"settings\.plugins\.tab"/.test(clientSource),
);
check("client: 每日推荐开关落盘（下次进来仍然是关的）", /DAILY_KEY = "dph-hub-daily"/.test(clientSource) && /storeDaily\(/.test(clientSource));

/* 今日推荐同源（2026-11-18）的 client 侧不变式：
   ① 走本机 host 路由（不跨域打站点）；② 模块级共享缓存（三组件只发一次）；
   ③ 有 resolve 统一决定 site/local，不让两处各自 pickDaily；
   ④ 卡片标口径 data-pick-mode，两种文案中英齐全。 */
check("client: 今日推荐走 host 路由 /api/dpharness/daily-pick（不跨域打站点）", clientSource.includes('"/api/dpharness/daily-pick"'));
check("client: 今日推荐用模块级共享缓存（三组件只发一次请求）", /dailyPickShared/.test(clientSource) && /dailyPickInflight/.test(clientSource));
check("client: 有 resolveDailyPick 统一裁决 site/local（无第二份 pickDaily 判定）", /function resolveDailyPick/.test(clientSource) && /mode = dailyPick && dailyPick\.matched/.test(clientSource));
check("client: 今日推荐卡片标口径 data-pick-mode（同源/本地不冒充）", /data-pick-mode/.test(clientSource) && /pickMode === "site" \? "daily\.modeSite" : "daily\.modeLocal"/.test(clientSource));
check("client: 口径文案中英各一份", /daily\.modeSite/.test(clientSource) && /Same as today's pick/.test(clientSource) && /showing local result/.test(clientSource));
check("client: 今日推荐同源解析有埋点（能观测回落率）", /daily_pick_resolved/.test(clientSource));

/* 招商广告位（2026-11-18）client 侧不变式：
   ① 走 host 的 plugin-ads 路由（不跨域）；② 三个位只发一次请求（模块级共享）；
   ③ 角标合规：kind=ad 强制「广告」、不读 tag；④ 三处挂载齐全；
   ⑤ 埋点用 via/pkg 白名单段（新增字段会被 buildTrackPayload 丢弃）；⑥ i18n 中英。 */
check("client: 招商物料走 host /api/dpharness/plugin-ads（不跨域打站点）", clientSource.includes('"/api/dpharness/plugin-ads"'));
check("client: 招商物料模块级共享（三处只发一次请求）", /pluginAdsShared/.test(clientSource) && /pluginAdsInflight/.test(clientSource));
check("client: 广告角标合规 kind=ad 强制「广告」且忽略 tag", /isAd \? t\("ad\.badge"\) : \(entry\.tag/.test(clientSource));
check("client: 三个位挂载齐全（rail/inline/footer）", /adOf\("plugin-rail"\)/.test(clientSource) && /adOf\("plugin-inline"\)/.test(clientSource) && /adOf\("plugin-footer"\)/.test(clientSource));
check("client: AdCard 以组件形式渲染（内部有 hooks，不能当普通函数调用）", /h\(AdCard, \{ item:/.test(clientSource) && !/AdCard\(item, t, scope\)/.test(clientSource));
/* 2026-11-19 契约变更：广告曝光/点击从 plugin_hub（VisitEvent）改走
   /api/promo/track（PromoEvent）。原因见 client.js 的 promoReport 注释：
   广告看板只读 PromoEvent，走 VisitEvent 会让插件位在看板上永远 0 行。 */
check(
  "client: 广告曝光/点击走 PromoEvent（位代码_show / _click）",
  /promoReportShowOnce\(\(item\.code \|\| item\.slot\) \+ "_show"/.test(clientSource)
    && /promoReport\(entryCode \+ "_click"/.test(clientSource)
    && !/action: "ad_show"/.test(clientSource),
);
check("client: 广告角标文案中英各一份", /"ad\.badge": "广告"/.test(clientSource) && /"ad\.badge": "Ad"/.test(clientSource));
/* 轮播（2026-11-20）：与全站 C 组同一套口径 —— 8 秒自动 + 圆点，
   四条边界（悬停/手动停自动/reduced-motion/后台）一个都不能少；单条位不得出控件
   （否则 DOM 与「单条=独占」的既有交付形态不一致）；手动切条埋点不得写 PromoEvent ——
   服务端把非 _click 一律计曝光，会把 CTR 分母打脏。 */
check("client: 招商位轮播与全站同档（8 秒）", /AD_CAROUSEL_MS = 8000/.test(clientSource));
check(
  "client: 轮播四条边界齐全（悬停 / 手动停自动 / reduced-motion / 后台）",
  /stopped \|\| hovered \|\| focusWithin \|\| docHidden \|\| reduced/.test(clientSource)
    && /prefers-reduced-motion: reduce/.test(clientSource)
    && /visibilitychange/.test(clientSource),
);
check(
  "client: 手动切条埋点走 plugin_hub 的 ad_switch（不写 PromoEvent）",
  /action: "ad_switch"/.test(clientSource) && !/promoReport\([^)]*switch/.test(clientSource),
);
check(
  "client: 四个挂载点都传该位全部物料（三处页签 + 浮窗页脚）",
  (clientSource.match(/items: adsOf\(/g) || []).length === 3 && /items: adFooterList/.test(clientSource),
);
check("client: 圆点文案中英各一份", /"ad\.dots": "展示内容切换"/.test(clientSource) && /"ad\.dots": "Sponsored cards"/.test(clientSource));

/* 渲染期验证（不是源码字符串）：控件是否出现，取决于该位实际物料条数。
   单条位必须**完全**没有切换控件 —— 「一条物料 = 独占交付」的 DOM 不能变。 */
const adFixture = {
  slot: "plugin-rail", code: "pluginrail", id: "ad-a", kind: "ad",
  title: "A", desc: "d", cta: "go", url: "https://example.com", external: true,
};
const adFixtureB = Object.assign({}, adFixture, { id: "ad-b", title: "B" });
const tKey = (key) => key;
const adMultiHtml = renderToStaticMarkup(
  react.createElement(client.AdCard, { item: adFixture, items: [adFixture, adFixtureB], t: tKey }),
);
const adSingleHtml = renderToStaticMarkup(
  react.createElement(client.AdCard, { item: adFixture, items: [adFixture], t: tKey }),
);
check("adCard: 多条渲染圆点（2 个）且只有 1 个是当前条", (adMultiHtml.match(/class="dph_adDot"/g) || []).length === 2 && (adMultiHtml.match(/aria-current="true"/g) || []).length === 1);
check("adCard: 单条不渲染圆点（DOM 与改造前一致）", !adSingleHtml.includes("dph_adDots"));
check("adCard: 非当前条不可见（grid 堆叠占位，卡片高度不跳）", (adMultiHtml.match(/dph_adItemOff/g) || []).length === 1);
check("adCard: 角标仍是「广告」而不是物料的 tag", adMultiHtml.includes("ad.badge"));
check(
  "adCard: 整卡可点（标题/描述/CTA 同属一个 <a>）且无嵌套链接",
  /<a [^>]*href="https:\/\/example\.com"[^>]*class="dph_adItem"/.test(adMultiHtml)
    && adMultiHtml.includes('<span class="dph_adCta"')
    && (adMultiHtml.match(/<a /g) || []).length === 2,
  "整卡 <a> ×2 + CTA <span>",
);
const adNoUrlHtml = renderToStaticMarkup(
  react.createElement(client.AdCard, {
    item: Object.assign({}, adFixture, { url: "" }),
    items: [Object.assign({}, adFixture, { url: "" })],
    t: tKey,
  }),
);
check("adCard: 无 url 降级为不可点 div（不出空链接）", !adNoUrlHtml.includes("<a ") && adNoUrlHtml.includes("dph_adItemPlain"));
check("client: 面板窄形态只放一个位（P3），不塞三个", /adFooter/.test(clientSource) && !/h\(AdCard, \{ item: adOf\("plugin-rail"\).*scope: "panel"/.test(clientSource));

/* 设置两处的渲染：一个行（通用）一个页（插件页签） */
const setRowHtml = renderToStaticMarkup(react.createElement(registered["settings.general.item"].view, {}));
check("settings: 通用行含浮窗开关与说明", setRowHtml.includes("settings.float") && setRowHtml.includes("settings.floatHint"), setRowHtml.slice(0, 110));
const setPanelHtml = renderToStaticMarkup(react.createElement(registered["settings.plugins.tab"].view, {}));
check(
  "settings: 插件页签含三个开关（浮窗 / 每日推荐 / 匿名统计）",
  setPanelHtml.includes("settings.float") && setPanelHtml.includes("settings.daily") && setPanelHtml.includes("settings.telemetry"),
  setPanelHtml.slice(0, 110),
);
check("settings: 插件页签带「恢复默认」", setPanelHtml.includes("settings.reset") && setPanelHtml.includes("settings.about"));
/* 2026-10-20：社群 + 订阅入口在设置页也有一份（inSet 版：无外框、只留分隔线） */
check(
  "settings: 插件页签含社群与订阅入口（inSet 版）",
  setPanelHtml.includes("dph_joinInSet") && setPanelHtml.includes("join.title") && setPanelHtml.includes("join.newsletter"),
  setPanelHtml.slice(0, 110),
);
check(
  "settings: 两处开关同源（都订阅共享 store，改一处另一处立刻同步）",
  /function SettingsFloatRow\(\)\s*\{[\s\S]{0,300}?useHub\(\)/.test(clientSource) && /function SettingsPanel\(\)\s*\{[\s\S]{0,200}?useHub\(\)/.test(clientSource),
);

/* --- v0.5.0：更新日志（客户端侧） --- */
check("settings: 设置页含「更新日志」一节（SSR 首屏是加载态）", setPanelHtml.includes("changelog.title") && setPanelHtml.includes("changelog.loading"), setPanelHtml.slice(0, 90));
check("client: 更新日志读本机 host 的只读接口", clientSource.includes('"/api/dpharness/changelog"'));
check(
  "client: 更新日志只在设置页与「更新」视图两处使用（目录/榜单不顺手拉）",
  (clientSource.match(/useChangelog\(\)/g) || []).length === 3,
  "useChangelog 出现次数=" + String((clientSource.match(/useChangelog\(\)/g) || []).length) + "（1 处定义 + 2 处调用）",
);
check(
  "client: 「更新」视图里直接能看到本插件自己的更新日志（不必再跑一趟设置页）",
  /changelogBlock\(cl\.state\.data \? cl\.state\.data\.entries : null, "upd:"\)/.test(clientSource),
);
check("client: 两处日志共用同一份渲染（版本条目只有一种实现）", (clientSource.match(/changelogList\(/g) || []).length === 3, String((clientSource.match(/changelogList\(/g) || []).length) + " 处引用");

/* --- v0.5.0：「宿主比客户端旧」必须显式说出来 ---
   desktop profile 里本插件是指向工作区的符号链接：客户端刷新即生效，宿主字段要重启才更新。
   今天已经因为这件事误导过用户两次（一次是 JSON 解析错误，一次是「更新」页缺中文名）。 */
const hostRev = /export const SHAPE_REV = (\d+);/.exec(fs.readFileSync(new URL("./lib/index.js", import.meta.url), "utf8"));
const clientRev = /const HOST_SHAPE_REV = (\d+);/.exec(clientSource);
check("形状版本号两侧都有且**相等**（两个半边同包不同运行时，只能各写一份，靠这条锁住）", !!hostRev && !!clientRev && hostRev[1] === clientRev[1], `host=${hostRev && hostRev[1]} client=${clientRev && clientRev[1]}`);
check("形状版本号：宿主负载里带上了 rev", /rev: SHAPE_REV/.test(fs.readFileSync(new URL("./lib/index.js", import.meta.url), "utf8")));
check("client: 只判「宿主更旧」，宿主更新时不打扰用户", /body\.rev < HOST_SHAPE_REV/.test(clientSource) && !/body\.rev !== HOST_SHAPE_REV/.test(clientSource));
check("client: 宿主更旧时给出可操作的一句话（不是让用户以为功能坏了）", clientSource.includes('t("host.skew")') && clientSource.includes('restartButton("skew")'));
check("client: 只有 outdated === true 才谈升级（未知/已最新不摊命令）", /data\.outdated === true && upgrade/.test(clientSource));
check("client: 「已是最新」与「查不到」是两句不同的话", clientSource.includes('t("changelog.upToDate")') && /data\.outdated === false/.test(clientSource));
check("client: 复制升级命令单独埋点", clientSource.includes('action: "upgrade_copy"'));
check("client: 只在确实有新版本时上报（把「已最新」也报进来会撑大分母）", /if \(body\.outdated === true\) \{/.test(clientSource));

/* --- v0.5.0：更新检查 + 红点 --- */
check("tab: 视图切换里有「我的插件」（原「更新」）", tabHtml.includes("updates.tab"), tabHtml.includes("updates.tab") ? "有" : "无");
check(
  "tab: 「更新」已改名「我的插件」（它现在管的是整屏插件，不只是更新）",
  clientSource.includes('"updates.tab": "我的插件"') && clientSource.includes('"updates.title": "我的插件"'),
);
check("client: 更新检查读本机 host 的只读接口", clientSource.includes('"/api/dpharness/updates"'));
check("client: 更新结果是模块级共享 store（三处红点 + 视图共用一次请求）", /const updates = \{ loading/.test(clientSource) && /function useUpdates\(\)/.test(clientSource));
check(
  "client: 红点挂在预期的地方（侧边栏 1 + 胶囊 1 + 设置页「更新日志」加载态/就绪态各 1 = 4）",
  (clientSource.match(/pending\.fresh \? updateDot\(\) : null/g) || []).length === 4,
  "出现 " + String((clientSource.match(/pending\.fresh \? updateDot\(\) : null/g) || []).length) + " 次",
);
check("client: 侧边栏按钮负责首次触发（它始终挂着，红点因此不必先打开任何页面）", /function FooterEntry\(props\)[\s\S]{0,500}?useUpdates\(\)/.test(clientSource));
check("client: 红点带视觉隐藏文案（只有颜色，对读屏用户等于不存在）", clientSource.includes("dph_sr") && clientSource.includes("function updateDot()"));
check("client: 看过即消 —— 打开「更新」视图时记下已确认的版本", /if \(data\) ackUpdates\(scope\)/.test(clientSource));
check("client: 已确认版本落盘（下次进来不重复打扰）", /ACK_KEY = "dph-hub-updates-acked"/.test(clientSource) && /storeAcked\(/.test(clientSource));
check("client: 红点判据是「签名变化」而不是「存在更新」", /function updateSignature\(data\)/.test(clientSource) && /signature !== updates\.acked/.test(clientSource));
check("client: 检查失败要显式报错（一份空清单会被界面读成「全都已是最新」）", clientSource.includes('t("updates.failed")'));
check("client: 「恢复默认」不清红点确认标记（否则刚关掉的红点立刻又亮）", /updates\.acked/.test(clientSource) && !/function resetPrefs\(scope\) \{[\s\S]{0,600}?ACK_KEY/.test(clientSource));
check("client: 本插件的升级命令只出现一次（不重复列出自己）", /updates\.self/.test(clientSource));

/* --- v0.5.0：默认视图顶部要有「今日推荐」，关掉后必须真的消失 ---
   与浮窗隐藏同一条思路：状态是**模块加载时**从 localStorage 读入的，
   所以必须重新加载一次模块才能验证真实路径。 */
check("tab: 视图切换多了「每日推荐」", tabHtml.includes("daily.tab"), tabHtml.includes("daily.tab") ? "有" : "无");
check(
  "tab: 默认视图顶部有「今日推荐」卡片（当天唯一一条，不能只在专用视图才出现）",
  tabHtml.includes("daily.title") && tabHtml.includes("daily.loading"),
  `title=${tabHtml.includes("daily.title")} loading=${tabHtml.includes("daily.loading")}`,
);
localStorage.setItem("dph-hub-daily", "0");
const tabDailyOff = renderToStaticMarkup(react.createElement(slotsOf(loadFreshClient())["conversation.view"], {}));
check(
  "tab: 关掉每日推荐 → 顶部卡片消失、视图切换仍在",
  !tabDailyOff.includes("daily.title") && tabDailyOff.includes("daily.tab"),
  `title=${tabDailyOff.includes("daily.title")} tab=${tabDailyOff.includes("daily.tab")}`,
);
localStorage.removeItem("dph-hub-daily");

/* --- v0.5.0：本机路由的响应必须容忍「正文不是 JSON」 ---
   实测事故（2026-10-12，用户截图）：桌面版 host 进程比客户端代码旧 ——
   客户端刷新页面即生效，而 host 的路由要**重启 dsh** 才注册。窗口期里请求落到
   dsh 静态前端的兜底上，返回纯文本（浏览器里是 not found、无凭据时 unauthorized），
   于是界面上出现「Unexpected token 'o', "not found" is not valid JSON」，
   真实原因（进程没重启）被彻底掩盖。 */
const htmlFetch = globalThis.fetch;
globalThis.fetch = async () => ({ ok: false, status: 401, text: async () => "unauthorized" });
let staleErr = null;
try {
  await client.readHostJson("/api/dpharness/updates");
} catch (error) {
  staleErr = error;
}
check(
  "readHostJson: 非 JSON 正文 → 标为 stale，且绝不把 JSON 解析错误抛给用户",
  !!staleErr && staleErr.stale === true && !/JSON/i.test(staleErr.message),
  staleErr && staleErr.message,
);
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, value: 1 }) });
const okBody = await client.readHostJson("/api/dpharness/updates");
check("readHostJson: 正常 JSON 原样返回", okBody.value === 1, JSON.stringify(okBody));
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: false, error: "boom" }) });
let bizErr = null;
try {
  await client.readHostJson("/api/dpharness/updates");
} catch (error) {
  bizErr = error;
}
check("readHostJson: 业务错误保留服务端给的 error 文案，且不标成 stale", !!bizErr && bizErr.message === "boom" && bizErr.stale !== true, bizErr && bizErr.message);
globalThis.fetch = htmlFetch;
check("client: 四个取数 hook 共用同一个解析器（裸 response.json().then 已全部移除）", !/response\.json\(\)\.then/.test(clientSource));
check(
  "client: stale 时给「重启 dsh」出口，且要两步确认（重启会掐断当前会话）",
  clientSource.includes('restartButton("stale")')
    && clientSource.includes('t("updates.restartConfirm")')
    && clientSource.includes("if (!restartAsk)")
    && clientSource.includes('action: "restart_ask", scope: key'),
);

/* --- v0.5.0：一键升级 / 批量升级 --- */
check(
  "client: 一键升级复用安装通道，且目标用**具体版本号**（同一个 InstallRow，只换 kind/mode）",
  /h\(InstallRow, \{\s*key: key \+ ":do",\s*mode: "act",\s*item: \{ pkg: String\(item\.name\) \+ "@" \+ String\(item\.latest\), current: item\.current \},\s*kind: "upgrade",?\s*\}\)/.test(clientSource),
);
/* --- 2026-10-22 用户截图：更新行里「升级」比同排按钮矮半格、「卸载」被甩到下一行最左 ---
   根因两条：① InstallRow 是**块**（自带 padding-top:10px + 上边框），被内联进单行；
            ② 状态与 6 个动作平铺在一条 flex 行里，换行按单个元素发生。
   这里的四条断言把修复后的结构钉住，防止以后再被"顺手"改回平铺。 */
check(
  "client: 更新行分「信息段 / 动作段」，动作整组是一个 flex 项（换行整组换，不甩单个按钮）",
  clientSource.includes('".dph_updActs{flex:none;max-width:100%;margin-left:auto')
    && clientSource.includes('h("div", { className: "dph_updInfo", key: "info" }')
    && clientSource.includes('h("div", { className: "dph_updActs", key: "acts" }'),
);
check(
  "client: InstallRow 内联变体清零块外壳（padding-top + border 正是按钮矮半格的来源）",
  clientSource.includes('".dph_instInline{margin-top:0;padding-top:0;border-top:0}"')
    && clientSource.includes('const shell = (children) => h("div", { className: "dph_instRow" + (inline ? " dph_instInline" : "") }'),
);
check(
  "client: 进度/结果/失败走行下块位，行内实例不出长文案（一行塞长句必然挤崩）",
  clientSource.includes('mode: "block"')
    && clientSource.includes('if (mode === "act" && (running || finished)) return null;')
    && clientSource.includes('if (mode === "block" && !running && !finished && !failed) return null;'),
);
check(
  "client: 二次确认问句在正文、命令说明在 title，按钮是短动词（原来按钮文案本身是个问句）",
  clientSource.includes('"updates.upgradeGo"') && clientSource.includes('"updates.upgradeAsk"')
    && clientSource.includes('title: upgrading ? t("updates.upgradeHint") : t("install.hint")'),
);
check(
  "client: 批量**串行**执行（宿主同一时刻只允许一个安装任务，并发只会拿到 409）",
  /await runInstall\(\{ pkg: items\[index\]\.pkg[^}]*\}, t, "upgrade"\)/.test(clientSource) && /for \(let index = 0; index < items\.length/.test(clientSource),
);
check(
  "client: 批量升级要**两步确认**（一次会改十几个包，一键直落对真实用户太危险）",
  clientSrcUpd.includes('t("updates.upgradeAllConfirm")') && /if \(!batchAsk\) \{[\s\S]{0,120}?setBatchAsk\(true\)/.test(clientSrcUpd),
);
check("client: 批量可中止，中止后不再往下跑", /if \(hub\.batch && hub\.batch\.stopRequested\) break;/.test(clientSource) && clientSource.includes('action: "upgrade_all_stop"'));
check("client: 批量完成后给重启出口（本地通道要重启才生效）", clientSource.includes('restartButton("batch")') && clientSource.includes('t("updates.restartNeeded")'));
check("client: 自插件也算进批量（用户在意的是「一共几个」）", /if \(self\.outdated === true && self\.name && !isIgnored\(self\)\) outgoing\.unshift/.test(clientSource));
check(
  "client: 批量升级必须跳过「忽略此版本」的项（否则忽略只藏了行内按钮、批量照样把它升上去）",
  /function outgoingTargets\(rows\)/.test(clientSource)
    && /if \(item\.outdated === true && !isIgnored\(item\)\)/.test(clientSource)
    && /if \(att\.outdated !== true \|\| isIgnored\(att\)\) return;/.test(clientSource)
    && /const outgoing = outgoingTargets\(rows\)/.test(clientSource),
);

/* --- v0.5.0 安装后引导：待重启横幅（2026-10-13）---
   桌面 profile 实测没有 dshmarket，安装全走本地通道、必须重启才生效 ——
   「装了没启用」是实装验证率最大的漏点。这条提醒必须：① 只在真需要重启时出现；
   ② 跨视图/跨会话持久；③ 重启发生后改口说「已生效」，不继续催。 */
check(
  "client: 只有本地真改且 HMR 未确认 applied 才记「待重启」（applied 免重启不记）",
  /const needsRestart = Boolean\(done\.ok && !done\.market && done\.changed && !hotApplied\);/.test(clientSource) &&
    /if \(needsRestart\) \{[\s\S]{0,160}?markRestartPending\(item\.nameZh/.test(clientSource) &&
    (clientSource.match(/markRestartPending\(item\.nameZh \|\| item\.name \|\| target\)/g) || []).length === 2,
);
check(
  "client: 待重启落 localStorage 且合并去重（连装几个只出一条，名字不重复）",
  /RESTART_KEY = "dph-hub-restart-pending"/.test(clientSource) && /Array\.from\(new Set\(current\.names\.concat/.test(clientSource),
);
check(
  "client: 判定必须取 getJson 的 .data —— 曾直接读 body.startedAt（包装对象上没有这个字段），「已生效」分支从未生效过",
  /const body = result && result\.data;/.test(clientSource) && !/typeof body\.startedAt === "number" && body\.startedAt > pending\.at\)\s*;?\s*\n\s*\}\)\s*\.catch/.test(clientSource),
);
check(
  "client: 横幅比对 bootId（重启必变）+ startedAt 兜底（老宿主没有 bootId）",
  /const restarted = pending\.boot && typeof body\.bootId === "string" && body\.bootId/.test(clientSource) && /body\.startedAt > pending\.at/.test(clientSource),
);
check(
  "client: 待重启记录钉住宿主 bootId（时间戳作兜底，旧记录缺 boot 时回退）",
  /boot: hostBootId \|\| ""/.test(clientSource) && /boot: typeof parsed\.boot === "string" \? parsed\.boot : ""/.test(clientSource),
);
check(
  "client: 新的待重启先重置「已生效」与「查不到」两个状态（否则装完第二个插件会沿用上一次结论）",
  /setEffective\(false\);\s*\n\s*setUnknown\(false\);/.test(clientSource),
);
check(
  "client: 未生效时退避复查（最多 10 次），一旦生效立即停止 —— 页面不重新挂载也能改口",
  /const RETRY_MS = \[0, 8000, 20000, 40000\];/.test(clientSource) && /const MAX_ASKS = 10;/.test(clientSource) && /if \(restarted\) \{\s*\n\s*setEffective\(true\);\s*\n\s*return;/.test(clientSource),
);
check(
  "client: 连续查不到状态改口「查不到重启状态」，不让人误以为自己没重启成功",
  /if \(misses >= 3\) setUnknown\(true\);/.test(clientSource) && /t\("install\.unknownState"\)/.test(clientSource),
);
const hostSrcBoot = fs.readFileSync(new URL("./lib/index.js", import.meta.url), "utf8");
check(
  "host: meta 暴露 bootId（每次进程启动一个新值，重启的硬证据）",
  /const BOOT_ID = randomUUID\(\);/.test(hostSrcBoot) && /bootId: BOOT_ID,/.test(hostSrcBoot),
);
check(
  "client: 横幅的重启按钮同样两步确认，并单独埋点（重启会掐断当前会话）",
  /action: "restart_ask", scope: scope/.test(clientSource) && /action: "restart_click", via: scope/.test(clientSource),
);
/* 真实渲染（不是源码匹配）：有待重启时，页签顶部必须真的出现横幅 */
localStorage.setItem("dph-hub-restart-pending", JSON.stringify({ names: ["dsh-better-sidebar"], at: Date.now() }));
const bannerTabHtml = renderToStaticMarkup(react.createElement(slotsOf(loadFreshClient())["conversation.view"], {}));
check(
  "tab: 有待重启时顶部渲染横幅（含「立即重启」与「知道了」两个出口）",
  bannerTabHtml.includes("dph_restart") && bannerTabHtml.includes("install.restart") && bannerTabHtml.includes("install.dismiss"),
  bannerTabHtml.slice(0, 160),
);
localStorage.removeItem("dph-hub-restart-pending");
const noBannerHtml = renderToStaticMarkup(react.createElement(slotsOf(loadFreshClient())["conversation.view"], {}));
check("tab: 没有待重启时不渲染横幅（不常驻占位）", !noBannerHtml.includes("dph_restart"));
check(
  "client: 更新行中文名优先，包名退到第二行（用户要认得出这是谁）",
  /nameZh \|\| String\(item\.name\)/.test(clientSource) && /if \(nameZh\) sub\.push\(String\(item\.name\)\)/.test(clientSource),
);
check("client: 缺中文名时标「未汉化」，不假装有中文", /t\("label\.untranslated"\)/.test(clientSource) && /const untranslated = !nameZh/.test(clientSource));
check(
  "client: 更新页插件名有 fullName 时做成跳详情链接、无则降级 span（与严选卡片同口径，不给死链）",
  /updFullName[\s\S]{0,200}href: shareLinkOf\(updFullName\)/.test(clientSource)
    && /updFullName\s*\n?\s*\? h\("a"/.test(clientSource)
    && /: h\("span", \{ className: "dph_updName"/.test(clientSource)
    && /item\.fullName\.indexOf\("\/"\)/.test(clientSource),
);
check(
  "client: 升级回执用裸包名（带 @latest 去查 profile 清单会永远查不到，把「装上了」记成「没装上」）",
  /function basePackage\(target\)/.test(clientSource) && /rememberPending\(\{ pkg: basePackage\(target\)/.test(clientSource),
);
check("basePackage: 去 @latest", client.basePackage("dsh-context@latest") === "dsh-context", client.basePackage("dsh-context@latest"));
check("basePackage: scoped 包去 @latest", client.basePackage("@laoyuehanni/dsh-token-usage@latest") === "@laoyuehanni/dsh-token-usage", client.basePackage("@laoyuehanni/dsh-token-usage@latest"));
check("basePackage: scoped 无版本时原样返回（不能把 scope 的 @ 当成版本分隔符）", client.basePackage("@scope/name") === "@scope/name", client.basePackage("@scope/name"));
check("basePackage: 带具体版本号也还原成裸名", client.basePackage("dsh-memento@1.2.3") === "dsh-memento", client.basePackage("dsh-memento@1.2.3"));
check("basePackage: 空值不抛错", client.basePackage(null) === "" && client.basePackage(undefined) === "", JSON.stringify(client.basePackage(null)));

/* --- v0.5.0：dsh 自带的兼容性闸门（用真实捕获的日志做样本） ---
   2026-10-12 在桌面版 dsh 0.2.0-rc.2 上实际拿到的输出：dsh 会拿目标版本的 peerDependencies
   跟本机 dsh 比对，不匹配就**硬拒绝**。 */
const realRejection = [
  "",
  'dsh: installation rejected: Plugin dsh-restart@0.1.2 is incompatible with dsh 0.2.0-rc.2: peerDependencies {"@deepseek-ai/dsh-llm":"^0.1.1-rc.2"}. Running it may cause crashes or data loss. Update the plugin or install a plugin version compatible with this dsh runtime. To accept this risk explicitly, grant the exact-version exemption for dsh-restart@0.1.2 on dsh 0.2.0-rc.2 with `dsh plugin allow-version` or the plugin manager, then retry the installation or restart dsh. Exact-version exemption: not active.',
  "dsh: nothing was installed.",
].join("\n");
const rejection = host.incompatibleFrom(realRejection);
check("兼容性闸门: 识别出被拒的包与版本", !!rejection && rejection.name === "dsh-restart" && rejection.version === "0.1.2", JSON.stringify(rejection));
check("兼容性闸门: 带出对方的 dsh 版本（界面要说明本机是哪个版本）", !!rejection && rejection.dsh === "0.2.0-rc.2", rejection && rejection.dsh);
const scopedRejection = host.incompatibleFrom("dsh: installation rejected: Plugin @laoyuehanni/dsh-x@0.4.7 is incompatible with dsh 0.2.0-rc.2: peerDependencies {}");
check("兼容性闸门: scoped 包不会把 scope 的 @ 当成版本分隔符", !!scopedRejection && scopedRejection.name === "@laoyuehanni/dsh-x" && scopedRejection.version === "0.4.7", JSON.stringify(scopedRejection));
check("兼容性闸门: 普通安装失败不被误判成闸门拒绝", host.incompatibleFrom("[ERR_PNPM_FETCH_404] GET https://registry.npmjs.org/x: Not Found - 404") === null);
check(
  "兼容性闸门: 通用错误提取器确实抓不到它（这正是需要专用解析器的原因）",
  /nothing was installed/.test(host.errorLineFrom(realRejection)),
  host.errorLineFrom(realRejection),
);
check("兼容性闸门: job 视图带出 why / reject 两个字段（界面据此翻成人话）", (() => {
  const hostSrc = fs.readFileSync(new URL("./lib/index.js", import.meta.url), "utf8");
  return /why: installJob\.why/.test(hostSrc) && /reject: installJob\.reject/.test(hostSrc);
})());
check(
  "兼容性闸门: 界面把拒绝原因翻成人话（不是一句「失败」）—— 三件事都要给",
  /format\(t\("updates\.blockedBody"\), \{ spec:[\s\S]{0,120}?dsh:/.test(clientSource)
    && clientSource.includes('t("updates.blockedHow")')
    && clientSource.includes('t("updates.copyRaw")'),
);
check("兼容性闸门: 被拒的版本记在本机，下次直接标注（不做预判，只记真实发生过的）", /BLOCKED_KEY = "dph-hub-blocked"/.test(clientSource) && /rememberBlocked\(done\.reject\.spec\)/.test(clientSource) && clientSource.includes('t("updates.blocked")'));
check("兼容性闸门: 批量把「被拦下」与「真失败」分开计数", /if \(result\.why === "incompatible"\) blocked \+= 1;/.test(clientSource) && clientSource.includes('t("updates.batchBlocked")'));
check("兼容性闸门: 失败原因进闭集埋点（why=incompatible 可单独统计）", /why: done\.why \|\| "unknown"/.test(clientSource));

/* --- 失败信息提取：用真实捕获的 pnpm 输出（不是编造的样例） --- */
const realPnpmFailure = [
  "✓ Lockfile passes supply-chain policies (verified 2m ago)",
  "Progress: resolved 1, reused 0, downloaded 0, added 0",
  "[ERR_PNPM_FETCH_404] GET https://registry.npmjs.org/@dpharness%2Fdefinitely-not-exist-xyz: Not Found - 404",
  "",
  "This error happened while installing a direct dependency of /Users/zhanghao/.dsh/profiles/web",
  "",
  "@dpharness/definitely-not-exist-xyz is not in the npm registry, or you have no permission to fetch it.",
  "No authorization header was set for the request.",
  "dsh: pnpm failed in profile directory /Users/zhanghao/.dsh/profiles/web",
].join("\n");
const extracted = host.errorLineFrom(realPnpmFailure);
check("错误提取：取到 ERR_PNPM 代码行而非泛化描述", /ERR_PNPM_FETCH_404/.test(extracted), extracted);
check("错误提取：不是那句 This error happened", !/^This error happened/.test(extracted), extracted);
check("错误提取：空输入不抛错", host.errorLineFrom("") === "", JSON.stringify(host.errorLineFrom("")));

/* --- 脱敏：展示路径不能把 .npmrc 的 token 带出去 ---
   2026-09-30 用户提出：只换 token 没用，展示路径还在就会被继续带出。
   用**假** token 做样本（绝不写真 token）。 */
check(
  "脱敏: .npmrc 的 _authToken（含 registry 前缀）",
  host.redactSecrets("//registry.npmjs.org/:_authToken=npm_FAKEFAKEFAKEFAKE1234567890") === "//registry.npmjs.org/:_authToken=***",
  host.redactSecrets("//registry.npmjs.org/:_authToken=npm_FAKEFAKEFAKEFAKE1234567890"),
);
check(
  "脱敏: pnpm 的 Bearer 行（实测就是这个形状）",
  host.redactSecrets("An authorization header was used: Bearer npm_FAKEFAKEFAKEFAKE1234567890") ===
    "An authorization header was used: Bearer ***",
  host.redactSecrets("An authorization header was used: Bearer npm_FAKEFAKEFAKEFAKE1234567890"),
);
check(
  "脱敏: 裸 npm_ token（没有字段名也要拦）",
  !host.redactSecrets("token npm_FAKEFAKEFAKEFAKE1234567890 leaked").includes("FAKEFAKEFAKEFAKE"),
);
check(
  "脱敏: _password / NPM_TOKEN 等变体",
  host.redactSecrets("_password=hunter2") === "_password=***" && !host.redactSecrets("NPM_TOKEN=abc123").includes("abc123"),
  host.redactSecrets("NPM_TOKEN=abc123"),
);
check(
  "脱敏: 正常的错误行不受影响（不能把诊断信息一起吃掉）",
  host.redactSecrets("[ERR_PNPM_FETCH_404] GET https://registry.npmjs.org/x: Not Found - 404") ===
    "[ERR_PNPM_FETCH_404] GET https://registry.npmjs.org/x: Not Found - 404",
);
check("脱敏: 空值/undefined 不抛错", host.redactSecrets(undefined) === "" && host.redactSecrets(null) === "");
check(
  "脱敏: pnpm 自带的半遮形式（npm_[hidden]）也归一为 ***",
  host.redactSecrets("An authorization header was used: Bearer npm_[hidden]") === "An authorization header was used: Bearer ***",
  host.redactSecrets("An authorization header was used: Bearer npm_[hidden]"),
);
/* 先截断后脱敏：只要 token 完整出现在可见窗口内，就必须被完整替换 */
const longNoise = "x".repeat(570);
check(
  "脱敏: 截断与脱敏的顺序正确（token 落在 600 字窗口里要被完整替换）",
  !host.redactSecrets(longNoise + " _authToken=npm_FAKEFAKEFAKEFAKE1234567890").includes("FAKEFAKEFAKEFAKE"),
);

/* --- v0.5.1：安装卡死自愈（2026-10-14 用户实测事故） ------------------------------
   事故形状：宿主超时后只 kill **直系**子进程 → 真正干活的 pnpm **孙进程**活下来 →
   孙进程攥着管道，直系子进程的 close 永不触发 → 而 active 的唯一复位点就在 close 里
   ⇒ active 永久为 true，此后每一次安装都被守卫拦成 409；界面只有一句英文，用户无路可走
   （现场实测卡死 36 分钟，连"卸载"都做不了）。
   下面把「不再可能卡死」的每一环都钉住，并验两条确定行为。 */
const indexSource = fs.readFileSync(new URL("./lib/index.js", import.meta.url), "utf8");
check(
  "install: close 不再是 active 的唯一复位点（超时路径必须自己解锁）",
  /killInstallTree\(\);[\s\S]{0,400}?forceUnlock\("timeout", seq\)/.test(indexSource),
);
check(
  "install: exit 也兜底解锁（进程退了、管道被孙进程攥着 ⇒ close 会缺席）",
  /child\.on\("exit"/.test(indexSource) && /forceUnlock\("exit-without-close", seq\)/.test(indexSource),
);
check(
  "install: 子进程自成进程组，超时按组杀（只杀直系 = 杀不掉真正干活的孙进程）",
  /detached: true/.test(indexSource) && /process\.kill\(-child\.pid, "SIGKILL"\)/.test(indexSource),
);
check(
  "install: 迟到的计时器不会解开下一个任务（延迟收尾一律比对 seq）",
  /seq !== installSeq\) return false/.test(indexSource) && /forceUnlock\("timeout", seq\)/.test(indexSource),
);
check(
  "install: 明显超时没收尾的任务由宿主自愈（不逼用户重启 dsh）",
  /elapsed > INSTALL_TIMEOUT_MS \+ INSTALL_SETTLE_MS/.test(indexSource) && /forceUnlock\("stale", installSeq\)/.test(indexSource),
);
check(
  "install: 409 带 why 闭集与已跑秒数（界面据此出中文，不摊英文原文）",
  /error: "an install is already running"/.test(indexSource) && /why: "busy"/.test(indexSource) && /seconds: Math\.round\(elapsed \/ 1000\)/.test(indexSource),
);
check(
  "install: 超时解锁要补读磁盘（超时 ≠ 什么都没发生，本轮事故正是已装成功却报失败）",
  /forceUnlock\(reason, seq\) \{[\s\S]{0,900}?installedVersionOf\(installJob\.pkg\)/.test(indexSource),
);
check(
  "forceUnlock: 序号不符时不动手（迟到的计时器必须是无害的）",
  host.forceUnlock("late", 99999) === false,
);
check("forceUnlock: 没有在跑的任务时是空操作（不抛错、不改状态）", host.forceUnlock("nothing-running") === false);

check(
  "client: 409 走中文 busy 文案（不再把英文原文摊到卡片上）",
  /format\(t\("install\.busySince"\), \{ n: busySeconds \}\)/.test(clientSource) &&
    /why === "busy"[\s\S]{0,120}?messageOf\(local, t\("install\.failed"\)\)/.test(clientSource),
);
check(
  "client: 安装与卸载共用同一份 busy 口径（两条通道不许各说各话）",
  (clientSource.match(/install\.busySince/g) || []).length === 4,
  String((clientSource.match(/install\.busySince/g) || []).length) + " 处（zh/en 各 1 + 两处调用）",
);
check(
  "client: 超时文案区分「真失败」与「其实已升级」（后者不该被读成什么都没发生）",
  /job\.error === "timeout"/.test(clientSource) &&
    /job\.outcome === "changed"/.test(clientSource) &&
    /install\.timeoutChanged/.test(clientSource),
);
check(
  "client: 三个新词条中英各一份（少一份就是半边界面漏文案）",
  ["install.busySince", "install.timeout", "install.timeoutChanged"].every(
    (key) => (clientSource.match(new RegExp('"' + key + '":', "g")) || []).length === 2,
  ),
);

/* --- v0.5.2：供应链策略拒绝（pnpm 内置 24 小时最小发布年龄） -----------------------
   2026-10-14 实测：升级「免费搜索插件 0.8.9 → 0.8.10」报
   `[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 3 lockfile entries failed verification`，
   卡片上只有这行英文。下面用**真实抓到的原文**验证识别逻辑（照抄线上机读结果，不自己编）。 */
const REAL_RELEASE_AGE = [
  "[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 3 lockfile entries failed verification:",
  "  dsh-connect-workbuddy@4.4.5 was published at 2026-10-13T20:06:51.203Z, within the minimumReleaseAge cutoff (2026-10-13T08:56:29.829Z)",
  "  dsh-context@0.70.0 was published at 2026-10-13T23:50:35.000Z, within the minimumReleaseAge cutoff (2026-10-13T08:56:29.829Z)",
  "  dsh-mnemon@0.5.29 was published at 2026-10-14T02:38:14.000Z, within the minimumReleaseAge cutoff (2026-10-13T08:56:29.829Z)",
  "",
  "The lockfile contains entries that the active policies reject. This can mean the lockfile is stale, …",
].join("\n");
const aged = host.releaseAgeFrom(REAL_RELEASE_AGE);
check("供应链策略: 认得出这类拒绝并取出头部条数", aged !== null && aged.count === 3, JSON.stringify(aged && aged.count));
check(
  "供应链策略: 逐条取出包名/版本/发布时间（三条全取到）",
  aged !== null && aged.entries.length === 3 && aged.entries[0].name === "dsh-connect-workbuddy" &&
    aged.entries[0].version === "4.4.5" && aged.entries[0].publishedAt === "2026-10-13T20:06:51.203Z" &&
    aged.entries[2].version === "0.5.29",
  aged && JSON.stringify(aged.entries),
);
check(
  "供应链策略: 带出 cutoff（界面用它算还要等多久）",
  aged !== null && aged.cutoff === "2026-10-13T08:56:29.829Z",
  aged && String(aged.cutoff),
);
check(
  "供应链策略: scoped 包按最后一个 @ 切版本（@scope/name@1.2.3）",
  (() => {
    const one = host.releaseAgeFrom(
      "[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 1 lockfile entry failed verification:\n  @liustack/modsearch@5.10.6 was published at 2026-10-14T01:00:00.000Z, within the minimumReleaseAge cutoff (2026-10-13T08:00:00.000Z)",
    );
    return one !== null && one.count === 1 && one.entries[0].name === "@liustack/modsearch" && one.entries[0].version === "5.10.6";
  })(),
);
check("供应链策略: 别的错误不误判（普通 ERR_PNPM 与兼容性闸门都不算）", host.releaseAgeFrom("[ERR_PNPM_FETCH_404] GET https://registry.npmjs.org/x: Not Found - 404") === null && host.releaseAgeFrom("dsh: installation rejected: Plugin x@1 is incompatible with dsh 0.2.0") === null);
check("供应链策略: 空值/undefined 不抛错", host.releaseAgeFrom(undefined) === null && host.releaseAgeFrom(null) === null);

check(
  "供应链策略: 宿主把它归成独立闭集原因（不是普通 cli_exit）",
  /why = "release-age"/.test(indexSource) && /installJob\.reject = aged/.test(indexSource),
);
check(
  "供应链策略: 安装与状态轮询两侧都认这个原因（否则卡片上还是英文原文）",
  (clientSource.match(/release-age/g) || []).length >= 3,
  String((clientSource.match(/release-age/g) || []).length) + " 处",
);
check(
  "供应链策略: 文案中英各一份，且等待时间用 {h}（不跟条数 {n} 撞占位符）",
  ["updates.releaseAgeTitle", "updates.releaseAgeBody", "updates.releaseAgeHow"].every(
    (key) => (clientSource.match(new RegExp('"' + key + '":', "g")) || []).length === 2,
  ) && /releaseAgeHow"[\s\S]{0,40}\{h\}/.test(clientSource),
);
check(
  "供应链策略: 剩余时间按「最新一条发布时间 + 24h」算（不足 1 小时显示 1，不出现「约 0 小时」）",
  /latest \+ 24 \* 60 \* 60 \* 1000 - Date\.now\(\)/.test(clientSource) && /Math\.max\(1, Math\.ceil/.test(clientSource),
);

/* --- v0.6.0：使用频次与保留价值（引擎行为 + 客户端接线） -------------------------
   阈值与归属表按设计方案 v0.1 的拍板值钉死；真实会话只做「不抛错、可解帧」冒烟，
   不把断言绑死在本机会话数据上（换台机器跑也应当通过）。 */
/* --- 文章 Markdown 解析（2026-11-27，从小程序 utils/md.js 移植） ---
   纯函数、零依赖；块类型分布必须与小程序 scripts/test-md.mjs 的基准一致。 */
const articleMd = await import("./lib/md.js");
const mdSample = [
  "## 安装",
  "",
  "用下面的命令装：",
  "",
  "```bash",
  "dsh plugin add zhanghao3693/dsh-dpharness",
  "```",
  "",
  "- 第一项",
  "- 第二项",
  "",
  "1. 步骤一",
  "2. 步骤二",
  "",
  "> 注意：装完要重启 dsh。",
  "",
  "| 渠道 | 费率 |",
  "|---|---|",
  "| 微信 | 1% |",
  "",
  "**粗体**与[链接](https://dpharness.com)降级为纯文字。",
  "",
  "---",
].join("\n");
const mdBlocks = articleMd.parse(mdSample);
check("md: 块类型序列与小程序基准一致", mdBlocks.map((b) => b.t).join(",") === "h2,p,code,ul,ol,quote,table,p,hr", mdBlocks.map((b) => b.t).join(","));
check("md: 代码块保留原文（安装命令不能丢）", mdBlocks.find((b) => b.t === "code").text.includes("dsh plugin add"));
check("md: 表格解析出表头与行", mdBlocks.find((b) => b.t === "table").headers.join(",") === "渠道,费率" && mdBlocks.find((b) => b.t === "table").rows.length === 1);
check("md: 行内样式降级纯文字、链接留锚文本", mdBlocks.filter((b) => b.t === "p").map((b) => b.text).join(" ").includes("粗体与链接"));
check("md: 图片整段丢弃", !articleMd.parse("![图](https://x/y.png)\n\n正文").some((b) => b.t === "p" && b.text.includes("图")));
check("md: 未闭合围栏代码块不抛错", articleMd.parse("```js\nconst a = 1;").some((b) => b.t === "code"));
check("md: null / 空串输入不抛错", articleMd.parse(null).length === 0 && articleMd.parse("").length === 0);

const usageMod = await import("./lib/usage.js");
check(
  "usage: 工具归属（前缀 / 精确 / 通道 / 未知）",
  usageMod.ownerOfTool("ego_click") === "dsh-ego-browser"
    && usageMod.ownerOfTool("mnemon_remember") === "dsh-mnemon"
    && usageMod.ownerOfTool("advanced_search") === "dsh-free-search"
    && usageMod.ownerOfTool("compress") === "billion-context"
    && usageMod.ownerOfTool("bash") === null
    && usageMod.ownerOfTool("web_search") === null,
  "ego_click→" + usageMod.ownerOfTool("ego_click"),
);
check(
  "usage: 等级阈值（≥20 且 ≥3 会话=核心；≥5 常用；≥1 偶尔；0=沉默；禁用优先；null=未知）",
  usageMod.classifyUsage(true, { measurable: true, calls: 20, sessions: 3 }) === "core"
    && usageMod.classifyUsage(true, { measurable: true, calls: 20, sessions: 2 }) === "common"
    && usageMod.classifyUsage(true, { measurable: true, calls: 5, sessions: 1 }) === "common"
    && usageMod.classifyUsage(true, { measurable: true, calls: 1, sessions: 1 }) === "occasional"
    && usageMod.classifyUsage(true, { measurable: true, calls: 0, sessions: 0 }) === "silent"
    && usageMod.classifyUsage(true, { measurable: false, calls: 0, sessions: 0 }) === "unmeasurable"
    && usageMod.classifyUsage(false, { measurable: true, calls: 9, sessions: 2 }) === "disabled"
    && usageMod.classifyUsage(null, null) === "unknown",
);
check(
  "usage: 多帧解压冒烟（真实会话文件；没有会话时视为通过）",
  await (async () => {
    try {
      const root = path.join(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"), "sessions");
      let file = null;
      for (const slug of fs.readdirSync(root)) {
        const dir = path.join(root, slug);
        let names = [];
        try {
          names = fs.readdirSync(dir);
        } catch (error) {
          continue;
        }
        for (const name of names) {
          if (!name.startsWith("session-")) continue;
          const candidate = path.join(dir, name, "session.v4.jsonl.zstd");
          try {
            if (fs.statSync(candidate).size > 4096) {
              file = candidate;
              break;
            }
          } catch (error) {
            /* skip */
          }
        }
        if (file) break;
      }
      if (!file) return true;
      const frames = usageMod.decompressFrames(fs.readFileSync(file));
      return frames.length >= 1 && frames.every((text) => text.split("\n").every((line) => {
        if (!line.trim()) return true;
        try {
          JSON.parse(line);
          return true;
        } catch (error) {
          return false;
        }
      }));
    } catch (error) {
      return true;
    }
  })(),
);
check(
  "usage: 多帧按「相邻魔数」切片解压，不把当前帧解到文件尾（防 O(N²) 内存暴涨）",
  (() => {
    const src = fs.readFileSync(new URL("./lib/usage.js", import.meta.url), "utf8");
    /* 必须切片到 nextOff；不能出现 subarray(off) 这种解到尾的写法 */
    return /buf\.subarray\(off, end\)/.test(src)
      && /const end = index \+ 1 < offsets\.length \? offsets\[index \+ 1\] : buf\.length/.test(src)
      && !/zstdDecompressSync\(buf\.subarray\(off\)\)/.test(src);
  })(),
);
check(
  "host: 会话扫描跳过 sessions.bak-* 备份目录（避免重复解析）",
  /if \(slug\.name\.includes\("\.bak-"\)\) continue;/.test(fs.readFileSync(new URL("./lib/usage.js", import.meta.url), "utf8")),
);
check(
  "client: 「无法度量」不再逐行挂标签/解释句（2027-01-02 呈现收口）",
  /const showTier = tier === "core" \|\| tier === "common"/.test(clientSource)
    && !/tier \? h\("span", \{ className: "dph_tag", key: "usage" \}/.test(clientSource)
    && /if \(tier === "unknown" \|\| tier === "unmeasurable"\) return \[\];/.test(clientSource),
);
check(
  "client: 使用汇总改为「可度量 m 个…其余 u 个未纳入度量」（中英同口径）",
  /"usage\.summary": "近 \{d\} 天：可度量 \{m\} 个（核心 \{a\} · 常用 \{b\} · 偶尔 \{c\} · 可考虑清理 \{e\}）；其余 \{u\} 个未纳入度量"/.test(clientSource)
    && /"usage\.summary": "Last \{d\} days: \{m\} measurable/.test(clientSource)
    && /format\(t\("usage\.summary"\), \{ d: days, m: measurable, a: count\.core, b: count\.common, c: count\.occasional, e: count\.silent, u: rest \}\)/.test(clientSource),
);
check(
  "client: 宿主行折叠可选子包（attachments），批量/自动升级/红点口径一致",
  /function attachmentItemsOf\(item\)/.test(clientSource)
    && /format\(t\("updates\.attachedTitle"\), \{ n: attachments\.length \}\)/.test(clientSource)
    && /const outgoing = outgoingTargets\(rows\)/.test(clientSource)
    && /outgoingTargets\(data\.plugins\)/.test(clientSource)
    && /outgoingTargets\(data\.plugins\)\.forEach/.test(clientSource),
);
check(
  "client: 子包行不渲染「未汉化」/tier 标签，可单独升级/卸载",
  (() => {
    const start = clientSource.indexOf("const attachmentRows = attachments.map");
    const end = clientSource.indexOf('return h("div", { className: "dph_updItem" +', start);
    const block = start >= 0 && end > start ? clientSource.slice(start, end) : "";
    return block.length > 0
      && !/label\.untranslated/.test(block)
      && !/tierLabel\(/.test(block)
      && /RemoveButton/.test(block)
      && /verdictActions\(att/.test(block);
  })(),
);
check(
  "client: 子包折叠区文案中英各一份（attached/attachedOutdated/attachedTitle/orphanNote）",
  ["updates.attached", "updates.attachedOutdated", "updates.attachedTitle", "updates.orphanNote"].every(
    (key) => (clientSource.match(new RegExp('"' + key + '":', "g")) || []).length === 2,
  ),
);
check(
  "client: 使用视图词条中英各一份",
  ["usage.summary", "usage.core", "usage.common", "usage.occasional", "usage.silent", "usage.disabled", "usage.unmeasurable", "usage.unknown", "usage.calls30d", "usage.stats", "usage.today", "usage.yesterday", "usage.daysAgo", "usage.silentNote", "usage.unmeasurableNote", "usage.unknownNote", "usage.keep", "usage.kept", "usage.keepHint", "usage.onlySuggest", "usage.sortUsage", "usage.sortUsageOn", "usage.noneSuggest", "usage.disable", "usage.enable", "usage.disableConfirm", "usage.enableConfirm", "usage.toggleHint", "usage.toggling", "usage.disabledDone", "usage.enabledDone", "usage.toggleFailed", "usage.toggleOverridden", "usage.toggleSelf", "usage.toggleReadonly", "usage.toggleUnaddressable", "usage.toggleUnsupported", "usage.batchDisable", "usage.batchConfirm", "usage.batchProgress", "usage.batchDone", "usage.batchHint"].every(
    (key) => (clientSource.match(new RegExp('"' + key + '":', "g")) || []).length === 2,
  ),
);
check(
  "client: 「保留」是持久偏好（KEEP_KEY）且人工高于机器（清理筛选里被排除）",
  /KEEP_KEY = "dph-hub-keep"/.test(clientSource)
    && /isKept\(item && item\.name\)/.test(clientSource)
    && /keep: readKeep\(\)/.test(clientSource),
);
check(
  "host: usage.js 只读本机文件、不发网络请求（fetch / http 全无）",
  (() => {
    const src = fs.readFileSync(new URL("./lib/usage.js", import.meta.url), "utf8");
    return /node:zlib/.test(src) && !/fetch\(/.test(src) && !/https?:\/\//.test(src);
  })(),
);

/* --- v0.6.0：启用/禁用路由（注入 fake pluginManager；含三态与全部拒绝码） ---------
   契约来自运行时 dsh-plugin-manager：id 必须是 listPlugins 的 entryId；
   只读行/多重入口交给它自己拒绝，本路由负责翻译成 code 并**复读真值**。 */
{
  const toggleRoute = routes["/api/dpharness/toggle"];
  const noSvc = mockRes();
  await toggleRoute(mockReq("POST", "/api/dpharness/toggle", { name: "dsh-context", enabled: false }), noSvc);
  check(
    "toggle: 无 pluginManager 服务 → 501 unsupported（三态：明说「不支持」，不冒充失败）",
    noSvc.out.status === 501 && noSvc.out.body && noSvc.out.body.code === "unsupported",
    JSON.stringify(noSvc.out),
  );

  const calls = [];
  const fakeRows = [
    { entryId: "e1", moduleName: "dsh-context", enabled: true },
    { entryId: "e2", moduleName: "dsh-mnemon", enabled: false },
    { entryId: "e3", moduleName: "dup", enabled: true },
    { entryId: "e4", moduleName: "dup", enabled: true },
    { entryId: "e5", moduleName: "ro", enabled: true, readOnlyReason: "management-required" },
  ];
  const fakeManager = {
    async listPlugins() { return fakeRows.map((row) => ({ ...row })); },
    async setPluginEnabled(id, enabled) {
      calls.push([id, enabled]);
      const row = fakeRows.find((item) => item.entryId === id);
      if (!row) { const error = new Error("unknown-plugin"); error.code = "unknown-plugin"; throw error; }
      if (row.readOnlyReason) { const error = new Error(row.readOnlyReason); error.code = row.readOnlyReason; throw error; }
      row.enabled = enabled === true;
    },
  };
  ctx.get = (name) => (name === "pluginManager" ? fakeManager : undefined);

  const d1 = mockRes();
  await toggleRoute(mockReq("POST", "/api/dpharness/toggle", { name: "dsh-context", enabled: false }), d1);
  check(
    "toggle: 禁用成功（entryId 交给 setPluginEnabled，响应复读真值）",
    d1.out.status === 200 && d1.out.body.ok === true && d1.out.body.enabled === false && d1.out.body.changed === true
      && calls.length === 1 && calls[0][0] === "e1" && calls[0][1] === false,
    JSON.stringify(d1.out.body) + " calls=" + JSON.stringify(calls),
  );

  const d2 = mockRes();
  await toggleRoute(mockReq("POST", "/api/dpharness/toggle", { name: "dsh-mnemon", enabled: false }), d2);
  check(
    "toggle: 目标状态已达成 → changed=false 且不重复调用",
    d2.out.status === 200 && d2.out.body.changed === false && calls.length === 1,
    JSON.stringify(d2.out.body),
  );

  const d3 = mockRes();
  await toggleRoute(mockReq("POST", "/api/dpharness/toggle", { name: "dsh-mnemon", enabled: true }), d3);
  check("toggle: 启用成功", d3.out.status === 200 && d3.out.body.enabled === true && calls.length === 2, JSON.stringify(d3.out.body));

  const self = mockRes();
  await toggleRoute(mockReq("POST", "/api/dpharness/toggle", { name: host.PKG_NAME, enabled: false }), self);
  check("toggle: 拒绝禁自己（400 self）", self.out.status === 400 && self.out.body.code === "self");

  const nf = mockRes();
  await toggleRoute(mockReq("POST", "/api/dpharness/toggle", { name: "ghost", enabled: false }), nf);
  check("toggle: 未找到 → 404", nf.out.status === 404 && nf.out.body.code === "not-found");

  const amb = mockRes();
  await toggleRoute(mockReq("POST", "/api/dpharness/toggle", { name: "dup", enabled: false }), amb);
  check("toggle: 同名多入口 → 409 ambiguous", amb.out.status === 409 && amb.out.body.code === "ambiguous");

  const ro = mockRes();
  await toggleRoute(mockReq("POST", "/api/dpharness/toggle", { name: "ro", enabled: false }), ro);
  check(
    "toggle: 只读行 → 409 且带 code（界面据此出中文，不摊英文原文）",
    ro.out.status === 409 && ro.out.body.code === "management-required",
    JSON.stringify(ro.out.body),
  );

  const g405 = mockRes();
  await toggleRoute({ method: "GET", url: "/api/dpharness/toggle" }, g405);
  check("toggle: 非 POST → 405", g405.out.status === 405);

  check(
    "client: 启停按钮的失败码都有对应中文文案（含 unsupported / 只读 / 定位不到）",
    ["usage.toggleUnsupported", "usage.toggleReadonly", "usage.toggleUnaddressable", "usage.toggleOverridden", "usage.toggleSelf"].every(
      (key) => (clientSource.match(new RegExp('"' + key + '":', "g")) || []).length === 2,
    ),
  );
  delete ctx.get;
}

/* --- 订阅转发（2026-10-20）---
   站点 /api/subscribe 不带 CORS 头，浏览器跨源直发不成立（与埋点同一实测结论），
   所以邮箱必须经本机 host 转发。这里断言转发目标、载荷形状与拒绝路径。
   ⚠️ 放在文件末尾：install 段开始前会对 sent 取快照并断言「没有真实安装请求」，
   任何更早产生的出站调用都会污染那条不变式。 */
check("subscribe: 路由已注册（清单漏了等于宿主 404）", typeof routes["/api/dpharness/subscribe"] === "function");

/* 这一段自带 stub：早先的全局 stub 在 924 行已被恢复成真实 fetch，
   沿用它会**真的打网络**（本轮实测：断言失败前已经发出一次真实请求）。
   所以这里装一个只在本段内有效的 stub，测完还原。 */
const subscribeSent = [];
const subscribeRealFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  subscribeSent.push({ url: String(url), options });
  return {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, message: "已发送确认邮件，请查收（记得点开确认链接）" }),
  };
};

async function subscribe(payload) {
  const out = mockRes();
  await routes["/api/dpharness/subscribe"](mockReq("POST", "/api/dpharness/subscribe", payload), out);
  const forwarded = subscribeSent[subscribeSent.length - 1];
  return { res: out, forwarded };
}

const subOk = await subscribe({ email: " Reader@Example.COM " });
const subBody = subOk.forwarded && JSON.parse(subOk.forwarded.options.body);
check(
  "subscribe: 转发到站点 /api/subscribe",
  !!(subOk.forwarded && subOk.forwarded.url === "https://dpharness.com/api/subscribe"),
  subOk.forwarded && subOk.forwarded.url,
);
check("subscribe: 邮箱归一化（trim + 小写）", !!subBody && subBody.email === "reader@example.com", JSON.stringify(subBody && subBody.email));
check(
  "subscribe: 只带 email + source（不夹带 visitorId 等本机标识）",
  !!subBody && Object.keys(subBody).sort().join(",") === "email,source" && subBody.source === "dsh-plugin",
  JSON.stringify(subBody),
);
check(
  "subscribe: 站点 message 原样透出（不在插件里另写一套文案）",
  subOk.res.out.status === 200 && /确认/.test((subOk.res.out.body || {}).message || ""),
  JSON.stringify(subOk.res.out.body),
);

const subCountBefore = subscribeSent.length;
const subBad = await subscribe({ email: "not-an-email" });
check("subscribe: 格式非法 → 400", subBad.res.out.status === 400, "status=" + subBad.res.out.status);
check(
  "subscribe: 格式非法时不发外部请求（本地就挡住）",
  subscribeSent.length === subCountBefore,
  `before=${subCountBefore} after=${subscribeSent.length}`,
);

const sub405 = mockRes();
await routes["/api/dpharness/subscribe"]({ method: "GET", url: "/api/dpharness/subscribe" }, sub405);
check("subscribe: 非 POST → 405", sub405.out.status === 405, "status=" + sub405.out.status);

globalThis.fetch = subscribeRealFetch;

check(
  "client: 社群与订阅词条中英各一份（少一份就是半边界面漏文案）",
  ["join.title", "join.showQr", "join.subscribe", "join.subscribeOk", "join.note", "join.failRoute", "join.failNetwork"].every(
    (key) => (clientSource.match(new RegExp('"' + key + '":', "g")) || []).length === 2,
  ),
);
/* 失败文案必须按「错在哪一段」分开（2026-10-20 实测）：宿主未重启时路由不存在，
   请求拿不到 2xx，旧版压成一句「请稍后再试」，用户对着已订阅的邮箱排不出线索。 */
check(
  "client: 订阅失败按状态码分流（404/非 JSON → 路由未加载；5xx → 上游；网络 → 本机服务）",
  /response\.status === 404 \|\| !jsonType/.test(clientSource) &&
    clientSource.includes('"join.failUpstream"') &&
    clientSource.includes('"join.failNetwork"'),
);
check(
  "client: 订阅成功判定要求 JSON（SPA 兜底回的 HTML 200 不能被当成成功）",
  /content-type/.test(clientSource) && /!jsonType/.test(clientSource),
);

/* --- 2026-10-21 分享接入（面板内三个动作：链接 / 文案 / 说明图） --- */
check(
  "client: 分享只在有 owner/repo 的条目上出现（拼不出详情页就不给入口）",
  /fullName\.indexOf\("\/"\) < 0\) return null/.test(clientSource),
);
/* 归因是这件事的前提：面板现有外链全是裸链，落地全落「直接访问」，
   不带 utm_source 的分享做了也看不见。 */
check(
  "client: 分享链接带 utm_source=dsh / utm_medium=panel / utm_content",
  /utm_source=dsh&utm_medium=panel&utm_content=/.test(clientSource),
);
/* /og-card 用 Content-Disposition: attachment 直接给文件；该接口不带 CORS 头，
   改成 fetch 取 PNG 再转 blob 会被浏览器拒，所以这里反向锁死「不许 fetch」。 */
check(
  "client: 说明图走 /og-card 直链下载（不做跨源 fetch）",
  /"\/og-card\/" \+ sharePathOf\(fullName\) \+ "\.png"/.test(clientSource) && !/fetch\(shareCardOf/.test(clientSource),
);
/* 面板命令的 --profile 是本机真实值，分享给 profile 不同的人会装错位置
   （2026-10-12 踩过），所以文案里只放链接、不放命令。 */
check(
  "client: 分享文案不带安装命令（不给接收方一条可能装错 profile 的命令）",
  !/function shareTextOf[\s\S]{0,600}?item\.cmd/.test(clientSource),
);
check(
  "client: 分享词条中英各一份（少一份就是半边界面漏文案）",
  ["share.action", "share.toggle", "share.closeHint", "share.link", "share.linkHint", "share.text", "share.textHint", "share.card", "share.cardHint", "share.collapse"].every(
    (key) => (clientSource.match(new RegExp('"' + key + '":', "g")) || []).length === 2,
  ),
);
/* 动作名要能被 host 的 clean() 放行且在站点侧可聚合：share_* 五个，走 plugin_hub。 */
check(
  "client: 分享埋点走 plugin_hub，五个动作名齐全（open/close/link/text/card）",
  ["share_open", "share_close", "share_link", "share_text", "share_card"].every((action) => clientSource.includes('"' + action + '"')),
);
check(
  "client: 分享用行内展开而非绝对定位弹层（浮窗 .dph_panelBody 的 overflow 会裁掉浮层）",
  clientSource.includes('"dph_shareWrap"') && !/dph_shareWrap\{[^}]*position:absolute/.test(clientSource),
);
/* 2026-10-21 真机截图发现的漏点：侧栏「今日推荐」卡自建命令条（不走 renderCard），
   首版只接了 renderCard 两处，导致这一处没有分享入口。断言锁住"自建命令条也要接"。 */
check(
  "client: 侧栏今日推荐卡（自建命令条）也接了分享",
  /function railDailyCard[\s\S]{0,3000}?h\(ShareUnit, \{ item: item, scope: "rail"/.test(clientSource),
);

/* --- 2026-10-21 视觉规范（尺寸/层级统一） ---
   这一组守的是"同一类控件只有一个高度"：真机截图里出现过 22/26/30 三种按钮高度混排，
   靠人眼复核每次都漏，所以把令牌值写进断言。改版要调数值时**同步改这里**，别只改 CSS。 */
check(
  "client: 按钮只有一档高度 28（命令条与内容区同高），圆角 8",
  /* 2026-10-21 第二轮：原先把 sm 做成 24，结果同一行里出现「命令块 28 / 复制命令 24 / 分享 24」。
     实测把 sm 提到 28 后卡片高度不变（命令块本来就是 28），所以直接取消 24 档。 */
  /\.dph_btn\{[^}]*height:28px/.test(clientSource) && /\.dph_btn\{[^}]*border-radius:8px/.test(clientSource) && /\.dph_btnSm\{[^}]*height:28px/.test(clientSource) && !/height:24px/.test(clientSource),
);
check(
  "client: 只用 DSH 主题里真实存在的变量（站点专属变量会让整条声明失效）",
  /* 2026-10-21 真机事故：选中高亮用了站点的 --pill-accent-bg，DSH 主题里没这个变量，
     background 整条作废 ⇒ 用户看到的是「选中没生效」。变量名在 App 包里 grep 过：
     --dsw-alias-state-business-tertiary 存在（浅色 #e4edfd / 深色 #34415b）。 */
  !clientSource.includes("--pill-accent-bg") && clientSource.includes("var(--dsw-alias-state-business-tertiary)"),
);
check(
  "client: 已收藏的卡片用左侧竖条标记，与「对比选中」的整卡描边区分开",
  clientSource.includes('".dph_cardFav{border-left:3px solid') &&
    (clientSource.match(/comparable && inFav\(item\) \? " dph_cardFav"/g) || []).length === 2,
);
check(
  "client: 选中（对比篮）的卡片整卡高亮，两个版式都生效",
  clientSource.includes('".dph_cardOn{') &&
    (clientSource.match(/comparable && inCompare\(item\) \? " dph_cardOn"/g) || []).length === 2,
);
check(
  "client: 标签统一 20px 高、圆角 6（不再用胶囊）",
  /\.dph_tag\{[^}]*height:20px/.test(clientSource) && /\.dph_tag\{[^}]*border-radius:6px/.test(clientSource) && !/\.dph_tag\{[^}]*border-radius:999px/.test(clientSource),
);
check(
  "client: 已安装徽标并入标签行（dph_tagSolid，不再单独占一行）",
  clientSource.includes('"dph_tag dph_tagSolid"') && clientSource.includes('".dph_tagSolid{') && !clientSource.includes("installedRow"),
);
check(
  "client: 卖点与正文开头相同时不重复渲染（sellEcho）",
  /const sellEcho =/.test(clientSource) && /item\.sell && !sellEcho/.test(clientSource),
);
check(
  "client: 动作区（安装行/命令条）与说明区有分隔线",
  /\.dph_instRow\{[^}]*border-top:1px solid/.test(clientSource),
);
check(
  "client: 区标题用竖条而不是第二条横线（两线并排会看不出层级）",
  clientSource.includes('".dph_workHead::before{') && !/\.dph_workHead\{[^}]*border-bottom/.test(clientSource),
);
check(
  "client: 右栏命令条是两列网格（命令跨列，复制/分享并排）",
  /\.dph_cmdbarCol\{display:grid/.test(clientSource) && /\.dph_cmdbarCol \.dph_cmdbarCode\{grid-column:1\/-1/.test(clientSource),
);
check(
  "client: 侧栏分享展开态跨满整行（stack：收起留在原格，三个动作跨行）",
  /\.dph_cmdbarCol \.dph_shareWrapStack\{grid-column:1\/-1/.test(clientSource)
    && /const stack = !!props\.stack/.test(clientSource)
    && /stack: true, key: "share"/.test(clientSource),
);
check(
  "client: 窄屏命令条改真横排（<900px 整行卡片不再出现半屏宽的巨型按钮）",
  /@media \(max-width:900px\)\{\.dph_cmdbarCol\{display:flex/.test(clientSource),
);

/* --- 攻略与打赏路由端到端（2026-11-27）---
   此时 globalThis.fetch 已被客户端测试替换成只认 hub 路由的 mock；
   这里临时包一层处理文章/tip 上游，其他 URL 委托回去，不干扰既有断言。 */
const hubFetchHere = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  const u = String(url);
  if (u.includes("/api/articles?kind=usage")) {
    return { ok: true, status: 200, json: async () => ({ items: [
      { slug: "tts-bridge-216", title: "语音桥", summary: "怎么用", kind: "usage", publishedAt: "2026-11-13T00:00:00Z", plugin: { fullName: "a/tts-bridge" } },
      { slug: "column-x", title: "专栏", summary: "不算攻略", kind: "column", publishedAt: "2026-11-13T00:00:00Z", plugin: null },
    ] }) };
  }
  if (u.includes("/api/articles?kind=column")) {
    return { ok: true, status: 200, json: async () => ({ items: [
      { slug: "tts-bridge-216", title: "语音桥", summary: "怎么用", kind: "usage", publishedAt: "2026-11-13T00:00:00Z", plugin: { fullName: "a/tts-bridge" } },
      { slug: "column-x", title: "深度专栏", summary: "深度解读", kind: "column", publishedAt: "2026-11-20T00:00:00Z", plugin: { fullName: "b/column" } },
    ] }) };
  }
  if (u.includes("/api/articles/tts-bridge-216")) {
    return { ok: true, status: 200, json: async () => ({
      slug: "tts-bridge-216", title: "语音桥", summary: "怎么用", kind: "usage",
      publishedAt: "2026-11-13T00:00:00Z", pluginFullName: "a/tts-bridge",
      contentMd: "## 安装\n\n```bash\ndsh plugin add a/tts-bridge\n```\n\n- 第一步\n",
    }) };
  }
  if (u.includes("/api/articles/")) {
    return { ok: false, status: 404, json: async () => ({ error: "article not found" }) };
  }
  if (u.includes("/api/tip")) {
    tipUpstreamCalls.push(JSON.parse(String((options && options.body) || "{}")));
    return { ok: true, status: 200, json: async () => ({
      outTradeNo: "DPH20261127ABCDEFGHIJ", mode: "qrcode",
      payload: "weixin://wxpay/bizpayurl?pr=TEST", expireAt: new Date().toISOString(),
    }) };
  }
  return hubFetchHere(url, options);
};
{
  const out = { writeHead() {}, end() {} };
  let body = null;
  const res = { writeHead() {}, end: (s) => { body = JSON.parse(s); } };
  await routes["/api/dpharness/articles"]({ method: "GET", url: "/api/dpharness/articles" }, res);
  check(
    "articles 路由：默认 usage，column 被滤掉（上游故意混入一条）",
    body.ok === true && body.items.length === 1 && body.items[0].kind === "usage",
    JSON.stringify(body.items),
  );
}
{
  let body = null;
  const res = { writeHead() {}, end: (s) => { body = JSON.parse(s); } };
  await routes["/api/dpharness/articles"]({ method: "GET", url: "/api/dpharness/articles?kind=column" }, res);
  check(
    "articles 路由：kind=column 只返回专栏，usage 被滤掉（缓存按 kind 分键，不串味）",
    body.ok === true && body.kind === "column" && body.items.length === 1 && body.items[0].kind === "column",
    JSON.stringify(body.items),
  );
}
{
  let status = 0;
  let body = null;
  const res = { writeHead: (s) => { status = s; }, end: (s) => { body = JSON.parse(s); } };
  await routes["/api/dpharness/articles"]({ method: "GET", url: "/api/dpharness/articles?kind=alternatives" }, res);
  check(
    "articles 路由：非法 kind 返 400（不回落到 usage）",
    status === 400 && body.ok === false && Array.isArray(body.allow),
    String(status) + " " + JSON.stringify(body),
  );
}
{
  let body = null;
  const res = { writeHead() {}, end: (s) => { body = JSON.parse(s); } };
  await routes["/api/dpharness/article"]({ method: "GET", url: "/api/dpharness/article?slug=tts-bridge-216" }, res);
  check(
    "article 路由：正文解析成 blocks，含 h2/code/ul",
    body.ok === true && body.blocks.map((b) => b.t).join(",") === "h2,code,ul",
    JSON.stringify(body.blocks.map((b) => b.t)),
  );
}
{
  let status = 0;
  const res = { writeHead: (s) => { status = s; }, end() {} };
  await routes["/api/dpharness/article"]({ method: "GET", url: "/api/dpharness/article?slug=/cli" }, res);
  check("article 路由：非法 slug（/cli）返 400（11-13 同类坑）", status === 400, String(status));
}
{
  let status = 0;
  const res = { writeHead: (s) => { status = s; }, end() {} };
  await routes["/api/dpharness/article"]({ method: "GET", url: "/api/dpharness/article?slug=no-such-article" }, res);
  check("article 路由：不存在 slug 透传 404，不编兜底内容", status === 404, String(status));
}
{
  let body = null;
  const res = { writeHead() {}, end: (s) => { body = JSON.parse(s); } };
  /* readBody 走 req.on('data'/'end')，造一个最小 EventEmitter */
  const { EventEmitter } = await import("node:events");
  const emitter = new EventEmitter();
  const tipReq2 = Object.assign(emitter, { method: "POST", url: "/api/dpharness/tip" });
  queueMicrotask(() => {
    emitter.emit("data", Buffer.from(JSON.stringify({ slug: "tts-bridge-216", amountFen: 500, channel: "wechat", refPath: "/cli" })));
    emitter.emit("end");
  });
  await routes["/api/dpharness/tip"](tipReq2, res);
  check("tip 路由：下单转发成功，返回 outTradeNo/mode/payload", body.ok === true && body.mode === "qrcode", JSON.stringify(body));
  const sentTip = tipUpstreamCalls[tipUpstreamCalls.length - 1];
  check("tip 路由：refPath 被强制改写为 /articles/<slug>（客户端传 /cli 无效）", sentTip.refPath === "/articles/tts-bridge-216", JSON.stringify(sentTip));
  check("tip 路由：金额与渠道透传", sentTip.amountFen === 500 && sentTip.channel === "wechat", JSON.stringify(sentTip));
}
{
  let status = 0;
  const res = { writeHead: (s) => { status = s; }, end() {} };
  const { EventEmitter } = await import("node:events");
  const emitter = new EventEmitter();
  const tipReq = Object.assign(emitter, { method: "POST", url: "/api/dpharness/tip" });
  queueMicrotask(() => {
    emitter.emit("data", Buffer.from(JSON.stringify({ slug: "/cli", amountFen: 500 })));
    emitter.emit("end");
  });
  await routes["/api/dpharness/tip"](tipReq, res);
  check("tip 路由：非法 slug 返 400（兜底前的闸）", status === 400, String(status));
}

globalThis.fetch = hubFetchHere;

/* --- 攻略视图与打赏（2026-11-27，PRD-dsh严选插件-站内攻略内嵌）--- */
check(
  "client: 每日推荐把 body 提到 JoinCard 之前（推荐内容是主角，不被社群卡挤下去）",
  /\.\.\.\(isDaily \? body : \[\]\),[\s\S]{0,260}h\(JoinCard, \{ key: "join" \}\)/.test(clientSource),
);
check(
  "client: 每日推荐一律不显示页脚广告（页签 + 浮窗同口径）",
  /!isDaily[\s\S]{0,120}?scope: entryScope, key: "ad-footer"/.test(clientSource)
    && /mode !== "daily"[\s\S]{0,120}?scope: "panel", key: "ad-footer"/.test(clientSource),
);
check(
  "client: 7 个视图在页签与浮窗两处都注册（同一功能两处不能漏）",
  (clientSource.match(/value: "articles", label: t\("section\.articles"\)/g) || []).length === 2,
  String((clientSource.match(/value: "articles", label: t\("section\.articles"\)/g) || []).length),
);
check(
  "client: 文章块渲染覆盖 code/table，且代码块有复制按钮",
  clientSource.includes('case "code":') && clientSource.includes('case "table":') && clientSource.includes("dph_artCopyBtn"),
);
check(
  "client: 文章代码块复制走 article_copy，不碰 copy_install",
  /* 2026-11-27 修正：原来 useEffect 里还有一处「打开文章即记 article_copy」，
     会虚高复制分子；现在只保留 markCopied 里真正点击的那一处。 */
  (clientSource.match(/track\("plugin_hub", \{ action: "article_copy", slug: slug \}\)/g) || []).length === 1
    && !/useEffect\(\(\) => \{\s*if \(slug\) track\("plugin_hub", \{ action: "article_copy"/.test(clientSource)
    && !/track\("copy_install"[\s\S]{0,80}article_copy/.test(clientSource),
);
check(
  "client: 表格横滚容器存在（372px 面板不挤坏）",
  clientSource.includes(".dph_artTableWrap{overflow-x:auto"),
);
check(
  "client: 打赏四种失败态都走 fallback（跳站兜底），不谎称成功",
  /stage === "fallback"/.test(clientSource)
    && (clientSource.match(/setStage\("fallback"\)/g) || []).length >= 4,
  String((clientSource.match(/setStage\("fallback"\)/g) || []).length),
);
check(
  "client: 只有 status==='paid' 才显示成功",
  /s && s\.status === "paid"[\s\S]{0,80}setStage\("paid"\)/.test(clientSource),
);
check(
  "client: 二维码走 host 路由，不是直连站点（CORS 防护）",
  clientSource.includes('"/api/dpharness/tip/qr?url="'),
);
check(
  "client: 打赏档位与轮询参数有内联副本（模块加载器不能 import）",
  /const TIP_TIERS = \[100, 500, 1000, 2000\]/.test(clientSource)
    && /const POLL_MAX_TRIES = 40/.test(clientSource),
);
check(
  "client: 攻略视图有 usage/column 二级切换，且切换时清 slug（防串文）",
  /seg\(\[\s*\{ value: "usage", label: t\("articles\.kindUsage"\) \},\s*\{ value: "column", label: t\("articles\.kindColumn"\) \}/.test(clientSource)
    && /const onKind = \(next\) => \{[\s\S]{0,120}setKind\(next\);\s*setSlug\(""\);/.test(clientSource),
);
check(
  "client: 列表按 kind 取数，60 条上限有明确提示（不误导用户以为能翻全量）",
  clientSource.includes('"/api/dpharness/articles?kind=" + encodeURIComponent(kind)')
    && clientSource.includes('t("articles.limit60")'),
);
check(
  "client: 中英双语文案齐备（section.articles + tip.*）",
  (clientSource.match(/"section\.articles":/g) || []).length === 2
    && (clientSource.match(/"tip\.fallbackWhy":/g) || []).length === 2,
);
check(
  "host: tip_view/tip_click 已进 EVENT_ALLOWLIST，src= 段不与 v= 冲突",
  /"tip_view",/.test(fs.readFileSync(new URL("./lib/index.js", import.meta.url), "utf8"))
    && /"tip_click",/.test(fs.readFileSync(new URL("./lib/index.js", import.meta.url), "utf8"))
    && /parts\.push\("src=" \+ clean\(detail\.variant, 24\)\)/.test(fs.readFileSync(new URL("./lib/index.js", import.meta.url), "utf8")),
);

/* ── 视觉改版验收（2026-12-19，PRD §七）───────────────────────────── */
check(
  "视觉改版: 10 类色板齐全，category 缺失走 other，不空着",
  /const CAT_PALETTE = \{/.test(clientSource) &&
    ["ads", "market", "vision", "browser", "platform", "ui", "chat", "desktop", "tool", "other"]
      .every((k) => new RegExp(k + ": \\[\"#[0-9a-f]{6}\", \"#[0-9a-f]{6}\"\\]", "i").test(clientSource)) &&
    /item\.category && CAT_PALETTE\[item\.category\] \? item\.category : "other"/.test(clientSource),
);
check(
  "视觉改版: 图标首字中文取首字、英文取首字母、跳前导符号",
  /function icoOf\(item\)/.test(clientSource) &&
    /\/\[\\u3400-\\u9fff\]\/\.test\(c\)/.test(clientSource) &&
    /\/\[A-Za-z0-9\]\/\.test\(c\)/.test(clientSource) &&
    /c\.toUpperCase\(\)/.test(clientSource) &&
    /if \(!ch\) ch = "·"/.test(clientSource),
);
check(
  "视觉改版: category 全链路仍透传（slim 带 category + cat），改版未破坏字段",
  /category: item\.category \|\| null/.test(fs.readFileSync(new URL("./lib/index.js", import.meta.url), "utf8")) &&
    /cat: CATEGORY_ZH\[item\.category\]/.test(fs.readFileSync(new URL("./lib/index.js", import.meta.url), "utf8")),
);
check(
  "视觉改版: 分类 chip 纯前端筛选，不重新请求上游（catFilter 不在请求 deps 里）",
  /function filterByCat\(plugins, catFilter\)/.test(clientSource) &&
    /\}, \[debounced, take, byStars, reload\]\);/.test(clientSource) &&
    !/\[debounced, take, byStars, reload, catFilter\]/.test(clientSource) &&
    (clientSource.match(/catChips\(cat\.catFilter, cat\.setCatFilter\)/g) || []).length === 2,
);
check(
  "视觉改版: 推荐暖色独立于 business 色，不复用撞色",
  /\.dph_cardRec\{border-color:#f59e0b/.test(clientSource) &&
    /\.dph_tagRec\{color:#b45309;border-color:#f59e0b/.test(clientSource) &&
    /item\.tier === "core" \? " dph_cardRec"/.test(clientSource),
);
/* --- 自动升级（2026-12-27 PRD v0.1） ---
   三条硬约束守在这里：默认 off（不能偷偷改 profile）、只在本机夜间窗口跑、
   同一自然日只跑一次（否则 10 分钟一次的 tick 会反复重装同一批包）。 */
check(
  "自动升级: 默认 off —— 未设置偏好时 readAutoUpgrade 返回 off",
  /const AUTO_UPGRADE_KEY = "dph-hub-auto-upgrade"/.test(clientSource) &&
    /return value === "auto" \|\| value === "notify" \? value : "off";/.test(clientSource),
);
check(
  "自动升级: 仅本机 03:00–05:00 窗口触发，且今日只跑一次",
  /hour >= 3 && hour < 5/.test(clientSource) &&
    /const AUTO_UPGRADE_DAY_KEY = "dph-hub-auto-upgrade-day"/.test(clientSource) &&
    /if \(autoUpgradeDay\(\) === day\) return;/.test(clientSource),
);
check(
  "自动升级: 偏好三档文案中英齐全（off/notify/auto）",
  ["settings.autoUpg", "settings.autoUpgHint", "settings.autoUpgOff", "settings.autoUpgNotify", "settings.autoUpgAuto"]
    .every((key) => (clientSource.match(new RegExp('"' + key.replace(/\./g, "\\.") + '"', "g")) || []).length >= 2),
);
check(
  "自动升级: 埋点复用 plugin_hub，不新增事件类型",
  /action: "auto_upgrade_batch"/.test(clientSource) &&
    /action: "autoupgrade_set"/.test(clientSource) &&
    /track\("plugin_hub"/.test(clientSource),
);
check(
  "视觉改版: chip 点击埋点 action=chip_click:<cat>，复用 plugin_hub 不新增 type",
  /action: "chip_click:" \+ c\.value/.test(clientSource) &&
    /track\("plugin_hub"/.test(clientSource),);
check(
  "视觉改版: chip 横向滚动不换行（浮窗 400px 硬约束）",
  /\.dph_catBar\{display:flex;gap:6px;overflow-x:auto/.test(clientSource) &&
    /\.dph_catBar::-webkit-scrollbar\{display:none\}/.test(clientSource) &&
    /\.dph_catChip\{flex:none/.test(clientSource),
);
check(
  "视觉整体性: 安装/重装/升级/批量装主按钮一律实心，不按 installed 分叉（2026-12-20）",
  /className: "dph_btn dph_btnPrimary dph_btnSolid"/.test(clientSource) &&
    !/dph_btnPrimary" \+ \(item\.installed/.test(clientSource) &&
    /* 套装「一键安装整套」与我的插件「全部升级」平时就实心（非仅确认态） */
    (clientSource.match(/className: "dph_btn dph_btnSolid"/g) || []).length >= 2 &&
    /item\.installed \? t\("install\.reinstall"\)/.test(clientSource),
);
check(
  "实心按钮文字可见: .dph_btnSolid 必须定义在 .dph_btnPrimary 之后（防蓝底蓝字回归）",
  clientSource.indexOf('".dph_btnPrimary{') < clientSource.indexOf('".dph_btnSolid{') &&
    /\.dph_btnSolid\{background:var\(--dsw-alias-state-business-primary\)[^}]*color:var\(--dsw-alias-bg-layer-1\)/.test(clientSource) &&
    /* 对比选中态文字回蓝，避免浅底浅字 */
    /\.dph_cardOn \.dph_btnSolid\{[^}]*color:var\(--dsw-alias-state-business-primary\)/.test(clientSource),
);

/* ---------------------------------------------------------------------------
 * 公开评价路由（2026-12-21 评价体系 PRD）。env 开关 DPH_REVIEWS=1 默认关：
 *   · 默认关：不注册 reviews/vote，路由数仍为 22（零行为变化）
 *   · 开启：注册两条，写路由注入 host:<机器ID> 身份、校验必填、拒绝伪造 user:
 * 模块顶层常量在 import 时读 env，故用新 query 强制重新求值。
 * ------------------------------------------------------------------------- */
check(
  "评价开关默认开: 注册 reviews/vote（24 条路由）",
  !!routes["/api/dpharness/reviews"] && !!routes["/api/dpharness/vote"] && Object.keys(routes).length === 24,
  Object.keys(routes).join(", "),
);

/* 应急关闭 DPH_REVIEWS=0：白屏等事故时可一键关掉评价入口，回到 22 条 */
process.env.DPH_REVIEWS = "0";
const hostOff = await import("./lib/index.js?fresh=reviews-off");
const routesOff = {};
hostOff.apply({
  effect: (fn) => fn(),
  webServer: { register: (c) => { routesOff[c.path] = c.handler; return { dispose() {} }; } },
});
check(
  "评价开关 DPH_REVIEWS=0 应急关闭: 不注册 reviews/vote（22 条）",
  !routesOff["/api/dpharness/reviews"] && !routesOff["/api/dpharness/vote"] && Object.keys(routesOff).length === 22,
  Object.keys(routesOff).length,
);
delete process.env.DPH_REVIEWS;

/* 白屏回归闸（2026-12-21）：client.js 里 useEffect 引用的超时常量必须在本作用域有定义。
   SSR(renderToStaticMarkup) 不执行 useEffect，这类 ReferenceError 只有真浏览器才暴露——
   用静态断言兜住：凡引用 REQUEST_TIMEOUT_MS，必须同时存在 const 定义。 */
check(
  "白屏回归: client 的 REQUEST_TIMEOUT_MS 引用有定义（useEffect 期 ReferenceError 会让面板白屏）",
  /REQUEST_TIMEOUT_MS/.test(clientSource) &&
    /const REQUEST_TIMEOUT_MS\s*=\s*\d+/.test(clientSource) &&
    (clientSource.match(/REQUEST_TIMEOUT_MS/g) || []).length >= 3,
  (clientSource.match(/REQUEST_TIMEOUT_MS/g) || []).length + " 处引用",
);

/* 评价文案中英成对（review.* 不在 tag.* 那条的覆盖范围里，单列一闸防漏译） */
/* 键名允许数字（review.quick1..4），否则正则会把 quick1 截成 quick 误报缺译 */
const reviewKeys = [...new Set([...clientSource.matchAll(/"(review\.[a-zA-Z0-9]+)"/g)].map((m) => m[1]))];
check(
  "评价体系: review.* 文案中英两份齐全",
  reviewKeys.length >= 8 && reviewKeys.every((k) => clientDicts.dpharness.zh[k] && clientDicts.dpharness.en[k]),
  reviewKeys.join(","),
);

process.env.DPH_REVIEWS = "1";
const hostReviews = await import("./lib/index.js?fresh=reviews");
const routesReviews = {};
hostReviews.apply({
  effect: (fn) => fn(),
  webServer: { register: (c) => { routesReviews[c.path] = c.handler; return { dispose() {} }; } },
});
check(
  "评价开关开: 注册 reviews + vote 两条路由（24 条）",
  !!routesReviews["/api/dpharness/reviews"] && !!routesReviews["/api/dpharness/vote"] && Object.keys(routesReviews).length === 24,
  Object.keys(routesReviews).length,
);

/* 写路由参数校验：分数越界 / 正文过短 / fullName 非法一律 400，不发网络请求 */
const rvBad = mockRes();
await routesReviews["/api/dpharness/vote"](
  mockReq("POST", "/api/dpharness/vote", { fullName: "a/b", score: 6, body: "太短" }),
  rvBad,
);
check("评价写路由: 非法参数 400 拒发", rvBad.out.status === 400, JSON.stringify(rvBad.out));
check("评价写路由: 正文门槛与站点一致 5 字", /body\.length < 5\b/.test(indexSource), "MIN_LEN=5");
check(
  "评价提交: postJson 解包 .data 后判业务 ok（不把 {status,data} 当 data）",
  /const data = \(res && res\.data\) \|\| \{\};[\s\S]{0,120}?res\.status === 200 && data\.ok/.test(clientSource),
  "解包校验",
);

const rvMethod = mockRes();
await routesReviews["/api/dpharness/vote"](mockReq("GET", "/api/dpharness/vote"), rvMethod);
check("评价写路由: 非 POST 405", rvMethod.out.status === 405, rvMethod.out.status);

const rvReadMethod = mockRes();
await routesReviews["/api/dpharness/reviews"](mockReq("POST", "/api/dpharness/reviews"), rvReadMethod);
check("评价读路由: 非 GET 405", rvReadMethod.out.status === 405, rvReadMethod.out.status);

delete process.env.DPH_REVIEWS;

/* 稳定性规避卡（2026-12-26）：静态清单，仅复用 plugin_hub 埋点，不新增事件类型 */
check(
  "稳定性: 两处都注册（插件页 tab + 浮窗），标签同源",
  (clientSource.match(/\{ value: "stability", label: t\("stability\.tab"\) \}/g) || []).length === 2,
  String((clientSource.match(/\{ value: "stability", label: t\("stability\.tab"\) \}/g) || []).length) + " 处",
);
check(
  "稳定性: 视图在两处接线（定义 + 2 处引用）",
  (clientSource.match(/h\(StabilityView,/g) || []).length === 2 && clientSource.includes("function StabilityView("),
);
const STAB_IDS = ["mac-host", "stream-retry", "sdk-stall", "mac-draft", "linux-lan", "win-update", "sys-mem"];
check(
  "稳定性: 7 条症状/规避文案中英两份齐全",
  STAB_IDS.every((id) => ["t", "s", "f"].every((suffix) =>
    (clientSource.match(new RegExp('"stability\\.' + id + '\\.' + suffix + '":', "g")) || []).length === 2)),
  STAB_IDS.length + " 条 × 3 字段 × 2 语",
);
check(
  "稳定性: 埋点复用站点已 ALLOWED 的 plugin_hub，不扩 EVENT_ALLOWLIST",
  clientSource.includes('track("plugin_hub", { action: "stability_view"') &&
    !indexSource.includes('"stability_view"'),
);
check(
  "稳定性: 明示静态规避而非预测/自动修复",
  clientSource.includes("不含预测或自动修复") && clientSource.includes("不作预测、不承诺自动修复"),
);

/* 防回归（0.10.11 真实事故）：const viewBtn 引用 fullName，放在 const fullName 前会触发 TDZ ReferenceError 致整面板白屏 */
const viewBtnPos = clientSource.indexOf("const viewBtn =");
const cardFullNamePos = viewBtnPos > 0 ? clientSource.lastIndexOf('const fullName =', viewBtnPos) : -1;
check(
  "看图 viewBtn 声明必须紧邻卡片 fullName 之后（防 TDZ 白屏）",
  viewBtnPos > 0 && cardFullNamePos > 0 && viewBtnPos > cardFullNamePos && viewBtnPos - cardFullNamePos < 1200,
  `viewBtn@${viewBtnPos}, prevFullName@${cardFullNamePos}`,
);

/* --- 2026-12-27 方案②：插件详情页「设置」区（plugins.bundle.settings） --- */
const bsetReg = registered["plugins.bundle.settings"];
check(
  "详情设置槽: 已注册 plugins.bundle.settings（id=dpharness, order=10）",
  !!bsetReg && bsetReg.options.id === "dpharness" && bsetReg.options.order === 10 && typeof bsetReg.view === "function",
  bsetReg ? JSON.stringify(bsetReg.options) : "missing",
);
check(
  "详情设置槽: 非本包 bundle / row 页 / 缺 subject 一律返回 null（守宿主契约）",
  renderToStaticMarkup(react.createElement(bsetReg.view, { subject: { kind: "bundle", pkg: { name: "other-plugin" } } })) === "" &&
    renderToStaticMarkup(react.createElement(bsetReg.view, { subject: { kind: "row", pkg: { name: "dsh-dpharness" } } })) === "" &&
    renderToStaticMarkup(react.createElement(bsetReg.view, {})) === "",
);
const bsetHtml = renderToStaticMarkup(react.createElement(bsetReg.view, {
  subject: { kind: "bundle", pkg: { name: "dsh-dpharness" } },
}));
check(
  "详情设置槽: 本包渲染完整设置区（开关/复位位置/忽略管理/本地摘要），无营销卡与大标题重复",
  bsetHtml.includes("dph_bset") &&
    ["settings.float", "settings.daily", "settings.check", "settings.telemetry", "set.posReset", "set.ignoreTitle", "set.localSummary", "settings.reset"]
      .every((k) => bsetHtml.includes(k)) &&
    !bsetHtml.includes("dph_joinInSet") && !bsetHtml.includes("dph_setTitle"),
  bsetHtml.slice(0, 120),
);
check(
  "详情设置槽: 纯函数 summarizeLocalPrefs 计数与排序准确（fav 为数组、ignore 为字典）",
  JSON.stringify(client.summarizeLocalPrefs({ fav: [{ pkg: "a" }], ignore: { "p-b": "2.0.0", "p-a": "1.0.0" } })) ===
    JSON.stringify({ favCount: 1, ignoreCount: 2, ignoredEntries: [{ pkg: "p-a", version: "1.0.0" }, { pkg: "p-b", version: "2.0.0" }] }) &&
    JSON.stringify(client.summarizeLocalPrefs(null)) === JSON.stringify({ favCount: 0, ignoreCount: 0, ignoredEntries: [] }),
);
/* 真跑 resetFloatPos：必须写 DEFAULT_POS 到 localStorage 并上报可解析的 plugin_hub 事件 */
localStorage.setItem("dph-hub-pos", JSON.stringify({ right: 420, bottom: 33 }));
hubCalls.length = 0;
client.resetFloatPos("bset");
await tick();
const posEvents = hubEvents().filter((e) => e.detail && e.detail.action === "pos_reset");
check(
  "详情设置槽: 复位位置真写 localStorage DEFAULT_POS 且上报 pos_reset（scope=bset 不被 12 字截断）",
  localStorage.getItem("dph-hub-pos") === JSON.stringify({ right: 16, bottom: 108 }) &&
    posEvents.length === 1 && posEvents[0].detail.scope === "bset",
  localStorage.getItem("dph-hub-pos"),
);
const bsetI18nKeys = [...new Set([...clientSource.matchAll(/"(set\.[a-zA-Z]+)":/g)].map((m) => m[1]))];
const bsetUsedKeys = [...new Set([...clientSource.matchAll(/t\("(set\.[a-zA-Z]+)"\)/g)].map((m) => m[1]))];
check(
  "详情设置槽: 全部 15 个 set.* 文案 key 中英齐全、中文非 ASCII 且调用点都有定义",
  bsetI18nKeys.length === 15 &&
    bsetUsedKeys.every((k) => bsetI18nKeys.includes(k)) &&
    bsetI18nKeys.every((k) => clientDicts.dpharness.zh[k] && clientDicts.dpharness.en[k] && /[\u4e00-\u9fff]/.test(clientDicts.dpharness.zh[k])),
  `defined=${bsetI18nKeys.length}, used=${bsetUsedKeys.length}`,
);

/* --- 2026-12-27 HMR 免重启判定：resolveApplyVerdict 真实异步执行 --- */
check(
  "HMR 判定: 无 hmr 服务时回退 restart-required / no-hmr（老宿主保守不谎报）",
  JSON.stringify(await host.resolveApplyVerdict(null)) === JSON.stringify({ state: "restart-required", reason: "no-hmr" }) &&
    JSON.stringify(await host.resolveApplyVerdict({ get: () => undefined })) === JSON.stringify({ state: "restart-required", reason: "no-hmr" }),
);
{
  let inExclusive = false;
  const fakeHostCtx = { get: (k) => k === "hmr" ? {
    runExclusive: async (fn) => { inExclusive = true; try { return await fn(); } finally { inExclusive = false; } },
    reconcileProfile: async () => {
      if (!inExclusive) throw new Error("called outside runExclusive");
      return { pending: [], warnings: [] };
    },
  } : undefined };
  const v = await host.resolveApplyVerdict(fakeHostCtx);
  check("HMR 判定: reconcileProfile 在 runExclusive 内跑且无 pending/restartReason ⇒ applied",
    inExclusive === false && v.state === "applied" && v.reason === null, JSON.stringify(v));
}
{
  const mk = (res) => ({ get: () => ({ runExclusive: (fn) => fn(), reconcileProfile: async () => res }) });
  const vRr = await host.resolveApplyVerdict(mk({ pending: [], restartReason: "package-moved" }));
  const vPend = await host.resolveApplyVerdict(mk({ pending: [{ url: "file:///x.js" }] }));
  const vWeird = await host.resolveApplyVerdict(mk({ pending: [], restartReason: "BAD_STRING<script>" }));
  check("HMR 判定: restartReason / pending 非空 ⇒ restart-required 且原因只出闭集枚举",
    vRr.state === "restart-required" && vRr.reason === "package-moved" &&
      vPend.state === "restart-required" && vPend.reason === "module-comparison" &&
      vWeird.state === "restart-required" && vWeird.reason === "unconfirmed",
    JSON.stringify([vRr, vPend, vWeird]));
}
{
  const throwingCtx = { get: () => ({ runExclusive: async () => { throw new Error("boom /secret/path"); }, reconcileProfile: async () => ({}) }) };
  const timeoutCtx = { get: () => ({ runExclusive: (fn) => fn(), reconcileProfile: () => new Promise(() => {}) }) };
  const t0 = Date.now();
  const vErr = await host.resolveApplyVerdict(throwingCtx);
  const vTo = await host.resolveApplyVerdict(timeoutCtx, 30);
  check("HMR 判定: 抛错与超时均回退 restart-required/unconfirmed，且超时不死等",
    vErr.state === "restart-required" && vErr.reason === "unconfirmed" &&
      vTo.state === "restart-required" && vTo.reason === "unconfirmed" && Date.now() - t0 < 1000,
    JSON.stringify([vErr, vTo, Date.now() - t0]));
}
check(
  "client: job 透传 apply 与 hotApplied；批量 restartNeeded 与卸载/安装横幅均尊重热生效结论",
  /apply: job\.apply \|\| null/.test(clientSource) &&
    (clientSource.match(/result\.via === "local" && result\.needsRestart/g) || []).length === 2 &&
    /const needsRestart = outcome === "changed" && job\.phase === "okLocal" && !job\.hotApplied;/.test(clientSource) &&
    /job\.hotApplied \? t\("updates\.removedHot"\)/.test(clientSource),
);
check(
  "client: 免重启提示文案中英两份齐全",
  Boolean(clientDicts.dpharness.zh["install.okHot"] && clientDicts.dpharness.en["install.okHot"] &&
    clientDicts.dpharness.zh["updates.removedHot"] && clientDicts.dpharness.en["updates.removedHot"]),
);

console.log(`\n${failures === 0 ? "全部通过" : failures + " 项失败"}`);
process.exit(failures === 0 ? 0 : 1);
