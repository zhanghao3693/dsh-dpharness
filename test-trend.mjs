/**
 * 插件状态轨迹标签断言（2026-12-18 · 跨端 PRD）。
 * 守四条：
 *   ① host 代理路由只读、缓存 5 分钟、非法 fullName 不发出站请求；
 *   ② client 标签只在 picks/panel 主视图挂载（避免多视图叠加请求）；
 *   ③ 涨红跌绿（中国习惯），不做独立浮窗、不塞图表库；
 *   ④ 埋点 type 直接等于站点白名单 plugin_trend_view（buildTrackPayload 不映射 type）。
 *
 * 用法：node test-trend.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const index = read("./lib/index.js");
const client = read("./lib/client.js");

let pass = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log("  ✓", name); }
  else throw new Error("✗ " + name);
}

console.log("— host 代理路由 —");
ok("注册 /api/dpharness/trend", /registerRoute\(ctx, "\/api\/dpharness\/trend"/.test(index));
ok("只接受 GET", /registerRoute\(ctx, "\/api\/dpharness\/trend"[\s\S]{0,120}req\.method !== "GET"/.test(index));
ok("上游为站点公开只读接口", /TREND_UPSTREAM = `\$\{SITE\}\/api\/plugin\/trend`/.test(index));
ok("5 分钟缓存", /TREND_TTL_MS = 5 \* 60 \* 1000/.test(index));
ok("非法 fullName 不发出站请求", /if \(!\/\^\[\\w\.-\]\+\\\/\[\\w\.-\]\+\$\/\.test\(fullName\)\) return null;/.test(index));
ok("上游失败返回 null（不伪装成无增长）", /async function fetchTrend[\s\S]{0,1200}return null;/.test(index));

console.log("— 卡片信息行标签 —");
ok("TrendBadge 组件存在", /function TrendBadge\(props\)/.test(client));
ok("只在 picks/panel 挂载", /scope === "picks" \|\| scope === "panel"[\s\S]{0,120}h\(TrendBadge/.test(client));
ok("挂在 dph_cardTop 信息行内", /dph_cardTop[\s\S]{0,600}h\(TrendBadge/.test(client));
ok("模块级缓存 + inflight 合并", /trendBadgeCache = Object\.create\(null\)/.test(client) && /trendBadgeInflight = Object\.create\(null\)/.test(client));
ok("涨红跌绿", /dph_trendUp\{color:#e64340\}/.test(client) && /dph_trendDown\{color:#16a05d\}/.test(client));
ok("无图表库/canvas", !/canvas|<svg/.test(client.slice(client.indexOf("function TrendBadge"), client.indexOf("function renderCard"))));
ok("旧 host 未注册时静默不渲染", /\.catch\(\(\) => \{ \/\* 旧 host/.test(client));

console.log("— 埋点 —");
ok("EVENT_ALLOWLIST 含 plugin_trend_view", /"plugin_trend_view",/.test(index));
ok("client 用白名单 type 上报", /track\("plugin_trend_view", \{ action: "view", value: "dsh_plugin", pkg: fullName \}\)/.test(client));
ok("隐私：只传 fullName 不传搜索词", !/track\("plugin_trend_view"[^)]*keyword/.test(client));

console.log(`\n结果：${pass} 条断言通过`);
