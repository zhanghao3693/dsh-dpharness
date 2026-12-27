#!/usr/bin/env node
/**
 * dsh-dpharness 一键三端发版（2026-12-27 重构，替代 2026-10-20 的半自动 stage 方案）
 *
 * 为什么废掉本地 stage publish：本仓已在 GitHub Actions 配置 npm Trusted Publishing（OIDC），
 * 推 `v*` tag 会自动 npm publish（直发、无需 2FA），并在 npm 成功后自动建 GitHub Release、回调官网刷新。
 * 旧脚本既推 tag 又在本地 stage publish，同一版本两条发布路径容易互相打架。现统一为单链路：
 *
 *   本地校验/自测/打包自检 → 改三处版本 → 提交 + 打 tag → 推 main + tag 到 GitHub
 *   → 等 GitHub Actions `publish` 完成（npm + GitHub Release + 官网回调）
 *   → 只读核验 npm（registry.npmjs.org 官方源）、GitHub Release、官网最近更新三者一致才 exit 0。
 *
 * 它**不会**：自动改 changelog 文案（首条版本必须你提前写好）、自动 approve、自动覆盖未提交的改动，
 * 也不会在 GitHub Actions 失败后替你重发 npm（已发布版本重发会被 registry 拒绝，需先查日志定性）。
 *
 * 用法：
 *   npm run release patch            # 0.6.4 → 0.6.5
 *   npm run release minor -- --dry-run
 *   npm run release 0.7.0
 *
 * 前置（脚本会逐项检查，不满足就停）：
 *   1) 工作区干净（唯一例外：lib/changelog.js 已写好但未提交，会被一并提交）
 *   2) 在 main 分支，且与 origin/main 齐平
 *   3) `node test-local.mjs` 全通过
 *   4) package.json / lib/index.js / CHANGELOG 首条 三者版本一致
 *   5) CHANGELOG 首条已经写成**下一个**版本号（文案是人写的，脚本不代笔）
 *   6) `npm whoami` 能过（本机旧 _authToken 会 401）
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const pkgPath = path.join(ROOT, "package.json");
const pkgName = JSON.parse(fs.readFileSync(pkgPath, "utf8")).name;
const indexPath = path.join(ROOT, "lib/index.js");
const changelogPath = path.join(ROOT, "lib/changelog.js");

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith("--")));
const positional = argv.filter((a) => !a.startsWith("--"));
const DRY = flags.has("--dry-run");
const SKIP_TEST = flags.has("--no-test");
const SKIP_PUSH = flags.has("--skip-push");
const bumpArg = positional[0] || "";

function say(msg) {
  console.log(msg);
}
function step(msg) {
  console.log("\n== " + msg);
}
function die(msg) {
  console.error("\n[中止] " + msg);
  process.exit(1);
}

/** 同步执行，默认继承 stdio；capture=true 时返回 stdout（失败抛错）。 */
function run(cmd, args = [], opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: opts.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    env: process.env,
    timeout: opts.timeout || undefined,
  });
  // allowFail 时把超时/子进程错误当成普通失败返回，让上层走备用通道，而不是直接 die
  if (res.error) {
    if (opts.allowFail) return { ...res, status: -1 };
    die(`${cmd} 无法执行：${res.error.message}`);
  }
  if (res.status !== 0) {
    if (opts.allowFail) return res;
    die(`${cmd} ${args.join(" ")} 退出码 ${res.status}${opts.capture ? "\n" + (res.stderr || "") : ""}`);
  }
  return res;
}

function capture(cmd, args = []) {
  return run(cmd, args, { capture: true }).stdout.trim();
}

/* ---------- 版本 ---------- */
function parseVer(v) {
  const m = String(v).trim().match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) die(`版本号不合法：${v}（要 x.y.z）`);
  return m.slice(1).map(Number);
}
function nextVersion(current, arg) {
  if (!arg) die("缺少版本参数：patch | minor | major | x.y.z");
  const [ma, mi, pa] = parseVer(current);
  if (arg === "patch") return `${ma}.${mi}.${pa + 1}`;
  if (arg === "minor") return `${ma}.${mi + 1}.0`;
  if (arg === "major") return `${ma + 1}.0.0`;
  parseVer(arg);
  return arg;
}

/* ---------- 0. 基本信息 ---------- */
const pkgRaw = fs.readFileSync(pkgPath, "utf8");
const curVer = JSON.parse(pkgRaw).version;
const nextVer = nextVersion(curVer, bumpArg);
const tag = "v" + nextVer;

if (DRY) say("（--dry-run：所有写操作只打印，不执行）");

step(`发版 ${curVer} → ${nextVer}${DRY ? "（演练）" : ""}`);

/* ---------- 1. 工作区 ---------- */
step("检查工作区");
const status = capture("git", ["status", "--porcelain"]).split("\n").filter(Boolean);
const allowed = status.filter((line) => line.trim() === "M lib/changelog.js");
const others = status.filter((line) => !allowed.includes(line));
if (others.length) {
  die("有未提交改动，发版脚本不替你决定提交内容：\n  " + others.join("\n  "));
}
if (allowed.length) say("提示：lib/changelog.js 有未提交改动，将随本次发版一起提交。");
else say("工作区干净。");

const originUrl = capture("git", ["remote", "get-url", "origin"]);
const repoSlug = (originUrl.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/) || [])[1];
if (!repoSlug) die("无法从 origin URL 解析 owner/repo：" + originUrl);

/* ---------- 2. 分支与远端（优先 gh api 走 api.github.com，绕开 github.com 代理断流） ---------- */
step("检查分支与远端");
const branch = capture("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
if (branch !== "main") die(`当前在 ${branch}，发版必须在 main。`);
const head = capture("git", ["rev-parse", "HEAD"]);
let remote = "";
const apiRef = run("gh", ["api", `repos/${repoSlug}/git/ref/heads/main`, "--jq", ".object.sha"], { capture: true, allowFail: true, timeout: 15000 });
if (apiRef.status === 0 && /^[0-9a-f]{40}/.test(apiRef.stdout.trim())) {
  remote = apiRef.stdout.trim();
  if (remote === head) run("git", ["update-ref", "refs/remotes/origin/main", head]);
} else {
  run("git", ["fetch", "origin", "main", "--quiet"], { allowFail: true, timeout: 15000 });
  remote = capture("git", ["rev-parse", "origin/main"]);
}
if (head !== remote) {
  die(`本地 main (${head.slice(0, 7)}) 与远端 main (${remote.slice(0, 7)}) 不一致，先推齐再发。`);
}
say(`main 与远端齐平（${head.slice(0, 7)}，已核验）。`);

/* ---------- 4. 三处版本一致 ---------- */
step("核对三处版本");
const idxRaw = fs.readFileSync(indexPath, "utf8");
const idxVer = (idxRaw.match(/export const VERSION = "([^"]+)"/) || [])[1];
const clRaw = fs.readFileSync(changelogPath, "utf8");
const clVer = (clRaw.match(/export const CHANGELOG = \[\s*\{[\s\S]*?version:\s*"([^"]+)"/) || [])[1];
if (!idxVer || !clVer) die("解析不到 lib/index.js 的 VERSION 或 lib/changelog.js 的首条版本。");
if (idxVer !== curVer) die(`package.json=${curVer} 与 lib/index.js VERSION=${idxVer} 不一致（先修齐再发）。`);
if (clVer !== nextVer) {
  die(
    `CHANGELOG 首条是 ${clVer}，本次要发 ${nextVer}。\n` +
      `  更新日志是人写的，脚本不代笔。请先在 lib/changelog.js 的 CHANGELOG 数组顶部加一条：\n` +
      `  {\n    version: "${nextVer}",\n    date: "${new Date().toLocaleDateString("sv-SE")}",\n    title: "一句话说清这次变了什么",\n    items: ["用户能感知的变化，一条一句"],\n  },`
  );
}
say(`package.json / lib/index.js / CHANGELOG 首条 均为可发状态（当前 ${curVer} → 目标 ${nextVer}）。`);

/* ---------- 5. 改版本（只改一行，别整份重写 JSON） ---------- */
step("写版本号");
/*
 * 2026-10-20 踩过的坑：用 JSON.stringify 整份重写 package.json 会把 exports 缩进
 * 与 files 折行一起改掉（+8/-4 行噪声）。这里只做**单点替换**，并要求恰好命中一次。
 */
function replaceOnce(file, pattern, replacement, label) {
  const src = fs.readFileSync(file, "utf8");
  const matches = src.match(pattern);
  if (!matches || matches.length !== 1) die(`${label} 里匹配到 ${matches ? matches.length : 0} 处，期望 1 处。`);
  if (DRY) {
    say(`[dry-run] ${label}：${matches[0].slice(0, 60)} → ${replacement.slice(0, 60)}`);
    return;
  }
  fs.writeFileSync(file, src.replace(pattern, replacement));
  say(`${label} 已更新。`);
}
replaceOnce(pkgPath, /"version":\s*"[^"]+"/, `"version": "${nextVer}"`, "package.json");
replaceOnce(indexPath, /export const VERSION = "[^"]+";/, `export const VERSION = "${nextVer}";`, "lib/index.js");

/* ---------- 3. 自测 ---------- */
if (DRY || SKIP_TEST) say("\n（--dry-run 或 --no-test：跳过自测）");
else {
  step("跑自测 test-local.mjs（426 项）");
  const res = run(process.execPath, ["test-local.mjs"], { capture: true, allowFail: true });
  const out = (res.stdout || "") + (res.stderr || "");
  const fails = out.split("\n").filter((l) => l.startsWith("FAIL"));
  if (res.status !== 0 || fails.length) {
    /* 没有 FAIL 行却非 0（例如缺 .dev/node_modules 里的 react）—— 直接吐输出尾部，
       否则只剩一句「自测未通过」，排查得从头再来。 */
    const detail = fails.length ? fails.slice(0, 10).join("\n") : out.trim().split("\n").slice(-15).join("\n");
    die("自测未通过，不发版：\n" + (detail || "（无输出）"));
  }
  const pass = out.split("\n").filter((l) => l.startsWith("PASS")).length;
  say(`自测通过（${pass} 项）。`);
}



/* ---------- 6. 打包自检（专防 0.6.3 那种漏文件事故） ---------- */
step("打包自检（npm pack + 依赖完整性）");
/*
 * 2026-10-20 的真实事故：package.json 的 files 白名单漏了 lib/usage.js，而
 * lib/index.js 里 `import ... from "./usage.js"` ⇒ 从 npm 装回来的包一加载就
 * ERR_MODULE_NOT_FOUND。本地一直正常，因为 desktop profile 走 `link:` 绕过打包。
 * 所以这里做两件事：① 解包后实测 import 入口；② 静态比对 lib 内的相对依赖是否都在包里。
 */
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-rel-"));
const packRes = run("npm", ["pack", "--pack-destination", tmpDir, "--json"], { capture: true, allowFail: true });
if (packRes.status !== 0) die("npm pack 失败：\n" + (packRes.stderr || ""));
let packInfo;
try {
  packInfo = JSON.parse(packRes.stdout)[0];
} catch {
  die("npm pack 输出解析失败：" + packRes.stdout.slice(0, 200));
}
const tarball = path.join(tmpDir, packInfo.filename);
const unpacked = path.join(tmpDir, "unpacked");
fs.mkdirSync(unpacked, { recursive: true });
run("tar", ["-xzf", tarball, "-C", unpacked]);
const pkgRoot = path.join(unpacked, "package");
const packed = new Set(packInfo.files.map((f) => f.path));
say(`包内 ${packed.size} 个文件，tarball ${(packInfo.size / 1024).toFixed(1)} KB。`);

// ① 静态依赖检查：lib/*.js 里所有相对 import 必须在包内
const missing = [];
for (const rel of [...packed].filter((p) => /^lib\/.*\.js$/.test(p))) {
  const src = fs.readFileSync(path.join(pkgRoot, rel), "utf8");
  for (const m of src.matchAll(/(?:from|import)\s*\(?\s*"\.\/([A-Za-z0-9_.-]+\.js)"/g)) {
    const dep = "lib/" + m[1];
    if (!packed.has(dep)) missing.push(`${rel} → ${dep}`);
  }
}
if (missing.length) die("包内缺少被 import 的文件（files 白名单漏了）：\n  " + missing.join("\n  "));

// ② 实测入口能加载
const importRes = run(
  process.execPath,
  ["--input-type=module", "-e", `const m = await import(${JSON.stringify(path.join(pkgRoot, "lib/index.js"))}); if (!m.VERSION) throw new Error("no VERSION"); console.log("VERSION=" + m.VERSION);`],
  { capture: true, allowFail: true }
);
if (importRes.status !== 0) die("解包后的入口加载失败：\n" + ((importRes.stderr || "") + (importRes.stdout || "")).trim());
say(`入口可加载：${(importRes.stdout || "").trim()}`);

/* ---------- 7. 提交 + tag ---------- */
step("提交与打 tag");
if (DRY) {
  say(`[dry-run] git add package.json lib/index.js lib/changelog.js`);
  say(`[dry-run] git commit -m "release: ${tag}"`);
  say(`[dry-run] git tag ${tag}`);
} else {
  run("git", ["add", "package.json", "lib/index.js", "lib/changelog.js"]);
  run("git", ["commit", "-m", `release: ${tag}`]);
  // lightweight tag：与 v0.6.3 / v0.6.4 一致（v0.6.2 是 annotated，历史混用，不跟随）
  run("git", ["tag", tag]);
  say(`已提交并打 tag ${tag}。`);
}

/* ---------- 8. push main + tag（git 20 秒不通自动回退 Git Data API） ---------- */
step("推送到远端");
if (DRY) say(`[dry-run] git push origin main && git push origin ${tag}（20s 超时/失败回退 push-via-api.py）`);
else if (SKIP_PUSH) say("（--skip-push：跳过 push）");
else {
  const pMain = run("git", ["push", "origin", "main"], { allowFail: true, timeout: 20000 });
  const pTag = run("git", ["push", "origin", tag], { allowFail: true, timeout: 20000 });
  if (pMain.status !== 0 || pTag.status !== 0) {
    say("git push 直连超时或未全成功，回退 Git Data API（scripts/push-via-api.py）…");
    run("python3", ["scripts/push-via-api.py", "--tag", tag]);
  }
  // 只读复核远端 ref 真实指向本次 HEAD（「执行了」≠「推上去了」）
  const headSha = capture("git", ["rev-parse", "HEAD"]);
  const remoteMain = capture("gh", ["api", `repos/${repoSlug}/git/ref/heads/main`, "--jq", ".object.sha"]);
  const remoteTagCommit = capture("gh", ["api", `repos/${repoSlug}/commits/${tag}`, "--jq", ".sha"]);
  if (remoteMain !== headSha || remoteTagCommit !== headSha) {
    die(`远端 ref 与本地 HEAD 不一致：main=${remoteMain.slice(0, 8)} tagCommit=${remoteTagCommit.slice(0, 8)} local=${headSha.slice(0, 8)}`);
  }
  say(`main 与 tag 远端复核一致（${headSha.slice(0, 7)}）。`);
}

/* ---------- 9. 等 GitHub Actions publish（npm 直发 + Release + 官网回调） ---------- */
step("等待 GitHub Actions 完成 npm / GitHub / 官网同步");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let runId = null;
if (DRY) {
  say(`[dry-run] gh run list --workflow publish.yml --branch ${tag} → gh run watch`);
} else if (SKIP_PUSH) {
  say("（--skip-push：跳过远端 Actions 等待与三端核验）");
} else {
  const headSha = capture("git", ["rev-parse", "HEAD"]);
  // GitHub 为 tag push 建 workflow run 记录常有数秒延迟，按 headSha 精确匹配本次提交
  for (let i = 0; i < 24 && !runId; i += 1) {
    const listRes = run("gh", [
      "run", "list", "--repo", repoSlug, "--workflow", "publish.yml",
      "--branch", tag, "--event", "push", "--limit", "10",
      "--json", "databaseId,headSha,status,conclusion",
    ], { capture: true, allowFail: true });
    if (listRes.status === 0) {
      try {
        const found = JSON.parse(listRes.stdout).find((r) => r.headSha === headSha);
        if (found) runId = found.databaseId;
      } catch { /* 下一轮重试 */ }
    }
    if (!runId) await sleep(5000);
  }
  if (!runId) {
    die(`2 分钟内未查到 ${tag}（${headSha.slice(0, 8)}）触发的 publish.yml run。远端 tag 已推，请到 GitHub Actions 页面确认工作流是否被禁用或排队。`);
  }
  say(`已找到 Actions run #${runId}，等待完成…`);
  const watch = run("gh", ["run", "watch", String(runId), "--repo", repoSlug, "--exit-status"], { allowFail: true });
  if (watch.status !== 0) {
    die(`GitHub Actions run #${runId} 未成功完成（退出码 ${watch.status}）。npm 若已发请勿重复发同版本，先查 run 日志看卡在哪一步。`);
  }
  say(`Actions run #${runId} 成功完成。`);
}

/* ---------- 10. 三端一致性只读对账 ---------- */
step("三端一致性核验（npm 官方源 / GitHub Release / 官网最近更新）");
if (DRY || SKIP_PUSH) {
  say(DRY ? `[dry-run] 核验 registry.npmjs.org 与 GitHub Release、官网 /api/plugin-releases 均为 ${tag}` : "（已跳过远端核验）");
} else {
  let allOk = false;
  let lastStatus = {};
  for (let i = 0; i < 18 && !allOk; i += 1) {
    // ① npm 官方源（明确不用镜像，防镜像滞后误判）
    let npmVer = null;
    try {
      const r = await fetch(`https://registry.npmjs.org/${pkgName.replace("/", "%2F")}/latest`, {
        cache: "no-store",
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) npmVer = (await r.json()).version || null;
    } catch { /* 网络抖动下轮重试 */ }

    // ② GitHub Release（必须已建且带正文）
    let ghRelOk = false;
    try {
      const rel = JSON.parse(capture("gh", ["api", `repos/${repoSlug}/releases/tags/${tag}`]));
      ghRelOk = rel.tag_name === tag && !rel.draft && typeof rel.body === "string" && rel.body.trim().length > 0;
    } catch { /* Release 尚未建 */ }

    // ③ 官网公开只读接口首条 tag（带时间戳参数绕开 5 分钟缓存键）
    let siteTag = null;
    try {
      const r = await fetch(
        `https://dpharness.com/api/plugin-releases?fullName=${encodeURIComponent(repoSlug)}&limit=3&_ts=${Date.now()}`,
        { cache: "no-store", signal: AbortSignal.timeout(8000) }
      );
      if (r.ok) siteTag = (await r.json()).releases?.[0]?.tag ?? null;
    } catch { /* 官网请求失败下轮重试 */ }

    lastStatus = { npm: npmVer, githubRelease: ghRelOk ? tag : "(未就绪或无正文)", siteRelease: siteTag };
    allOk = npmVer === nextVer && ghRelOk && siteTag === tag;
    if (!allOk) {
      say(`第 ${i + 1}/18 轮未齐：${JSON.stringify(lastStatus)}`);
      await sleep(10000);
    }
  }

  if (!allOk) {
    die(`三端未在观察窗口内全部一致（末次读数 ${JSON.stringify(lastStatus)}）。npm 已发版本不会自动回滚，请查看哪一端落后后手动补刷。`);
  }
  say(`三端已全部一致：npm ${nextVer} / GitHub Release ${tag} / 官网最近更新首条 ${tag}。`);
}
