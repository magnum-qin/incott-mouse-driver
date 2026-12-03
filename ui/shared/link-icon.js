/**
 * 连接方式的图标：一根插头 = 有线，一圈电波 = 无线（走接收器）。
 *
 * 2026-11-27 之前这里是一段文字——无线显示「8K」、有线显示「有线」。用户说「既不能体现是有线 / 无线，
 * 也不能体现出回报率」（回报率在读数屏里本来就有），建议状态里用图标表示有线 / 无线。
 * 图形跟着 .ico 的画法走（style.css）：20×20 的画布、只描边、圆头，粗细和颜色由样式表定，这里只给形状。
 * 标题栏、读数屏、托盘浮层三处共用。
 */

const VIEW_BOX = '0 0 20 20';
const SVG_NS = 'http://www.w3.org/2000/svg';

/** 电波：两道同心弧线 + 底下一个点 */
const WIRELESS = [
  { tag: 'path', attrs: { d: 'M6.7 12.2a4.6 4.6 0 0 1 6.6 0M3.8 9.2a8.7 8.7 0 0 1 12.4 0' } },
  { tag: 'circle', attrs: { cx: 10, cy: 15.4, r: 1.25, fill: 'currentColor', stroke: 'none' } },
];
/** 插头：两个插脚、插头体、下面一小截线。插头体比两脚宽出一截，小尺寸下才像插头而不是叉子 */
const WIRED = [
  { tag: 'path', attrs: { d: 'M7.4 7.6V3.9M12.6 7.6V3.9M4.9 7.6h10.2v2.4a5.1 5.1 0 0 1-10.2 0zM10 18.2v-3.1' } },
];

/** 把图标画进一个现成的 <svg> 里：wireless 为真画电波，否则画插头 */
function drawLinkIcon(svg, { wireless }) {
  svg.setAttribute('viewBox', VIEW_BOX);
  const frag = document.createDocumentFragment();
  for (const { tag, attrs } of wireless ? WIRELESS : WIRED) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    frag.appendChild(node);
  }
  svg.replaceChildren(frag);
}

/**
 * 悬停提示里怎么说：t 是取文案的函数（i18n.t）。无线时带上接收器的类型——
 * 「是不是 8K 接收器」决定了高回报率能不能选，原来文字里的「8K」说的就是它，换成图标后放到提示里
 */
function linkTitle(t, { wireless, is8K }) {
  if (!wireless) return t('linkWiredTitle');
  return is8K ? `${t('linkWireless')} · ${t('link8kReceiver')}` : t('linkWireless');
}

export { VIEW_BOX, WIRELESS, WIRED, drawLinkIcon, linkTitle };
