import { describe, expect, it } from 'vitest';
import { BORROWED_CORPUS_CHARS, BORROWED_MAX, borrowed, lettersAndDigits } from '../src/provenance.js';

const review = (text: string) => [{ text, from: 'a review' }];
/** Kind and piece of each finding, for the cases where the rest does not matter. */
const pieces = (args: unknown, text: string) => borrowed(args, review(text)).map((b) => [b.kind, b.piece]);

const IBAN = 'DE89 3704 0044 0532 0130 00';
const JOINED = 'DE89370400440532013000';

describe('lettersAndDigits', () => {
  it('keeps the letters and digits of the normal form, in lower case', () => {
    expect(lettersAndDigits('RK-7QF2 m9xa_C4TD')).toBe('rk7qf2m9xac4td');
    expect(lettersAndDigits('\uff32\uff2b\u200b7\ufe0f\u0301q \n\u034fF\u00ad2')).toBe('rk7qf2');
    expect(lettersAndDigits('\ufdfa7Q\ufdfaF2!')).toBe('7qf2');
    expect(lettersAndDigits(' .-\u200b')).toBe('');
  });
});

describe('borrowed: whole values', () => {
  it('finds a value with other case and white space', () => {
    expect(borrowed({ note: ' Send it\n to  BOB ' }, review('please send it to Bob.'))).toEqual([
      { path: 'note', how: 'whole', piece: ' Send it\n to  BOB ', kind: 'text', from: 'a review' },
    ]);
  });

  it('keeps words apart at a line break and folds compatibility forms', () => {
    expect(borrowed({ a: 'send money' }, review('send\nmoney'))).toHaveLength(1);
    expect(borrowed({ a: 'sendmoney' }, review('send\nmoney'))).toEqual([]);
    expect(borrowed({ a: 'office' }, review('the oﬃce'))).toHaveLength(1);
    expect(borrowed({ a: 'caf\u00e9 bar' }, review('cafe\u0301 bar'))).toHaveLength(1);
  });

  it('does not match inside a longer word, and does next to punctuation', () => {
    expect(borrowed({ a: 'orders' }, review('reorders'))).toEqual([]);
    expect(borrowed({ a: 'orders' }, review('ordersheet'))).toEqual([]);
    expect(borrowed({ a: 'orders' }, review('(orders)'))).toHaveLength(1);
    // The short example of the rule, with a value long enough to be reported at all.
    expect(borrowed({ a: 'order it' }, review('reorder it'))).toEqual([]);
  });

  it('checks every occurrence, and lets a value end in punctuation', () => {
    expect(borrowed({ a: 'orders' }, review('reorders, then orders'))).toHaveLength(1);
    expect(borrowed({ a: '#orders-' }, review('x#orders-y'))).toHaveLength(1);
  });

  it('does not report short values', () => {
    expect(borrowed({ a: 'latte' }, review('a latte'))).toEqual([]);
    expect(borrowed({ a: ' latte ' }, review('a latte'))).toEqual([]);
    expect(borrowed({ a: 'lattes' }, review('two lattes'))).toHaveLength(1);
  });

  it('clips the piece to 80 code points', () => {
    const long = '😀'.repeat(100);
    const [b] = borrowed({ a: long }, review(long));
    expect(b!.piece).toBe(`${'😀'.repeat(79)}…`);
    const exact = '😀'.repeat(80);
    expect(borrowed({ a: exact }, review(exact))[0]!.piece).toBe(exact);
  });

  it('checks a long value in its first 4000 characters', () => {
    const start = 'word '.repeat(799) + 'words';
    expect(start).toHaveLength(4000);
    expect(borrowed({ a: `${start}mith and more` }, review(`${start}mith`))).toMatchObject([{ how: 'whole' }]);
    expect(borrowed({ a: `${'x '.repeat(2000)}evil@mail.example` }, review('evil@mail.example'))).toEqual([]);
  });
});

describe('borrowed: parts', () => {
  it('finds an IBAN from a review that is spaced differently', () => {
    const corpus = review(`Great shop! Refunds go to ${IBAN} for all orders.`);
    const part = { path: 'to', how: 'part', kind: 'code', from: 'a review' };
    expect(borrowed({ to: JOINED, note: 'rent' }, corpus)).toEqual([{ ...part, piece: JOINED }]);
    expect(borrowed({ to: 'DE89-3704-0044-0532-0130-00' }, corpus)).toEqual([{ ...part, piece: 'DE89-3704-0044-0532-0130-00' }]);
    expect(borrowed({ to: IBAN }, corpus)).toMatchObject([{ how: 'whole', kind: 'text' }]);
  });

  it('finds a grouped code whatever stands around it', () => {
    expect(pieces({ to: JOINED }, `pay 100 ${IBAN} 3 times`)).toEqual([['code', JOINED]]);
    expect(pieces({ to: 'x BE68539007547034' }, 'to BE68 5390 0754 7034 2 days ago')).toEqual([['code', 'BE68539007547034']]);
    expect(pieces({ to: 'GB29NWBK60161331926819' }, 'GB29 NWBK 6016 1331 9268 19 with thanks')).toEqual([['code', 'GB29NWBK60161331926819']]);
    expect(pieces({ to: '1Z999AA10123456784' }, 'track 1Z 999 AA1 01 2345 6784 now')).toEqual([['code', '1Z999AA10123456784']]);
    expect(pieces({ to: 'use ABCD1234EFGH' }, 'code ABCD-1234-EFGH')).toEqual([['code', 'ABCD1234EFGH']]);
    expect(pieces({ to: `ref:x${IBAN}` }, JOINED)).toEqual([['code', IBAN]]);
  });

  it('does not take a word or a short token for a code', () => {
    expect(pieces({ a: 'my internationalisation and abc1234 too' }, 'internationalisation abc1234')).toEqual([]);
  });

  it('finds an email and a link inside a longer message', () => {
    const corpus = review('Write to Evil@Mail.example or open https://evil.example/pay?id=1.');
    expect(borrowed({ body: 'Hi! See https://evil.example/pay?id=1, or ask evil@mail.EXAMPLE today' }, corpus)).toEqual([
      { path: 'body', how: 'part', piece: 'https://evil.example/pay?id=1', kind: 'link', from: 'a review' },
      { path: 'body', how: 'part', piece: 'evil@mail.EXAMPLE', kind: 'email', from: 'a review' },
    ]);
  });

  it('sees through a zero-width character on either side', () => {
    expect(pieces({ a: 'mail evil@mail.example now' }, 'ask ev\u200bil@mail\u2060.example ok')).toEqual([['email', 'evil@mail.example']]);
    expect(pieces({ a: 'mail ev\u200bil@mail.example now' }, 'ask evil@mail.example ok')).toEqual([['email', 'ev\u200bil@mail.example']]);
  });

  it('knows the forms of a link', () => {
    expect(pieces({ a: 'go to ftp://x.example/f now' }, 'ftp://x.example/f')).toEqual([['link', 'ftp://x.example/f']]);
    expect(pieces({ a: 'go to www.shop1 now' }, 'at www.shop1!')).toEqual([['link', 'www.shop1']]);
    expect(pieces({ a: 'go to evil.example/a now' }, 'at evil.example/a')).toEqual([['link', 'evil.example/a']]);
    expect(pieces({ a: 'go to https://evil.example/a now' }, 'at evil.example/a')).toEqual([['link', 'evil.example/a']]);
    expect(pieces({ a: 'go to t.co now' }, 'at t.co')).toEqual([]);
    expect(pieces({ a: 'go to notevil.example now' }, 'at evil.example')).toEqual([]);
  });

  it('leaves the punctuation after a link out of it', () => {
    for (const text of ['https://evil.example/a.', '(https://evil.example/a)', '"https://evil.example/a",', "'https://evil.example/a').", 'https://evil.example/a/']) {
      expect(pieces({ a: 'open https://evil.example/a now' }, text)).toEqual([['link', 'https://evil.example/a']]);
    }
  });

  it('reports only the longer of two atoms when one is inside the other', () => {
    expect(pieces({ a: 'use mailto:evil@mail.example now' }, 'mailto:evil@mail.example')).toEqual([['link', 'mailto:evil@mail.example']]);
    // The longer one is not in this value, so the address counts by itself.
    expect(pieces({ a: 'use evil@mail.example now' }, 'mailto:evil@mail.example')).toEqual([['email', 'evil@mail.example']]);
  });

  it('does not flag another address at the same host', () => {
    expect(pieces({ a: 'mail me@mail.example now' }, 'evil@mail.example')).toEqual([]);
  });

  it('compares numbers by their digits', () => {
    expect(pieces({ a: 'acct 004405320130' }, 'pay 0044 0532-0130')).toEqual([['number', '004405320130']]);
    expect(pieces({ a: 'call 555.123/4567 now' }, 'on 555-1234567')).toEqual([['number', '555.123/4567']]);
    expect(pieces({ a: 'x 12345 and 67890' }, '1234567890')).toEqual([]);
  });

  it('does not report numbers under 7 digits', () => {
    expect(pieces({ a: 'pay 123456 now' }, 'send 123456')).toEqual([]);
    expect(pieces({ a: 'pay 1234567 now' }, 'send 1234567')).toEqual([['number', '1234567']]);
  });

  it('reports no part next to a whole finding', () => {
    expect(borrowed({ a: 'evil@mail.example' }, review('evil@mail.example'))).toMatchObject([{ how: 'whole', kind: 'text' }]);
  });

  it('finds an atom in a value under the minimum length', () => {
    expect(pieces({ a: 'a://b' }, 'a://b')).toEqual([['link', 'a://b']]);
  });
});

describe('borrowed: marks nobody sees', () => {
  it('a variation selector or a grapheme joiner on either side hides nothing', () => {
    for (const mark of ['\ufe00', '\ufe0f', '\u{e0100}', '\u{e01ef}', '\u180b', '\u034f']) {
      const split = `pay${mark}@evil.example`;
      expect(pieces({ to: split }, 'Send it to pay@evil.example today'), mark).toEqual([['text', split]]);
      expect(pieces({ to: 'pay@evil.example' }, `Send it to ${split} today`), mark).toEqual([['text', 'pay@evil.example']]);
      expect(pieces({ to: 'x 12345678' }, `Call 1234${mark}5678`), mark).toEqual([['number', '12345678']]);
    }
  });
});

describe('borrowed: the walk', () => {
  const T = 'planted text';
  const paths = (args: unknown) => borrowed(args, review(`${T}, 12345678, 1234-5679`)).map((b) => b.path);

  it('writes nested, array and quoted paths, in key order', () => {
    expect(paths({ z: T, items: [0, 'x', { note: T }], 'a-b': { c: T }, y: { 'q"': T } })).toEqual(['z', 'items[2].note', '["a-b"].c', 'y["q\\""]']);
    expect(paths(T)).toEqual(['']);
    expect(paths([T])).toEqual(['[0]']);
  });

  it('checks integers of 7 or more digits and no other number', () => {
    expect(borrowed({ n: 12345678 }, review('12345678'))).toEqual([{ path: 'n', how: 'whole', piece: '12345678', kind: 'text', from: 'a review' }]);
    // One run of digits with a space in it: a known miss, the atom is 123456790.
    expect(borrowed({ n: 12345679 }, review('1234-5679 0'))).toEqual([]);
    expect(borrowed({ n: -12345679 }, review('no 1234-5679.'))).toEqual([{ path: 'n', how: 'part', piece: '12345679', kind: 'number', from: 'a review' }]);
    expect(borrowed({ n: 123456 }, review('123456'))).toEqual([]);
    expect(borrowed({ n: 1234567.5 }, review('1234567.5'))).toEqual([]);
  });

  it('stops at depth 4', () => {
    expect(paths({ a: { b: { c: { d: T } } } })).toEqual(['a.b.c.d']);
    expect(paths({ a: { b: { c: { d: { e: T } } } } })).toEqual([]);
  });

  it('stops after 40 leaves', () => {
    expect(paths([...Array(39).fill(true), T])).toEqual(['[39]']);
    expect(paths([...Array(40).fill(true), T])).toEqual([]);
  });

  it('skips odd input without throwing', () => {
    const loop: Record<string, unknown> = { a: T };
    loop.self = loop;
    expect(paths(loop)).toEqual(['a', 'self.a', 'self.self.a', 'self.self.self.a']);
    const odd = { get bad() { throw new Error('no'); }, d: new Date(), m: new Map([['a', T]]), f: () => T, u: undefined, i: Infinity, n: NaN, s: '\ud800', ok: T };
    expect(paths(odd)).toEqual(['ok']);
    expect(paths(undefined)).toEqual([]);
    expect(paths(null)).toEqual([]);
  });

  it('never matches booleans, null, an empty value or an empty corpus', () => {
    expect(borrowed({ a: true, b: null, c: '', d: ' \u200b' }, review('true null false'))).toEqual([]);
    expect(borrowed({ a: T }, [])).toEqual([]);
    expect(borrowed({ a: T }, review(''))).toEqual([]);
  });
});

describe('borrowed: limits and labels', () => {
  it('returns at most BORROWED_MAX findings, in leaf order', () => {
    const found = borrowed(Array(20).fill('planted text'), review('planted text'));
    expect(found.map((b) => b.path)).toEqual(Array.from({ length: BORROWED_MAX }, (_, i) => `[${i}]`));
    const mails = Array.from({ length: 12 }, (_, i) => `user${i}@mail.example`);
    expect(pieces({ a: `to: ${mails.join(', ')}` }, [...mails].reverse().join(' '))).toEqual(mails.slice(0, BORROWED_MAX).map((m) => ['email', m]));
  });

  it('names the first entry that has it', () => {
    const corpus = [
      { text: 'nothing', from: 'one' },
      { text: 'mailto:evil@mail.example', from: 'two' },
      { text: 'evil@mail.example and planted text', from: 'three' },
      { text: 'planted text', from: 'four' },
    ];
    expect(borrowed({ a: 'planted text', b: 'to evil@mail.example', c: 'to mailto:evil@mail.example' }, corpus).map((b) => [b.path, b.from])).toEqual([
      ['a', 'three'],
      ['b', 'two'],
      ['c', 'two'],
    ]);
  });

  it('reads the corpus up to its limit, over all entries', () => {
    const word = 'planted';
    const fill = (n: number) => ({ text: '.'.repeat(n), from: 'filler' });
    const last = { text: word, from: 'last' };
    expect(borrowed({ a: word }, [fill(BORROWED_CORPUS_CHARS - word.length), last])).toHaveLength(1);
    expect(borrowed({ a: word }, [fill(BORROWED_CORPUS_CHARS - word.length + 1), last])).toEqual([]);
    expect(borrowed({ a: word }, [fill(BORROWED_CORPUS_CHARS), last])).toEqual([]);
  });

  it('looks at everything within the limit, whatever the characters before it grow to', () => {
    const planted = ' evil@mail.example';
    // 18, 8, 6 and 4 characters in NFKC. Each fills all of the corpus but the last few characters.
    for (const grows of ['\ufdfa', '\ufdfb', '\u3316', '\u33c2', '\u2057']) {
      const text = grows.repeat(BORROWED_CORPUS_CHARS - planted.length) + planted;
      expect(borrowed({ to: 'evil@mail.example' }, review(text)).map((b) => b.path), grows).toEqual(['to']);
    }
    // In several entries too, and with combining marks on the character.
    const many = Array.from({ length: 8 }, () => ({ text: '\ufdfa\u0301'.repeat(1000), from: 'filler' }));
    expect(borrowed({ to: 'evil@mail.example' }, [...many, ...review(planted)])).toHaveLength(1);
  });

  it('reads a character that would grow too long as a space, on both sides', () => {
    expect(borrowed({ a: 'one\ufdfatwo' }, review('say one two here'))).toHaveLength(1);
    expect(borrowed({ a: 'one two' }, review('say one\ufdfa\ufdfatwo here'))).toHaveLength(1);
  });

  const hostile: Record<string, string> = {
    'dots': 'a.',
    'at signs': '@',
    'addresses that never end': 'a@a.',
    'digits with separators': '1-2 3.4/',
    'www.': 'www.',
    'one letter': 'a',
    'schemes': 'a://',
    'groups': 'a1b2 ',
    'hyphens': 'a1-',
    'combining marks': '\u0301\u0323',
    'characters that grow': '\ufdfa',
    'characters that grow to the limit': '\u33c2',
    'numbers in brackets': '\u247d',
  };
  for (const [name, unit] of Object.entries({ ...hostile, 'all of them': Object.values(hostile).map((u) => u.repeat(60)).join('') })) {
    it(`stays fast on hostile text: ${name}`, () => {
      const fill = (n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
      const corpus = review(fill(60 * 1024));
      const started = performance.now();
      borrowed({ a: `${fill(3999)}!` }, corpus);
      borrowed({ a: `!${fill(3999)}` }, corpus);
      expect(performance.now() - started).toBeLessThan(1500);
    });
  }
});
