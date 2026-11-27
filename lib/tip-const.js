/**
 * 打赏档位常量 —— 从站点 lib/tip-const.ts 逐字复制（2026-11-27）。
 *
 * ⚠️ 单一真源在站点：app/…/lib/tip-const.ts。本文件是独立 npm 包的副本，
 *    不能 import 站点代码。改档位必须两端同改，否则端内按钮会点了被服务端拒绝。
 *
 * 服务端仍会重校上下限（lib/tip.ts 的 isValidTipAmount），本文件只用于渲染。
 */

/** 预设档位（单位：分）。站点 2026-11-04 起从 ¥5 起改为 ¥1 起。 */
export const TIP_TIERS = [100, 500, 1000, 2000];

/** 自定义金额下限 ¥1 */
export const TIP_MIN_FEN = 100;

/** 自定义金额上限 ¥200：防误付 */
export const TIP_MAX_FEN = 20000;

/** 留言长度上限（字符，永不公开展示） */
export const TIP_NOTE_MAX = 40;

/** 订单有效期（分钟） */
export const TIP_EXPIRE_MIN = 30;

/** 轮询参数（抄 components/TipBox.tsx:30-31，约 120s 上限） */
export const POLL_INTERVAL_MS = 3000;
export const POLL_MAX_TRIES = 40;
