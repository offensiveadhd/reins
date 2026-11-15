import { describe, expect, it } from 'vitest';
import { checkSchema, schemaSignature, validate } from '../src/index.js';
import type { Schema } from '../src/index.js';

const cartAdd: Schema = {
  type: 'object',
  properties: {
    sku: { type: 'string', enum: ['latte', 'mocha', 'tea'] },
    qty: { type: 'integer', minimum: 1, maximum: 9 },
  },
  required: ['sku'],
};

const chart: Schema = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    series: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, value: { type: 'number' } }, required: ['label', 'value'] } },
  },
  required: ['title', 'series'],
};

describe('validate', () => {
  it('accepts valid values', () => {
    expect(validate(cartAdd, { sku: 'latte' })).toBeNull();
    expect(validate(cartAdd, { sku: 'tea', qty: 9 })).toBeNull();
    expect(validate(chart, { title: 't', series: [{ label: 'a', value: 1.5 }] })).toBeNull();
    expect(validate({ type: 'boolean' }, false)).toBeNull();
    expect(validate({ type: 'string', minLength: 1, maxLength: 2, pattern: '^a' }, 'ab')).toBeNull();
  });

  it('rejects with a path', () => {
    expect(validate(cartAdd, {})).toBe('$.sku: required');
    expect(validate(cartAdd, { sku: 'cola' })).toMatch(/^\$\.sku: must be one of/);
    expect(validate(cartAdd, { sku: 'tea', qty: 0 })).toBe('$.qty: below minimum 1');
    expect(validate(cartAdd, { sku: 'tea', qty: 10 })).toBe('$.qty: above maximum 9');
    expect(validate(cartAdd, { sku: 'tea', qty: 1.5 })).toBe('$.qty: expected integer');
    expect(validate(cartAdd, { sku: 'tea', qty: '2' })).toBe('$.qty: expected integer, got string');
    expect(validate(cartAdd, null)).toBe('$: expected object, got null');
    expect(validate(cartAdd, [])).toBe('$: expected object, got array');
    expect(validate(chart, { title: 't', series: [{ label: 'a', value: 'x' }] })).toBe('$.series[0].value: expected number, got string');
    expect(validate({ type: 'number' }, Number.POSITIVE_INFINITY)).toMatch(/expected number/);
    expect(validate({ type: 'string', pattern: '^a' }, 'b')).toBe('$: does not match pattern');
    expect(validate({ type: 'string', maxLength: 1 }, 'ab')).toBe('$: longer than 1');
    expect(validate({ type: 'array', items: { type: 'string' }, maxItems: 1 }, ['a', 'b'])).toBe('$: more than 1 items');
  });

  it('rejects undeclared properties, including prototype keys', () => {
    expect(validate(cartAdd, { sku: 'tea', extra: 1 })).toBe('$.extra: not allowed');
    expect(validate(cartAdd, JSON.parse('{"sku":"tea","__proto__":{"x":1}}'))).toBe('$.__proto__: not allowed');
    expect(validate(cartAdd, { sku: 'tea', constructor: 1 })).toBe('$.constructor: not allowed');
    expect(validate(cartAdd, { sku: 'tea', toString: 'x' })).toBe('$.toString: not allowed');
    expect(validate(cartAdd, { sku: 'tea', 'a b': 1 })).toBe('$["a b"]: not allowed');
  });

  it('with no schema accepts only nothing', () => {
    expect(validate(undefined, undefined)).toBeNull();
    expect(validate(undefined, {})).toBeNull();
    expect(validate(undefined, { a: 1 })).toBe('$: takes no arguments');
  });

  it('counts string length in code points', () => {
    const smile = String.fromCodePoint(0x1f600);
    expect(validate({ type: 'string', maxLength: 1 }, smile)).toBeNull();
  });
});

describe('checkSchema', () => {
  it('accepts well-formed schemas', () => {
    expect(checkSchema(cartAdd)).toBeNull();
    expect(checkSchema(chart)).toBeNull();
    expect(checkSchema({ type: 'boolean', description: 'x' })).toBeNull();
  });

  it('rejects malformed schemas', () => {
    const bad: unknown[] = [
      null,
      [],
      { type: 'date' },
      { type: 'string', format: 'email' },
      { type: 'string', enum: [] },
      { type: 'string', enum: [1] },
      { type: 'string', minLength: -1 },
      { type: 'string', minLength: 3, maxLength: 2 },
      { type: 'string', pattern: '(' },
      { type: 'number', minimum: 'a' },
      { type: 'integer', minimum: 5, maximum: 1 },
      { type: 'array' },
      { type: 'array', items: { type: 'x' } },
      { type: 'object' },
      { type: 'object', properties: { a: { type: 'string' } }, required: ['b'] },
      { type: 'object', properties: { a: { type: 'string' } }, required: ['a', 'a'] },
      { type: 'object', properties: { 'bad name': { type: 'string' } } },
      { type: 'object', properties: { constructor: { type: 'string' } } },
      { type: 'object', properties: { prototype: { type: 'string' } } },
      JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}'),
      { type: 'string', description: 5 },
    ];
    for (const b of bad) expect(checkSchema(b), JSON.stringify(b)).not.toBeNull();
  });

  it('bounds nesting depth', () => {
    let s: Schema = { type: 'string' };
    for (let i = 0; i < 40; i++) s = { type: 'array', items: s };
    expect(checkSchema(s)).toMatch(/nested too deeply/);
  });
});

describe('schemaSignature', () => {
  it('matches the prompt card syntax', () => {
    expect(schemaSignature(cartAdd)).toBe('(sku: "latte"|"mocha"|"tea", qty?: int 1..9)');
    expect(schemaSignature(chart)).toBe('(title: str, series: [{label: str, value: num}])');
    expect(schemaSignature(undefined)).toBe('()');
    expect(schemaSignature({ type: 'object', properties: {} })).toBe('()');
    expect(schemaSignature({ type: 'object', properties: { a: { type: 'boolean' }, b: { type: 'number', minimum: 0 }, c: { type: 'integer', maximum: 5 } } })).toBe(
      '(a?: bool, b?: num 0.., c?: int ..5)',
    );
    expect(schemaSignature({ type: 'array', items: { type: 'string' } })).toBe('([str])');
  });
});
