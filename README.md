# wop-typescript-sdk

[![npm](https://img.shields.io/npm/v/@wanlianyida%2Fwop-typescript-sdk)](https://www.npmjs.com/package/@wanlianyida/wop-typescript-sdk) [![Release](https://img.shields.io/github/v/release/wop-platform/wop-typescript-sdk)](https://github.com/wop-platform/wop-typescript-sdk/releases)
[![CI](https://github.com/wop-platform/wop-typescript-sdk/actions/workflows/ci.yml/badge.svg)](https://github.com/wop-platform/wop-typescript-sdk/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/github/license/wop-platform/wop-typescript-sdk)](LICENSE)
[![Node 20+](https://img.shields.io/badge/node-20%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/) [![Coverage](https://img.shields.io/badge/coverage-%E2%89%A598%25-brightgreen)](https://github.com/wop-platform/wop-typescript-sdk) [![Gherkin](https://img.shields.io/badge/bdd-15%20scenarios-orange)](tests/features/merchant-journey.feature) ![CodeRabbit Pull Request Reviews](https://img.shields.io/coderabbit/prs/github/wop-platform/wop-typescript-sdk?utm_source=oss&utm_medium=github&utm_campaign=wop-platform-foss&utm_content=badge)


> **WOP · 万联易达开放平台** 官方 TypeScript SDK —— 协议与黄金向量真源：[wop-specs](https://github.com/wop-platform/wop-specs)

WOP 商户侧官方 TypeScript SDK：封装协议核心（结构化签名 / 报文摘要 / L2 数字信封 / 验签解密），
使商户无需理解 canonicalRequest、套件推导与线上字节格式即可安全对接 WOP 网关。

- 协议真源：[crypto-strategy-spec.md](https://github.com/wop-platform/wop-specs/blob/main/crypto/crypto-strategy-spec.md)（v0.3-reviewed）+ [wop-sdk-spec.md](https://github.com/wop-platform/wop-specs/blob/main/sdk/wop-sdk-spec.md)（v1.0-ratified）
- 向量真源：[crypto-vectors.json](https://github.com/wop-platform/wop-specs/blob/main/crypto/crypto-vectors.json)（本仓 fixture 由 `tests/fetch-pinned.mjs` 按 ref+sha256 拉取、不落库，禁手改）
- **零运行时依赖**：全部密码学走 WebCrypto（`globalThis.crypto`，Node ≥20 / 浏览器安全上下文）
- **协议核心 + 可插拔传输**：`fetch` 原生适配器内置，`axios` 以 peer 适配器独立入口交付
- **兼容性矩阵 CI 验证**：Node 20–24 × **Linux / macOS / Windows** × axios 1.0–latest × TypeScript **5.0–7.0**（类型消费下界 5.0，前瞻至最新大版本），发布物 ESM/CJS × node10/node16/bundler 四解析模式 + API 快照门禁
- **覆盖率门禁：行 / 分支 / 函数 / 语句均 ≥98%**（`pnpm coverage`，实际值以该命令输出为准），黄金测试向量字节级锚定

## 支持的算法套件

| securityReq | 签名 | 报文加密（L2） | 密钥包装 | 摘要 |
|---|---|---|---|---|
| `WOP-RSA2048-SHA256` | SHA256withRSA | AES-256-GCM | RSA-2048-OAEP（双 SHA-256） | SHA-256 |
| `WOP-RSA3072-SHA256` | SHA256withRSA | AES-256-GCM | RSA-3072-OAEP（双 SHA-256） | SHA-256 |
| `WOP-RSA4096-SHA256` | SHA256withRSA | AES-256-GCM | RSA-4096-OAEP（双 SHA-256） | SHA-256 |
| `WOP-SM2-SM3` | ❌ 暂未支持（见下方路线图） | | | |

传入 `WOP-SM2-SM3` 会抛出 `WopError('SM2-SM3 套件暂未支持，见 README 路线图')`。

### 国密路线图

按 WOP SDK 统一规格（Q7 裁决），TypeScript 首版仅实现 RSA 套件；SM2-SM3 国密套件已列入路线图，
将以纯 TypeScript 实现（SM2 / SM3 / SM4-GCM）在后续版本交付，届时保持 API 兼容，仅扩展套件矩阵。

## 快速开始

```bash
npm install @wanlianyida/wop-typescript-sdk
```

```ts
import { WopClient } from '@wanlianyida/wop-typescript-sdk'; // 或 require('@wanlianyida/wop-typescript-sdk')

const client = new WopClient({
  appKey: 'your-app-key',
  suite: 'WOP-RSA2048-SHA256',        // securityReq
  merchantPrivateKey: '...',           // 商户私钥（PKCS#8）
  platformPublicKey: '...',            // 平台公钥（X.509 SPKI）
  gatewayBaseUrl: 'https://gw.example.com',
});

// L0 明文请求 + 自动验签解密响应
const resp = await client.send('POST', '/v1/order/create', { amount: 100 }); // 对象自动 JSON 编码
if (resp.ok) {
  console.log(resp.plaintext);         // 已验签 + 已解密的响应明文
}

// 回调验签（canonical 的 URI 取回调 URL 的 path）
const result = await client.verifyCallback(callbackHeaders, callbackBody, callbackUrl);
```

## 密钥准备（D12 格式）

| 密钥 | 格式 | 说明 |
|---|---|---|
| 商户私钥 | **PKCS#8 DER 的 Base64**（PEM 或单行 Base64/Base64url 均可） | 请求加签（SHA256withRSA）+ 响应 DEK 解包（RSA-OAEP） |
| 平台公钥 | **X.509 SubjectPublicKeyInfo DER 的 Base64**（同上） | 响应/回调验签 + 请求 DEK 包装 |

- RSA 密钥长度必须与套件一致（3072/4096），签名定长 512 / 683 字符（base64url）
- PEM 包装（`-----BEGIN PRIVATE KEY-----`）会被自动剥离，密钥材料等价

## L0 / L2 示例

```ts
// L0：仅签名，body 明文上送
// body：字符串按原文发送；对象 / 数组 / class 实例由 SDK 本地编码为 UTF-8 JSON（Date 按 +08:00 墙钟，见下方编码规则）
// 无 body：省略、undefined、null、""（JS 调用方）——digest 头随之缺席（D2）
const draft = await client.buildRequest('POST', '/v1/order/create', body);
// draft.headers → 自行携带发送；draft.wireBody → 归一后的 wire 字符串

// L2：全文数字信封（AES-256-GCM + RSA-OAEP 包 DEK）
const draftL2 = await client.buildRequest('POST', '/v1/order/create', body, { level: 'L2' });
// draftL2.wireBody = {"encrypted":"<base64url(ct||tag)>"}；headers 含 x-wop-encrypt: L2;dek=…

// GET 无 body：x-wop-content-digest 自动缺席（D2）
// 当前版本 path 不支持 query 参数：含 ? 的 path 会在构造期直接抛错（见下方「破坏性变更」）
const draftGet = await client.buildRequest('GET', '/v1/order/query');

// 使用 axios 传输（peer 可选）
import { AxiosTransport } from '@wanlianyida/wop-typescript-sdk/axios';
client.setTransport(new AxiosTransport());
```

> **DTO 编码规则（wop-specs 附录 O6）**：
>
> - `Date` 按 +08:00 墙钟输出 `yyyy-MM-dd HH:mm:ss`，亚秒非零时追加 `.SSS`（毫秒，更细部分截断），与运行进程时区无关；纯日期请自行格式化为字符串。
> - `NaN` / `Infinity`、`BigInt`、值为 function / symbol 的属性与数组元素（含 `toJSON` 的返回值）、循环引用、无效或 +08:00 墙钟年份不在 0001–9999 的 `Date`，在构造期抛 `configuration` 类 `WopError`（不签名、不联网）。
> - 内容只在内部状态的对象同样抛错：非空 `Map` / `Set`、`WeakMap` / `WeakSet`、`RegExp`、`Error`（含子类）、`Promise`、字节数非零的 `ArrayBuffer` / `SharedArrayBuffer` / `DataView`。请先转成普通对象或数组，或自行序列化后以字符串传 body。
> - 其余值同平台 `JSON.stringify`：空对象、空数组、空 `Map` / `Set`、零字节缓冲区编码为 `{}` / `[]`，不报错；值为 `undefined` 的属性被省略（数组内落 `null`），symbol 键被忽略；`TypedArray` 与 `Buffer` 维持平台 `JSON.stringify` 行为；二进制浮点保持最短往返表示。
> - **JS 数值限制**：`Number` 是双精度浮点，超过 2^53−1 的整数与固定小数位在进入 SDK 前已失真。需要精确数值时以 string 字段传入，或自行序列化后以字符串传 body（字符串按原文直发，不经 JSON 编码）。

## ISV 子商户身份（可选，D-13）

代子商户调用业务 API 时，按请求传 `subMchId`（值 = 子商户 `plf_co_id`）：

```ts
const draft = await client.buildRequest('POST', '/v1/order/create', body, {
  subMchId: 'PLF-SUB-001',
});
```

SDK 自动写入 `x-wop-sub-mch-id` 并纳入 `x-wop-sign` 的 signedHeaders。仅首尾 **ASCII 空格**
会被 trim；控制字符（含 `\t`、换行）即便出现在首尾也在构造期拒绝，不会被 trim 掉。
值须为可打印 ASCII（0x20–0x7E）、不得含内部空格、trim 后长度 ≤128，违规抛 `configuration`。
不传 = 应用自身身份：头缺席，行为与旧版逐字节一致（AC-20）。

**网关前置**：需网关已部署 ISV D-13 版本且该应用灰度放行，才会按子商户身份鉴权；
在此之前携带该头会被网关忽略（按应用自身身份执行），请勿在网关就绪前启用。使用 CORS 精确
allowlist 的浏览器侧部署须在 `Access-Control-Allow-Headers` 中追加 `x-wop-sub-mch-id`。

## 指定 API 环境或版本

请求选项可传 `{ apiEnv: 'prod' }`、`{ apiEnv: 'gray' }` 或 `{ apiEnv: 'draft' }` 指定环境，或传 `{ apiVer: 8 }` 指定 API 业务版本号（1 至 2147483647），请勿填写版本记录 ID。
两项互斥（同时传入在构造期抛 `configuration`）。商户可自行指定草稿或灰度环境。SDK 完成签名后追加 `x-wop-api-env` 或 `x-wop-api-ver`，两个头均不参与签名。均省略时使用原有路由，网关地址和 API 路径保持不变。
使用 CORS 精确 allowlist 的浏览器侧部署须在 `Access-Control-Allow-Headers` 中追加 `x-wop-api-env`、`x-wop-api-ver`。

## 破坏性变更

- **path 含 `?` 从「拆分入 canonical」改为构造期拒绝**：`buildRequest` / `send` / `execute` 对含 `?` 或 `#` 的 path 直接抛错（configuration 类）。网关 canonical 本就不支持 query 参数，fail-fast 早于签名与发送；带筛选条件的接口请改用 body 表达。
- **错误类目 `system` → `configuration` 及文案变更**：path 校验类错误（空 path、非 `/` 前缀、`//` 前缀、绝对 URL、含控制字符 CR/LF/NUL/DEL 等 <0x20/0x7F——错误信息只回显码点、不回显原值）由 system 调整为 configuration，文案同步变更。按 `category === 'system'` 做可重试判定的调用方需更新分支。
- **新增恒定请求头 `x-wop-request-id`**（恒存在、恒不入签，wop-specs 附录 I）：使用 CORS 精确 allowlist 的浏览器侧部署须在 `Access-Control-Allow-Headers` 中追加该头，否则预检（OPTIONS）失败、请求无法发出。
- **含非空 user-info 的网关地址改为拒绝**：`serverRoot`、`backupServerRoots` 与请求级 `serverRoot` 覆盖此前被接受（凭据被静默剥离），现在一律抛 `configuration` 类错误（空 user-info 如 `https://@host` 仍放行，仅密码分隔符 `https://:@host` 拒绝）。抛错时机不同：JSON 配置加载、`buildConfig` / `validateAndNormalize` 与 `backupServerRoots`（含 `WopClient.fromConfig` 构造期）即抛；程序化传入的 `serverRoot` 构造时不校验，首次 `execute` / `send` 才抛；请求级覆盖在调用期抛。
- **网关地址拒绝文案不再回显凭据**：含 user-info 的拒绝只报 host（`<字段> 不得含 user-info: <host>`，不含凭据、端口与 path）；非 HTTPS、含 query / fragment 的拒绝回显剥离凭据后的地址（解析器归一后的形式，如 `https://gw.example.com/?x=1`）；地址无法解析或解析不出 host 时，原串含 `@` 只报 `<字段> 不是合法 URL`，不含 `@` 的照旧回显原地址。
- **网关地址 `//` 后主机为空一律拒绝**：如 `https:///gateway`、`https://////gateway` 此前被 WHATWG 归一后放行，现在一律抛 `configuration` 类错误（`<字段> 不是合法 URL`；含 `@` 不回显原串，不含 `@` 回显 trimmed 原串）。
- **网关地址 authority 含反斜杠一律拒绝**：authority 按原文扫描（`scheme://` 后到首个 `/`、`?`、`#` 或结尾，`\` 不算分隔符），含 `\` 如 `https://host\evil.example.com/gateway`、`https://host\gateway\..\..\evil` 一律拒绝（WHATWG 会把 `\` 当 `/` 归一成另一路径；报错与回显规则同上）。
- **含 `@` 且 scheme 后没有 `//` 的地址不再回显**：非 HTTPS、含 query / fragment 的拒绝只报类别（`<字段> 须为 HTTPS 绝对 URL` / `<字段> 不得含 query 或 fragment`，去掉 `: <地址>` 后缀），不再回显解析器归一后的地址。

## 网关 Failover（§7.3）

配置 `backupServerRoots`（有序备用网关根）后，请求在**连接阶段失败**时按候选集切换：
候选集 = 主网关 + 备用网关（去重保序，host 小写、去默认端口、去尾斜杠后归一），
实际尝试次数 ≤ `1 + min(httpClient.maxRetryCount, 候选数 - 1)`。
签名覆盖 canonical URI（不含 host），同一份已签名请求可原样投递任一候选网关。

- **可重试（仅连接阶段失败）**：DNS 解析失败、连接被拒、主机/网络不可达（沿 cause 链取 `ECONNREFUSED` 等错误码判定）。
- **不重试**：读超时（body 已发出，防非幂等 POST 重复提交）、任何 HTTP 状态码、协议类错误；`TimeoutError` / `AbortError` 一律不重试（fetch 无法区分连接超时与读超时）。**浏览器环境无错误码 → 一律不重试**。
- **未配置备用网关**：单候选直接投递主网关，底层异常原样上抛（不发生 Failover）。
- **重试耗尽**：抛 `system` 类 `WopError`（cause = 最后一次异常），文案区分两种情形（K22）：
  - 全部候选已尝试：`全部网关地址不可用（已尝试 N 个）`
  - 因重试上限停止：`网关地址不可用（已尝试 N 个，已达重试上限 M）`

构造路径与 JSON 配置同口径校验（K11）：`maxRetryCount` 须为非负整数，`backupServerRoots` 逐项须为 HTTPS 绝对 URL（`serverRoot` 与 `backupServerRoots` 均拒绝含 user-info 的地址，空 user-info 如 `https://@host` 放行），违规构造期即拒（`configuration` 类；程序化传入的 `serverRoot` 例外，在首次请求时校验）。

### 请求级 serverRoot 覆盖（§6/K3）

`execute` / `send` 的 `options` 传 `serverRoot` 可把本次请求投递到指定网关（灰度、调试等场景），不影响全局配置：

```ts
const resp = await client.execute('POST', '/v1/order/create', body, {
  serverRoot: 'https://gray.example.com/gateway',
});
```

- 覆盖地址经与构造期相同的校验/归一化（HTTPS 绝对 URL、host 小写、去默认端口与尾斜杠、拒 query/fragment、拒含 user-info），非法值调用期即抛 `configuration` 类错误。
- 候选集整组替换为该地址：本笔不切备用网关、不重试，失败异常原样上抛（不产生 K22 文案）。
- 空/空白回退全局配置；不传时行为与不覆盖完全一致。

## 向量自测（conformance）

本仓 `tests/fixtures/crypto-vectors.json` 由 `tests/fetch-pinned.mjs` 按钉版（ref+sha256）从真源拉取，不落库、禁止手改。
克隆仓库后运行 conformance 套件（RSA 段字节级断言 + SM 段"必须拒"负测试）：

```bash
git clone https://github.com/wop-platform/wop-typescript-sdk
cd wop-typescript-sdk
pnpm install
pnpm test          # 全量测试（含向量 conformance）
pnpm coverage      # 覆盖率报告（行+分支 ≥98% 门禁，实际值见命令输出）
```

向量覆盖：RSA3072/4096 签名、OAEP 包装/解包（含 MGF1-SHA-1 陷阱负向量）、AES-256-GCM 定 IV、
SHA-256 摘要与 digest header 格式规则（D2 恰一空格 / 小写 hex / 跨族拒绝 / base64url 严格无填充）。

## 错误处理与模糊化（I7）

| 类别 | 对外语义 | 示例 |
|---|---|---|
| 解析 / 支持 / 完整性 / 一致性 | **明确**（帮助集成自查） | `securityReq 格式错误…`、`摘要不匹配…`、`DEK alg 与套件族不符…` |
| 验签 / 解密 | **模糊**（防 oracle） | 统一 `签名验证失败` / `解密失败`，不区分 tag 失败、密钥不符等细节 |
| 系统 | `系统繁忙，请稍后重试` | 密钥缺失、运行时缺 WebCrypto |

`WopError` 携带 `category` 字段（`parse` / `unsupported` / `integrity` / `signature` / `decrypt` / `consistency` / `system`）。

## 🧩 WOP 生态导航 | Ecosystem

| 类别 | 组件 |
|------|------|
| 协议与向量真源 | [wop-specs](https://github.com/wop-platform/wop-specs) —— crypto-strategy-spec · wop-sdk-spec · 黄金测试向量 |
| 官方 SDK（六语言） | [Java](https://github.com/wop-platform/wop-java-sdk) · [Go](https://github.com/wop-platform/wop-go-sdk) · [Python](https://github.com/wop-platform/wop-python-sdk) · [PHP](https://github.com/wop-platform/wop-php-sdk) · [.NET](https://github.com/wop-platform/wop-dotnet-sdk) · [TypeScript](https://github.com/wop-platform/wop-typescript-sdk) |
| 浏览器工作台 | [wop-web-tools](https://github.com/wop-platform/wop-web-tools) —— 密钥生成 · 报文联调 · 国密 · 六语言代码片段 |
| Agent 技能包 | [wop-skills](https://github.com/wop-platform/wop-skills) —— 零代码调用 · 联调对拍 · 62 错误码排错 |
| 平台服务（企业内部） | 统一接入网关 · 核心逻辑服务 · 回调服务 · 开发者门户 · 文档中心 |

## License

MIT © wop-platform
