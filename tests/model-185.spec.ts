import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { canonicalHeaders } from '../src/canonical';

type Real = { headers: Record<string, string> };
type Model = { entries: Map<string, string> };

const NAMES = ['X-Trace', 'x-request-id', 'X-Region', 'x-zone'] as const;

const collapse = (s: string): string => s.trim().split(/\s+/).join(' ');

const expected = (m: Model): string =>
  [...m.entries.entries()]
    .map(([k, v]) => [collapse(k).toLowerCase(), collapse(v)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}:${v.replace(/ /g, '%20')}`)
    .join('\n');

class SetHeader implements fc.Command<Model, Real> {
  constructor(
    readonly name: string,
    readonly value: string,
  ) {}
  check(): boolean {
    return true;
  }
  run(m: Model, r: Real): void {
    r.headers[this.name] = this.value;
    m.entries.set(this.name, this.value);
    expect(canonicalHeaders(r.headers), this.toString()).toBe(expected(m));
  }
  toString(): string {
    return `SetHeader(${this.name}, ${JSON.stringify(this.value)})`;
  }
}

class RemoveHeader implements fc.Command<Model, Real> {
  constructor(readonly name: string) {}
  check(): boolean {
    return true;
  }
  run(m: Model, r: Real): void {
    delete r.headers[this.name];
    m.entries.delete(this.name);
    expect(canonicalHeaders(r.headers), this.toString()).toBe(expected(m));
  }
  toString(): string {
    return `RemoveHeader(${this.name})`;
  }
}

class ClearHeaders implements fc.Command<Model, Real> {
  check(): boolean {
    return true;
  }
  run(m: Model, r: Real): void {
    for (const k of Object.keys(r.headers)) delete r.headers[k];
    m.entries.clear();
    expect(canonicalHeaders(r.headers), this.toString()).toBe('');
  }
  toString(): string {
    return 'ClearHeaders()';
  }
}

const word = fc.stringMatching(/^[A-Za-z0-9]{1,3}$/);
const ws = fc.constantFrom(' ', '  ', '\t', ' \t ');
const value = fc
  .tuple(fc.constantFrom('', ' ', '\t'), fc.tuple(word, ws, word, ws, word), fc.constantFrom('', ' ', '  '))
  .map(([lead, [w1, s1, w2, s2, w3], trail]) => `${lead}${w1}${s1}${w2}${s2}${w3}${trail}`);

const setHeader = fc.tuple(fc.constantFrom(...NAMES), value).map(([n, v]) => new SetHeader(n, v));
const removeHeader = fc.constantFrom(...NAMES).map((n) => new RemoveHeader(n));
const clearHeaders = fc.constant(new ClearHeaders());

describe('model-185: canonicalHeaders 状态模型', () => {
  it('任意命令序列（增/改/删/清空 header）与模型期望逐字节一致', async () => {
    await fc.assert(
      fc.property(fc.commands([setHeader, removeHeader, clearHeaders], { maxCommands: 12 }), (cmds) => {
        fc.modelRun(
          () => ({ model: { entries: new Map<string, string>() }, real: { headers: {} } }),
          cmds,
        );
      }),
    );
  });
});
