// A still of an animated SVG, for people who asked their system for less motion.
//
// The README pictures animate with SMIL (<animate>), which CSS cannot switch off. The build
// therefore writes a second file in which every animation is replaced by the value it has
// at one moment of its loop, and pages offer that file under `prefers-reduced-motion`.
// Handles what those pictures use: <animate> on a numeric or colour attribute, and
// <animateTransform type="translate">, with `values` and `keyTimes`.

function valueAt(values, keyTimes, t) {
  const vs = values.split(';').map((s) => s.trim());
  const ks = keyTimes ? keyTimes.split(';').map(Number) : vs.map((_, i) => (vs.length === 1 ? 0 : i / (vs.length - 1)));
  let i = 0;
  while (i < ks.length - 1 && ks[i + 1] <= t) i++;
  if (i >= vs.length - 1) return vs.at(-1);
  const a = vs[i];
  const b = vs[i + 1];
  const num = (s) => s.split(/[\s,]+/).map(Number);
  const na = num(a);
  const nb = num(b);
  if (na.length !== nb.length || na.some(Number.isNaN) || nb.some(Number.isNaN)) return a; // colours and paths: hold the value
  const f = ks[i + 1] === ks[i] ? 0 : (t - ks[i]) / (ks[i + 1] - ks[i]);
  return na.map((x, k) => Number((x + (nb[k] - x) * f).toFixed(2))).join(' ');
}

const attr = (tag, name) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
function setAttr(tag, name, value) {
  const re = new RegExp(`(\\s${name}=")[^"]*(")`);
  if (re.test(tag)) return tag.replace(re, `$1${value}$2`);
  return tag.replace(/(\/?>)$/, ` ${name}="${value}"$1`);
}

/** True when the SVG text animates. */
export const isAnimated = (svg) => /<animate/.test(svg);

/**
 * The SVG with its animations frozen at fraction `t` (0..1) of their loop.
 * @returns the still as SVG text
 */
export function freeze(svg, t) {
  const TAG = /<(\/?)([A-Za-z][\w:-]*)((?:\s+[\w:-]+="[^"]*")*)\s*(\/?)>/g;
  const pieces = []; // text chunks and mutable open tags, in document order
  const stack = [];
  let last = 0;
  for (const m of svg.matchAll(TAG)) {
    pieces.push(svg.slice(last, m.index));
    last = m.index + m[0].length;
    const [whole, closing, name, , selfClosing] = m;
    if (closing) {
      if (!stack.pop()?.dropped) pieces.push(whole);
    } else if (name === 'animate' || name === 'animateTransform') {
      const parent = stack.at(-1);
      const target = attr(whole, 'attributeName');
      const values = attr(whole, 'values');
      if (parent && target && values) {
        const v = valueAt(values, attr(whole, 'keyTimes'), t);
        parent.tag = setAttr(parent.tag, target, name === 'animateTransform' ? `${attr(whole, 'type') ?? 'translate'}(${v})` : v);
      }
      if (!selfClosing) stack.push({ tag: '', dropped: true }); // <animate></animate>: drop its closing tag too
    } else {
      const piece = { tag: whole };
      pieces.push(piece);
      if (!selfClosing) stack.push(piece);
    }
  }
  pieces.push(svg.slice(last));
  return pieces.map((p) => (typeof p === 'string' ? p : p.tag)).join('');
}
