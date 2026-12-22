# wop-typescript-sdk

[![npm](https://img.shields.io/npm/v/@wanlianyida%2Fwop-typescript-sdk)](https://www.npmjs.com/package/@wanlianyida/wop-typescript-sdk) [![Release](https://img.shields.io/github/v/release/wop-platform/wop-typescript-sdk)](https://github.com/wop-platform/wop-typescript-sdk/releases)
[![CI](https://github.com/wop-platform/wop-typescript-sdk/actions/workflows/ci.yml/badge.svg)](https://github.com/wop-platform/wop-typescript-sdk/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/github/license/wop-platform/wop-typescript-sdk)](LICENSE)
[![Node 20+](https://img.shields.io/badge/node-20%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/) [![Coverage](https://img.shields.io/badge/coverage-%E2%89%A598%25-brightgreen)](https://github.com/wop-platform/wop-typescript-sdk) [![Gherkin](https://img.shields.io/badge/bdd-15%20scenarios-orange)](tests/features/merchant-journey.feature) ![CodeRabbit Pull Request Reviews](https://img.shields.io/coderabbit/prs/github/wop-platform/wop-typescript-sdk?utm_source=oss&utm_medium=github&utm_campaign=wop-platform-foss&utm_content=badge)


Official merchant-side TypeScript SDK for the WOP gateway: encapsulates the protocol core
(structured signing, body digest, L2 digital envelope, signature verification & decryption)
so merchants can integrate securely without knowing canonicalRequest, suite derivation,
or wire byte formats.

- **Zero runtime dependencies**: all cryptography via WebCrypto (`globalThis.crypto`, Node ≥20 / browser secure context)
- **Protocol core + pluggable transport**: built-in native `fetch` adapter; `axios` shipped as a peer adapter behind a separate entry point
- **CI-verified compatibility matrix**: Node 20–24 × axios 1.0–latest × TypeScript **5.0–7.0** (type-consumer floor 5.0, forward-probing to the latest major), published artifacts checked across ESM/CJS × node10/node16/bundler resolutions + API snapshot gate
- **Coverage gate: line / branch / function / statement all ≥98%** (`pnpm coverage`; actual figures come from that command's output), byte-level anchored to golden test vectors

## Supported algorithm suites

| securityReq | Signature | Message (L2) | Key wrap | Digest |
|---|---|---|---|---|
| `WOP-RSA3072-SHA256` | SHA256withRSA | AES-256-GCM | RSA-3072-OAEP (dual SHA-256) | SHA-256 |
| `WOP-RSA4096-SHA256` | SHA256withRSA | AES-256-GCM | RSA-4096-OAEP (dual SHA-256) | SHA-256 |
| `WOP-SM2-SM3` | ❌ Not yet supported (see roadmap below) | | | |

Passing `WOP-SM2-SM3` throws `WopError('SM2-SM3 套件暂未支持，见 README 路线图')`.

### SM (Chinese national cryptography) roadmap

Per the unified WOP SDK spec (decision Q7), the first TypeScript release ships RSA suites only.
The SM2-SM3 national-crypto suite is on the roadmap and will arrive as a pure TypeScript
implementation (SM2 / SM3 / SM4-GCM) in a later release, extending the suite matrix without breaking the API.

## Quick start

```bash
npm install @wanlianyida/wop-typescript-sdk
```

```ts
import { WopClient } from '@wanlianyida/wop-typescript-sdk'; // or require('@wanlianyida/wop-typescript-sdk')

const client = new WopClient({
  appKey: 'your-app-key',
  suite: 'WOP-RSA2048-SHA256',        // securityReq
  merchantPrivateKey: '...',           // merchant private key (PKCS#8)
  platformPublicKey: '...',            // platform public key (X.509 SPKI)
  gatewayBaseUrl: 'https://gw.example.com',
});

// L0 plaintext request + automatic response verification/decryption
const resp = await client.send('POST', '/v1/order/create', { amount: 100 }); // objects are JSON-encoded for you
if (resp.ok) {
  console.log(resp.plaintext);         // verified + decrypted response plaintext
}

// Callback verification (canonical URI is the callback URL's path)
const result = await client.verifyCallback(callbackHeaders, callbackBody, callbackUrl);
```

## Key preparation (D12 formats)

| Key | Format | Usage |
|---|---|---|
| Merchant private key | **PKCS#8 DER, Base64** (PEM or single-line Base64/Base64url accepted) | Request signing (SHA256withRSA) + response DEK unwrap (RSA-OAEP) |
| Platform public key | **X.509 SubjectPublicKeyInfo DER, Base64** (same) | Response/callback verification + request DEK wrap |

- RSA key length must match the suite (3072/4096); signatures are fixed-length 512 / 683 chars (base64url)
- PEM wrappers (`-----BEGIN PRIVATE KEY-----`) are stripped automatically; key material is equivalent

## L0 / L2 examples

```ts
// L0: signature only, body sent in plaintext
// body: strings are sent verbatim; objects / arrays / class instances are JSON-encoded locally (UTF-8; Date uses the +08:00 wall clock, see encoding rules below)
// no body: omitted, undefined, null, or "" (JS callers) — the digest header is absent (D2)
const draft = await client.buildRequest('POST', '/v1/order/create', body);
// draft.headers → send yourself; draft.wireBody → the normalized wire string

// L2: full digital envelope (AES-256-GCM + RSA-OAEP wrapped DEK)
const draftL2 = await client.buildRequest('POST', '/v1/order/create', body, { level: 'L2' });
// draftL2.wireBody = {"encrypted":"<base64url(ct||tag)>"}; headers include x-wop-encrypt: L2;dek=…

// GET without body: x-wop-content-digest is absent by design (D2)
// Note: paths containing `?` are rejected at build time (see Breaking changes)
const draftGet = await client.buildRequest('GET', '/v1/order/query');

// Use axios transport (optional peer)
import { AxiosTransport } from '@wanlianyida/wop-typescript-sdk/axios';
client.setTransport(new AxiosTransport());
```

> **DTO encoding rules (wop-specs appendix O6)**:
>
> - `Date` renders the +08:00 wall clock as `yyyy-MM-dd HH:mm:ss`, appending `.SSS` (milliseconds; finer parts truncated) when sub-second is nonzero. Output does not depend on the process time zone; format pure dates as strings yourself.
> - `NaN` / `Infinity`, `BigInt`, function / symbol values (object properties, array entries, `toJSON` results), cyclic references, and invalid dates or +08:00 wall-clock years outside 0001–9999 throw a `configuration` `WopError` at build time (no signing, no network I/O).
> - Objects whose content lives only in internal slots throw the same error: non-empty `Map` / `Set`, `WeakMap` / `WeakSet`, `RegExp`, `Error` (including subclasses), `Promise`, and `ArrayBuffer` / `SharedArrayBuffer` / `DataView` with a non-zero byte length. Convert them to plain objects or arrays first, or serialize yourself and pass the string as body.
> - Everything else matches the platform `JSON.stringify`: empty objects, empty arrays, empty `Map` / `Set` and zero-byte buffers encode as `{}` / `[]`, never an error; `undefined` properties are dropped (array entries become `null`) and symbol keys are ignored; `TypedArray` and `Buffer` keep the platform `JSON.stringify` behavior; binary floats keep their shortest round-trip form.
> - **JS number limits**: `Number` is IEEE-754 double; integers beyond 2^53−1 and fixed decimal digits are already lost before entering the SDK. Send exact numbers as string fields, or serialize yourself and pass the string as body (strings are sent verbatim, never JSON-encoded).

## ISV sub-merchant identity (optional, D-13)

When calling business APIs on behalf of a sub-merchant, pass `subMchId` per request
(value = the sub-merchant's `plf_co_id`):

```ts
const draft = await client.buildRequest('POST', '/v1/order/create', body, {
  subMchId: 'PLF-SUB-001',
});
```

The SDK writes `x-wop-sub-mch-id` and includes it in the `x-wop-sign` signedHeaders. Leading/trailing
only leading/trailing ASCII spaces are trimmed (control characters such as tab/newline are rejected at build time, even at the edges); printable ASCII only (0x20–0x7E), no internal whitespace, trimmed length ≤128;
violations throw `configuration` at build time. Omitting it keeps the app's own identity: the header is
absent and behavior is byte-identical to earlier versions (AC-20).

**Gateway prerequisite**: the gateway must run the ISV D-13 build with the gray gate open for the app
(and the app must be an ISV app, `app_type=20`); until then the header is ignored and the request runs
under the app's own identity — do not enable it early. Browser deployments with an exact CORS allowlist must add
`x-wop-sub-mch-id` to `Access-Control-Allow-Headers`.

## Select an API environment or version

Set `apiEnv` to `prod`, `gray`, or `draft`, or pass an API version number from 1 to 2147483647 such as `{ apiVer: 8 }`.
The options are mutually exclusive (passing both throws `configuration` at build time). Merchants can select draft and gray environments directly. The SDK adds `x-wop-api-env` or `x-wop-api-ver` after signing. Neither header is signed.
Omit both to keep the default routing. Neither option changes the gateway address or API path.
Browser deployments with an exact CORS allowlist must add `x-wop-api-env` and `x-wop-api-ver` to `Access-Control-Allow-Headers`.

## Vector self-test (conformance)

`tests/fixtures/crypto-vectors.json` is fetched by `tests/fetch-pinned.mjs` from the upstream source at a pinned ref (verified by sha256), never committed, and must not be hand-edited.
Run the conformance suite (byte-level RSA assertions + SM "must-reject" negative tests):

```bash
git clone https://github.com/wop-platform/wop-typescript-sdk
cd wop-typescript-sdk
pnpm install
pnpm test          # full suite (includes vector conformance)
pnpm coverage      # coverage report (line+branch ≥98% gate; actual figures from the output)
```

Vector coverage: RSA2048/3072/4096 signatures, OAEP wrap/unwrap (including the MGF1-SHA-1 trap negative vector),
AES-256-GCM with fixed IV, SHA-256 digest and digest-header format rules (D2 single space / lowercase hex /
cross-family rejection / strict unpadded base64url).

## Error handling & fuzzing (I7)

| Category | External semantics | Example |
|---|---|---|
| Parse / support / integrity / consistency | **Explicit** (aids integration debugging) | `securityReq 格式错误…`, `摘要不匹配…`, `DEK alg 与套件族不符…` |
| Signature / decryption | **Fuzzy** (oracle-safe) | uniform `签名验证失败` / `解密失败`; no detail on tag failure, key mismatch, etc. |
| System | `系统繁忙，请稍后重试` | missing keys, no WebCrypto runtime |

`WopError` carries a `category` field (`parse` / `unsupported` / `integrity` / `signature` / `decrypt` / `consistency` / `system`).

## License

MIT © wop-platform
