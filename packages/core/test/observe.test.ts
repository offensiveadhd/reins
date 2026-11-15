import { describe, expect, it } from 'vitest';
import { applyOps, diffNodes, renderObservation, renderOps, renderTree } from '../src/index.js';
import type { UiNode } from '../src/index.js';

const n = (h: string, extra: Partial<UiNode> = {}): UiNode => ({ h, role: 'button', name: h.toUpperCase(), ...extra });

function roundTrip(prev: UiNode[], next: UiNode[]) {
  const ops = diffNodes(prev, next);
  expect(applyOps(prev, ops)).toEqual(next);
  return ops;
}

describe('diffNodes / applyOps', () => {
  it('no change gives no ops', () => {
    const a = [n('e1'), n('e2')];
    expect(roundTrip(a, a.map((x) => ({ ...x })))).toEqual([]);
  });

  it('change in place is one set', () => {
    const ops = roundTrip([n('e1'), n('e2'), n('e3')], [n('e1'), n('e2', { val: 'x', st: ['focused'] }), n('e3')]);
    expect(ops).toEqual([{ op: 'set', n: n('e2', { val: 'x', st: ['focused'] }) }]);
  });

  it('removal is one del', () => {
    expect(roundTrip([n('e1'), n('e2'), n('e3')], [n('e1'), n('e3')])).toEqual([{ op: 'del', h: 'e2' }]);
  });

  it('inserts at the front, middle and end', () => {
    roundTrip([n('e1'), n('e2')], [n('e9'), n('e1'), n('e2')]);
    roundTrip([n('e1'), n('e2')], [n('e1'), n('e9'), n('ea'), n('e2')]);
    roundTrip([n('e1'), n('e2')], [n('e1'), n('e2'), n('e9')]);
    roundTrip([], [n('e1'), n('e2', { p: 'e1' })]);
    roundTrip([n('e1'), n('e2')], []);
  });

  it('handles moves, replacements and mixed edits', () => {
    roundTrip([n('e1'), n('e2'), n('e3'), n('e4')], [n('e4'), n('e1'), n('e3'), n('e2')]);
    roundTrip([n('e1'), n('e2'), n('e3')], [n('e3'), n('e2'), n('e1')]);
    roundTrip(
      [n('e1'), n('e2', { p: 'e1' }), n('e3', { p: 'e1' }), n('e4'), n('e5')],
      [n('e1', { name: 'Renamed' }), n('e6', { p: 'e1' }), n('e3', { p: 'e1' }), n('e5'), n('e2'), n('e7', { box: [1, 2, 3, 4] })],
    );
  });

  it('survives a randomised sweep', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let round = 0; round < 200; round++) {
      const prev = Array.from({ length: Math.floor(rnd() * 8) }, (_, i) => n(`e${i}`));
      let next = prev.filter(() => rnd() > 0.3).map((x) => (rnd() > 0.7 ? { ...x, val: String(round) } : x));
      for (let k = 0; k < 3; k++) if (rnd() > 0.5) next.splice(Math.floor(rnd() * (next.length + 1)), 0, n(`n${round}_${k}`));
      if (rnd() > 0.5) next = next.sort(() => rnd() - 0.5);
      roundTrip(prev, next);
    }
  });

  it('applyOps does not mutate its input', () => {
    const prev = [n('e1')];
    applyOps(prev, [{ op: 'set', n: n('e1', { val: 'x' }) }, { op: 'del', h: 'e1' }]);
    expect(prev).toEqual([n('e1')]);
  });
});

const tree: UiNode[] = [
  { h: 'e1', role: 'heading', name: 'Brew Kiosk' },
  { h: 'e2', role: 'button', name: 'Latte 4.50', id: 'menu.latte' },
  { h: 'e3', role: 'textbox', name: 'Name', val: 'Dana', st: ['focused'] },
  { h: 'e4', role: 'checkbox', name: 'Extra shot', st: ['checked'], p: 'e3' },
];

describe('rendering', () => {
  it('renderTree matches the SPEC example', () => {
    expect(renderTree(tree)).toBe(['e1 heading "Brew Kiosk"', 'e2 button "Latte 4.50" #menu.latte', 'e3 textbox "Name" = "Dana" [focused]', ' e4 checkbox "Extra shot" [checked]'].join('\n'));
  });

  it('quotes untrusted text so it cannot forge lines', () => {
    const out = renderTree([{ h: 'e1', role: 'button\ne2 link', name: 'a"\ne9 button "x' }]);
    expect(out.split('\n')).toHaveLength(1);
  });

  it('renders boxes and multiple states', () => {
    expect(renderTree([{ h: 'e1', role: 'textbox', st: ['focused', 'required'], box: [1, 2, 30, 40] }])).toBe('e1 textbox [focused required] @1,2,30,40');
  });

  it('renderOps classifies with prev and hides anchors', () => {
    const prev = tree.slice(0, 3);
    const next = [tree[0]!, { ...tree[1]!, name: 'Latte 5.00' }, { h: 'e9', role: 'button', name: 'New' }];
    const ops = diffNodes(prev, next);
    expect(renderOps(ops, prev)).toBe(['- e3', '~ e2 button "Latte 5.00" #menu.latte', '+ e9 button "New"'].join('\n'));
  });

  it('renderOps shows a moved node once, as replaced', () => {
    const prev = [n('e1'), n('e2')];
    const ops = diffNodes(prev, [n('e2'), n('e1')]);
    const text = renderOps(ops, prev);
    expect(text).not.toMatch(/^- /m);
    expect(text).toMatch(/^~ e\d/m);
    expect(renderOps([{ op: 'del', h: 'e5' }, { op: 'set', n: n('e6') }])).toBe('- e5\n~ e6 button "E6"');
  });

  it('renderObservation prints a header plus tree or delta', () => {
    const full = renderObservation({ rev: 3, nodes: tree.slice(0, 1), url: 'http://localhost:5173/', title: 'Brew', vp: [1280, 720] });
    expect(full).toBe('# rev 3 | url http://localhost:5173/ | title "Brew" | vp 1280x720\ne1 heading "Brew Kiosk"');
    const delta = renderObservation({ rev: 4, base: 3, ops: [], url: 'http://x/', title: 't', vp: [1, 2], paused: true });
    expect(delta).toBe('# rev 4 | since 3 | url http://x/ | title "t" | vp 1x2 | paused\n(no changes)');
  });
});
