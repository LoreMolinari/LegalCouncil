/**
 * Worker code (a string, spliced into DOCX_WORKER_SOURCE) that decides whether a reader may miss
 * text: it is tiny, or its colour is close to what is behind it. White text on a dark cell is
 * normal, so colours are compared and white alone is no reason.
 *
 * MIN_POINTS: 6 pt is about the smallest print people are asked to read. Below 4 pt text looks like
 * a line or a speck, and documents use such sizes only for empty spacer paragraphs.
 * MIN_CONTRAST is a WCAG contrast ratio (1 is no difference, 21 is black on white). On a white page
 * 1.25 is a grey of about E4E4E4: near-white text is below it, light grey watermarks are above.
 *
 * Colours are [red, green, blue]. A value is undefined when it is not set, and null when it is set
 * to automatic or to no fill. Theme colours are read from the value Word stores next to them, but
 * white and black are taken from the theme name, because the name wins over the stored value.
 *
 * Expects the helpers of docx-worker-source.ts in scope.
 */
export const DOCX_APPEARANCE_SOURCE = String.raw`
const MIN_POINTS = 4;
const MIN_CONTRAST = 1.25;
const WHITE = [255, 255, 255];
const BLACK = [0, 0, 0];
const THEME_COLORS = new Map([
  ['background1', WHITE], ['light1', WHITE], ['text1', BLACK], ['dark1', BLACK],
]);
const HIGHLIGHTS = new Map(Object.entries({
  black: '000000', blue: '0000FF', cyan: '00FFFF', green: '00FF00', magenta: 'FF00FF',
  red: 'FF0000', yellow: 'FFFF00', white: 'FFFFFF', darkBlue: '000080', darkCyan: '008080',
  darkGreen: '008000', darkMagenta: '800080', darkRed: '800000', darkYellow: '808000',
  darkGray: '808080', lightGray: 'C0C0C0',
}));
const POINTS_PER_UNIT = { pt: 1, pc: 12, pi: 12, in: 72, cm: 72 / 2.54, mm: 72 / 25.4 };

function hexColor(value) {
  if (!/^[0-9a-f]{6}$/i.test(value ?? '')) return null;
  return [0, 2, 4].map((at) => parseInt(value.slice(at, at + 2), 16));
}

// The colour in an attribute, or in the theme attribute that wins over it. A tinted or shaded theme
// colour is neither white nor black. The prefix is that of the tint and shade attributes.
function colorValue(node, value, theme, prefix) {
  const isAdjusted = ['Tint', 'Shade'].some((name) => wordAttribute(node, prefix + name));
  const named = isAdjusted ? undefined : THEME_COLORS.get(wordAttribute(node, theme));
  return named ?? hexColor(wordAttribute(node, value));
}

function textColor(node) {
  return node && colorValue(node, 'val', 'themeColor', 'theme');
}

// The colour a w:shd shows: its fill, mixed with its pattern colour as far as the pattern covers.
function shadeColor(node) {
  if (!node) return undefined;
  const pattern = wordAttribute(node, 'val') ?? '';
  if (pattern === 'nil') return null;
  const fill = colorValue(node, 'fill', 'themeFill', 'themeFill');
  const cover = pattern === 'solid' ? 1 : Number(/^pct(\d+)$/.exec(pattern)?.[1] ?? 0) / 100;
  if (cover === 0) return fill;
  const front = colorValue(node, 'color', 'themeColor', 'theme') ?? BLACK;
  return (fill ?? WHITE).map((back, i) => front[i] * cover + back * (1 - cover));
}

function highlightColor(node) {
  return node && hexColor(HIGHLIGHTS.get(wordAttribute(node, 'val')));
}

// A font size in points. A number without a unit counts half points.
function fontPoints(node) {
  const size = /^(\d+(?:\.\d+)?)(pt|pc|pi|in|cm|mm)?$/.exec(wordAttribute(node, 'val') ?? '');
  return size ? Number(size[1]) * (size[2] ? POINTS_PER_UNIT[size[2]] : 0.5) : undefined;
}

function luminance(color) {
  const [red, green, blue] = color.map((value) => {
    const part = value / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function isReadable(color, background) {
  const [dark, light] = [luminance(color), luminance(background)].sort((a, b) => a - b);
  return (light + 0.05) / (dark + 0.05) >= MIN_CONTRAST;
}

// The darkest and the lightest colour: text that contrasts with any of them contrasts with one of these.
function extremes(colors) {
  if (colors.length <= 2) return colors;
  const sorted = [...colors].sort((a, b) => luminance(a) - luminance(b));
  return [sorted[0], sorted[sorted.length - 1]];
}

// Whether text may be invisible. The levels are run formats, the most specific first. The possible
// backgrounds are those behind the run: one readable is enough.
function isFaint(levels, backgrounds) {
  const set = (name) => levels.find((level) => level[name] !== undefined)?.[name];
  if (set('points') < MIN_POINTS) return true;
  const color = set('color');
  if (!color) return false; // an automatic colour contrasts with its background
  const own = set('highlight') ?? set('shade');
  return !(own ? [own] : backgrounds).some((background) => isReadable(color, background));
}

// Whether what a table style sets for some cells may make text there invisible. The stronger levels
// are the run formats that win over it, the weaker ones those it wins over. The fill of the part is
// behind the text unless the cell or paragraph has its own (isCovered).
function isFaintInPart(part, stronger, weaker, { backgrounds, isCovered }) {
  const levels = [...stronger, part, ...weaker];
  const isOpen = (name) => stronger.every((level) => level[name] === undefined);
  const fill = isCovered ? undefined : part.tableShade;
  const changes =
    (part.points !== undefined && isOpen('points')) ||
    ((part.color !== undefined || fill) && isOpen('color'));
  return changes && isFaint(levels, fill ? [fill] : backgrounds);
}
`;
