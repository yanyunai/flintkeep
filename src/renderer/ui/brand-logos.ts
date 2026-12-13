/**
 * 平台 / 厂商图标集（内联 SVG，随代码打包，离线可用）。
 *
 * 为什么不抓：
 * - CSP（http-util.ts 的 STATIC_HEADERS）只放行 `img-src 'self' data: blob:`，
 *   运行时去外域取图会被浏览器直接拦掉，图是空白；
 * - 离线/专网环境取不到；官方 favicon 会改版、会防盗链，图会过期。
 *
 * 怎么加平台：在 BRANDS 里加一条（key / label / color / aliases / mark），
 * 只改这一个文件。匹配不上时用名称首字 + 哈希色兜底，不会留白。
 *
 * 图形是自绘几何标记配品牌色，不是官方 logo 文件——内部识别够用，
 * 也不会因为官方改版而过期。
 */

export type Brand = {
  key: string;
  label: string;
  color: string;
  /** 命中即算该平台；按顺序匹配，长词在前 */
  aliases: string[];
  /** 20×20 视口内的白色图形 */
  mark: string;
};

const box = (color: string, mark: string): string =>
  `<svg viewBox="0 0 20 20" width="100%" height="100%" role="img" aria-hidden="true">` +
  `<rect width="20" height="20" rx="5.5" fill="${color}"/>${mark}</svg>`;

export const BRANDS: Brand[] = [
  {
    key: 'aliyun',
    label: '阿里云',
    color: '#FF6A00',
    aliases: ['阿里云', 'aliyun', 'ali', '百炼', 'bailian', '阿里'],
    // 斜向三条：阿里云的“流动”几何
    mark:
      '<path d="M6 7.6h4.4l-1.7 3.1h4.8" stroke="#fff" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<path d="M6.2 12.6h2.6" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/>',
  },
  {
    key: 'tencent',
    label: '腾讯云',
    color: '#0052D9',
    aliases: ['腾讯云', 'tencent', '腾讯', '混元', 'hunyuan', '腾讯混元'],
    // 方环 + 中心点
    mark:
      '<rect x="5.2" y="5.2" width="9.6" height="9.6" rx="2.6" stroke="#fff" stroke-width="1.7" fill="none"/>' +
      '<circle cx="10" cy="10" r="1.6" fill="#fff"/>',
  },
  {
    key: 'volcengine',
    label: '火山引擎',
    color: '#1664FF',
    aliases: ['火山引擎', 'volcengine', '火山', '豆包', 'doubao', '方舟'],
    // 三角“火焰”
    mark: '<path d="M10 5.2 15 14.6H5z" fill="#fff" opacity=".95"/>',
  },
  {
    key: 'baidu',
    label: '百度云',
    color: '#2932E1',
    aliases: ['百度云', 'baidu', 'bce', '百度智能云'],
    // 双层圆弧 = 云
    mark:
      '<path d="M6.4 13.2a2.6 2.6 0 0 1 .5-5.1 3.4 3.4 0 0 1 6.4 .9 2.3 2.3 0 0 1 .3 4.2" stroke="#fff" stroke-width="1.7" fill="none" stroke-linecap="round"/>',
  },
  {
    key: 'qianfan',
    label: '百度千帆',
    color: '#00A4FF',
    aliases: ['千帆', 'qianfan'],
    // 帆形三角 + 短桅
    mark:
      '<path d="M11.6 5.4v9.2" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/>' +
      '<path d="M11.6 6.2 7 11.6h4.6z" fill="#fff"/>',
  },
  {
    key: 'openai',
    label: 'OpenAI',
    color: '#111111',
    aliases: ['openai', 'open ai', 'chatgpt', 'gpt'],
    // 六瓣放射（简化的花形）
    mark:
      '<g stroke="#fff" stroke-width="1.5" stroke-linecap="round">' +
      '<path d="M10 5.6v4"/><path d="M10 10.4v4"/>' +
      '<path d="M6.1 7.8l3.4 2"/><path d="M10.5 10.2l3.4 2"/>' +
      '<path d="M6.1 12.2l3.4-2"/><path d="M10.5 9.8l3.4-2"/>' +
      '</g><circle cx="10" cy="10" r="1.5" fill="#fff"/>',
  },
  {
    key: 'deepseek',
    label: 'DeepSeek',
    color: '#4D6BFE',
    aliases: ['deepseek', '深度求索'],
    // 双环
    mark:
      '<circle cx="8.6" cy="10" r="2.6" stroke="#fff" stroke-width="1.6" fill="none"/>' +
      '<circle cx="12.4" cy="10" r="2.6" stroke="#fff" stroke-width="1.6" fill="none"/>',
  },
  {
    key: 'aws',
    label: 'AWS',
    color: '#FF9900',
    aliases: ['aws', '亚马逊', 'amazon'],
    // 微笑弧 + 箭头
    mark:
      '<path d="M5.4 12.4c2.9 1.9 6.4 1.9 9.2 0" stroke="#fff" stroke-width="1.7" fill="none" stroke-linecap="round"/>' +
      '<path d="M12.9 11.6l1.9 .8-.6-1.9" stroke="#fff" stroke-width="1.5" fill="none" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  {
    key: 'azure',
    label: 'Azure',
    color: '#0078D4',
    aliases: ['azure', '微软云', 'microsoft'],
    // 折叠三角
    mark: '<path d="M7.4 5.6 12.8 5.6 6.6 14.4 5 14.4z" fill="#fff"/><path d="M9.2 9.4h4.6l1.2 5H7.6z" fill="#fff" opacity=".7"/>',
  },
  {
    key: 'gcp',
    label: '谷歌云',
    color: '#4285F4',
    aliases: ['gcp', '谷歌云', 'google cloud', 'google'],
    // 四格
    mark:
      '<rect x="5.4" y="5.4" width="4" height="4" rx="1" fill="#fff"/><rect x="10.6" y="5.4" width="4" height="4" rx="1" fill="#fff" opacity=".8"/>' +
      '<rect x="5.4" y="10.6" width="4" height="4" rx="1" fill="#fff" opacity=".8"/><rect x="10.6" y="10.6" width="4" height="4" rx="1" fill="#fff" opacity=".6"/>',
  },
  {
    key: 'cloudflare',
    label: 'Cloudflare',
    color: '#F38020',
    aliases: ['cloudflare', 'cf'],
    // 双弧云
    mark:
      '<path d="M6 13.2a2.8 2.8 0 0 1 .4-5.5 3.6 3.6 0 0 1 6.9 .4 2.4 2.4 0 0 1 .1 4.7" stroke="#fff" stroke-width="1.7" fill="none" stroke-linecap="round"/>',
  },
  {
    key: 'baota',
    label: '宝塔',
    color: '#20A53A',
    aliases: ['宝塔', 'baota', 'bt'],
    // 三层塔
    mark:
      '<path d="M10 5.4 7.2 9h5.6z" fill="#fff"/><rect x="6.6" y="10" width="6.8" height="1.7" rx=".8" fill="#fff" opacity=".85"/>' +
      '<rect x="5.8" y="12.4" width="8.4" height="1.7" rx=".8" fill="#fff" opacity=".6"/>',
  },
  {
    key: 'zhipu',
    label: '智谱',
    color: '#3859FF',
    aliases: ['智谱', 'zhipu', 'glm', 'chatglm'],
    mark: '<path d="M10 5.2 14.8 10 10 14.8 5.2 10z" fill="#fff"/>',
  },
  {
    key: 'moonshot',
    label: '月之暗面',
    color: '#1F1F1F',
    aliases: ['月之暗面', 'moonshot', 'kimi'],
    mark: '<path d="M12.6 6.2a4.6 4.6 0 1 0 0 7.6 5.6 5.6 0 0 1 0-7.6z" fill="#fff"/>',
  },
  {
    key: 'github',
    label: 'GitHub',
    color: '#24292F',
    aliases: ['github', 'gh'],
    mark:
      '<circle cx="10" cy="10" r="4.4" stroke="#fff" stroke-width="1.6" fill="none"/>' +
      '<path d="M7.6 14.6c.4-1.2 1.4-1.7 2.4-1.7s2 .5 2.4 1.7" stroke="#fff" stroke-width="1.5" fill="none" stroke-linecap="round"/>',
  },
];

/** 归一化：小写、去空白与括号内容、全角转半角不必要（中文直接比） */
function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[（(].*?[)）]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function brandOf(text: string | undefined | null): Brand | null {
  const s = normalize(String(text || ''));
  if (!s) return null;
  // 长别名优先，避免「阿里云百炼」被「阿里」抢先
  const sorted = [...BRANDS].sort((a, b) => {
    const la = Math.max(...a.aliases.map((x) => x.length));
    const lb = Math.max(...b.aliases.map((x) => x.length));
    return lb - la;
  });
  for (const b of sorted) {
    for (const a of b.aliases) {
      if (s === a || s.includes(a)) return b;
    }
  }
  return null;
}

const FALLBACK_COLORS = ['#6B7280', '#0EA5E9', '#8B5CF6', '#F59E0B', '#10B981', '#EF4444', '#6366F1', '#14B8A6'];

function hashColor(s: string): string {
  let h = 0;
  for (const ch of s) h = (h * 31 + (ch.codePointAt(0) || 0)) >>> 0;
  return FALLBACK_COLORS[h % FALLBACK_COLORS.length];
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 已识别平台返回图标；未识别但有文字返回首字徽章；空值返回 ''（不渲染） */
export function brandIconOf(text: string | undefined | null): string {
  const raw = String(text || '').trim();
  if (!raw) return '';
  const b = brandOf(raw);
  if (b) return box(b.color, b.mark);
  const first = Array.from(normalize(raw))[0] || '?';
  const ch = /[a-z]/.test(first) ? first.toUpperCase() : first;
  return box(
    hashColor(raw),
    `<text x="10" y="14.1" text-anchor="middle" font-family="-apple-system,BlinkMacSystemFont,'PingFang SC',system-ui,sans-serif" font-size="10" font-weight="700" fill="#fff">${esc(ch)}</text>`
  );
}

export function brandLabelOf(text: string | undefined | null): string {
  return brandOf(text)?.label || String(text || '');
}