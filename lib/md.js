/**
 * 站内文章 Markdown → 结构化块（2026-11-27）。
 *
 * 从 dpharness-miniapp/utils/md.js 移植，改成 ESM；解析逻辑逐字保留，
 * 因为端内单测（小程序 scripts/test-md.mjs）的块类型分布是本站已验证的基准。
 *
 * ── 为什么不用 HTML ──────────────────────────────────────────────────────
 * 站点正文里 63% 含代码块、59% 含列表、17% 含表格（2026-11-13 生产库实测）。
 * 代码块承载安装命令，必须等宽 + 可复制；表格在 400px 浮窗里必须横向滚动。
 * 故解析成 blocks，由 client.js 用 h() 逐块渲染，不走 dangerouslySetInnerHTML。
 *
 * ── 支持的语法 ────────────────────────────────────────────────────────────
 *   ## / ### / #### 标题、段落、- 无序列表、1. 有序列表、
 *   ``` 围栏代码块、> 引用、表格、--- 分隔线。
 *
 * ── 有意不做 ─────────────────────────────────────────────────────────────
 *   · 行内样式：**粗体** / `代码` / [文字](链接) 一律降级为纯文字 ——
 *     保持与小程序端一致；端内不引外链图。
 *   · 图片：![]() 整段丢弃。
 *
 * ⚠️ 纯函数、零依赖，可被 node 直接单测（见 test-local.mjs）。
 */

/** 行内降级：去标记、保留文字。链接只留锚文本。 */
export function inline(text) {
  let s = String(text || '');
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, ''); // 图片整段丢弃
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'); // 链接 → 锚文本
  s = s.replace(/`([^`]*)`/g, '$1'); // 行内代码
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1'); // 粗体
  s = s.replace(/(^|[^*])\*([^*]+)\*/g, '$1$2'); // 斜体
  s = s.replace(/~~([^~]+)~~/g, '$1');
  return s.trim();
}

/** 表格分隔行：`|---|:--:|` */
function isTableDivider(line) {
  return /^\|?[\s:-]*-[\s:|-]*\|?$/.test(line.trim()) && line.indexOf('-') >= 0;
}

function splitRow(line) {
  let t = line.trim();
  if (t.charAt(0) === '|') t = t.slice(1);
  if (t.charAt(t.length - 1) === '|') t = t.slice(0, -1);
  return t.split('|').map(inline);
}

/**
 * 解析 Markdown 为 blocks。
 * @param {string} md
 * @returns {Array<{t:string}>} 块类型：p / h2 / h3 / h4 / ul / ol / code / quote / table / hr
 */
export function parse(md) {
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let i = 0;

  // 累积型块（段落 / 列表）的缓冲
  let para = [];
  let list = null; // { t: 'ul'|'ol', items: [] }

  function flushPara() {
    if (para.length) {
      blocks.push({ t: 'p', text: para.join(' ') });
      para = [];
    }
  }
  function flushList() {
    if (list && list.items.length) {
      blocks.push({ t: list.t, items: list.items });
    }
    list = null;
  }
  function flushAll() {
    flushPara();
    flushList();
  }

  while (i < lines.length) {
    const raw = lines[i];
    const line = raw.trim();

    // 空行：结束当前累积块
    if (!line) {
      flushAll();
      i++;
      continue;
    }

    // 围栏代码块
    if (line.indexOf('```') === 0) {
      flushAll();
      const lang = line.slice(3).trim();
      const buf = [];
      i++;
      while (i < lines.length && lines[i].trim().indexOf('```') !== 0) {
        buf.push(lines[i]);
        i++;
      }
      i++; // 跳过结尾 ```
      blocks.push({ t: 'code', lang, text: buf.join('\n') });
      continue;
    }

    // 分隔线
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
      flushAll();
      blocks.push({ t: 'hr' });
      i++;
      continue;
    }

    // 标题（只到 h4：文章里最深就是 ####）
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      flushAll();
      const level = h[1].length;
      // h1 当作 h2 —— 面板已有区标题，正文再来一个 h1 层级会乱
      blocks.push({ t: level === 1 ? 'h2' : 'h' + level, text: inline(h[2]) });
      i++;
      continue;
    }

    // 表格：当前行以 | 开头且下一行是分隔行
    if (line.charAt(0) === '|' && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
      flushAll();
      const headers = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().charAt(0) === '|') {
        rows.push(splitRow(lines[i]));
        i++;
      }
      blocks.push({ t: 'table', headers, rows });
      continue;
    }

    // 引用
    if (line.charAt(0) === '>') {
      flushAll();
      const quote = [];
      while (i < lines.length && lines[i].trim().charAt(0) === '>') {
        quote.push(inline(lines[i].trim().replace(/^>\s?/, '')));
        i++;
      }
      blocks.push({ t: 'quote', text: quote.join(' ') });
      continue;
    }

    // 无序列表
    const ul = /^[-*+]\s+(.*)$/.exec(line);
    if (ul) {
      flushPara();
      if (!list || list.t !== 'ul') {
        flushList();
        list = { t: 'ul', items: [] };
      }
      list.items.push(inline(ul[1]));
      i++;
      continue;
    }

    // 有序列表
    const ol = /^\d+[.)]\s+(.*)$/.exec(line);
    if (ol) {
      flushPara();
      if (!list || list.t !== 'ol') {
        flushList();
        list = { t: 'ol', items: [] };
      }
      list.items.push(inline(ol[1]));
      i++;
      continue;
    }

    // 普通段落行
    flushList();
    para.push(inline(line));
    i++;
  }

  flushAll();
  return blocks;
}
