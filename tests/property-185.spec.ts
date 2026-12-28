import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { toHex, fromHex } from '../src/encode';
import { verifyDigestHeader } from '../src/digest';
import { parseSecurityReq } from '../src/suite';
import { WopError } from '../src/error';

const RSA = parseSecurityReq('WOP-RSA3072-SHA256');

const expectError = (cases: Array<[string, RegExp]>) =>
  fc.assert(
    fc.property(fc.constantFrom(...cases), ([value, message]) => {
      expect(() => verifyDigestHeader(value, RSA), value).toThrowError(message);
    }),
  );

describe('property-185: 编码（encode）', () => {
  it('fromHex 合法 hex 大小写往返一致，含非 hex 字符的偶数长输入必抛 parse', async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ minLength: 1, maxLength: 32 }), (bytes) => {
        const hex = toHex(bytes);
        expect(toHex(fromHex(hex))).toBe(hex);
        expect(toHex(fromHex(hex.toUpperCase()))).toBe(hex);
      }),
    );
    const bad = fc.tuple(
      fc.array(fc.constantFrom('g', 'G', 'z', '.', ' ', '-'), { minLength: 2, maxLength: 2 }),
      fc.stringMatching(/^([0-9a-fA-F]{2}){0,4}$/),
    );
    await fc.assert(
      fc.property(bad, ([prefix, suffix]) => {
        expect(() => fromHex(prefix.join('') + suffix)).toThrowError(WopError);
      }),
    );
  });
});

describe('property-185: 摘要头（digest，sha-256 族）', () => {
  it('verifyDigestHeader 接受合法 sha-256 头并按格式违规原因报错', async () => {
    await fc.assert(
      fc.property(fc.stringMatching(/^[0-9a-f]{64}$/), (hex) => {
        expect(verifyDigestHeader(`sha-256 ${hex}`, RSA)).toEqual({ alg: 'sha-256', hex });
      }),
    );
    await expectError([
      ['xsha-256 ' + 'a'.repeat(64), /期望 <alg>/],
      ['xsha-256  ' + 'a'.repeat(64), /期望 <alg>/],
      ['sha-256 ' + 'A'.repeat(64) + '!', /期望 <alg>/],
      ['xsha-256 ' + 'A'.repeat(64), /期望 <alg>/],
      ['sha-256  ' + 'a'.repeat(64), /须恰好一个空格/],
      ['sha-256 ' + 'A'.repeat(64), /hex 须为小写/],
    ]);
  });
});

describe('property-185: 摘要头（digest，sm3 标记的格式分类）', () => {
  it('verifyDigestHeader 对 sm3 标记仅按格式原因报错，合法 sm3 格式头对 sha-256 套件报跨族', async () => {
    await expectError([
      ['xsm3  ab', /期望 <alg>/],
      ['sm3AB cd', /期望 <alg>/],
      ['xsm3 ' + 'A'.repeat(64), /期望 <alg>/],
      ['sm3 ' + 'abcdef'.repeat(10) + 'abcd', /跨族/],
      ['sm3 AB', /hex 须为小写/],
      ['sm3 AB!', /期望 <alg>/],
      ['sm3  ab', /须恰好一个空格/],
    ]);
  });
});
