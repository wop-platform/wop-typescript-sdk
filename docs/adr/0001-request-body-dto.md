# ADR: 请求体支持 DTO，经平台 JSON.stringify 归一为 wire 字符串

- 状态: Accepted（PR #77）
- 基线: `163d899`
- 范围: `src/client.ts` 的 `normalizeBody` 与 `buildRequest`、`execute`、`send` 的 body 参数，`tests/body-dto.spec.ts`

## 背景与裁决

商户此前必须自行 `JSON.stringify`，再把字符串传给 `buildRequest`、`execute`、`send`。

**裁决**：body 参数放宽为 `string | object`。`normalizeBody` 在本地把 body 归一为 wire 字符串，归一结果进入既有签名、摘要、L2 加密链路。body 分三类：

- none：省略、`undefined`、`null`、`""` 归为无 body，`x-wop-content-digest` 头缺席（附录 O1 引 D2）。
- raw：`string` 按 UTF-8 原文上线，不包裹 JSON 引号。
- value：其余对象（普通对象、class 实例、数组）经 `JSON.stringify` 编码为 UTF-8 JSON。digest 与 L2 加密覆盖编码后的字节，之后与 raw 走同一条链路。

跨语言契约见 wop-specs `docs/specs/wop-sdk-spec.md` 附录 O，该附录经 wop-specs PR #33 并入 main。

**不做**：

- 不改 `verifyResponse`、`verifyCallback`，响应侧只收原始字符串，不做 DTO 解码。
- 不改既有 string 调用方的线上字节、头与签名结果。
- 不新增跨语言黄金向量，不承诺各语言 JSON 字节相等。

### body 类型为何是 `string | object`，不是 `unknown`

`undefined` 由可选参数 `body?: string | object` 表达。`null` 不在静态类型内，JS 调用方会传入。`normalizeBody` 的 `body === null` 分支把它归为无 body，与其余五语言的 `null`、`nil`、`None` 同义。这是刻意保留的宽松点。

附录 O4 把 TS 的输入集合定为 `string | object`，`unknown` 会把这个集合放宽到原始值。静态类型是唯一的类型门槛，运行时不复查类型。TS 调用方传 number、boolean 会被编译器拦截。JS 调用方绕过静态类型传入 number、boolean 时，`normalizeBody` 不拒绝，按 value 编码，例如 `true` 编码为 `"true"`。测试以 `null as unknown as undefined` 调用 `buildRequest` 覆盖 null 路径。

### 为何用平台 `JSON.stringify`

`JSON.stringify` 是 ECMAScript 内建，Node 与浏览器都有，SDK 不为编码新增依赖。

`JSON.stringify` 有两种失败形态，`normalizeBody` 分两处处理。循环引用、BigInt 让它抛出 TypeError，`catch` 把它包成 `WopError` 并保留 cause。函数、symbol 让它返回 `undefined`，独立的分支直接构造 `WopError`。两个分支各自抛错，异常不做控制流。两种错误的 `WopError` 消息都点名原因（O2）。

### 为何 `""` 归无 body，`"[]"` 与 `"{}"` 不是

字符串一律按原文上线，SDK 不解析字符串内容。`""` 沿用既有口径，空串等同无 body（D2）。`"[]"`、`"{}"`、`"null"` 是非空字符串，按 raw 上线并产 digest。

### 为何编码失败与 L2 无 body 都是 `configuration` 类

两种错误都发生在签名与任何网络 IO 之前，原因是调用方的输入，不是线上的协议格式。§2.2 把 `parse` 限定为 header、信封、线上编码格式错误。两处都显式写 `configuration`，不依赖 `WopError` 构造器默认的 `parse`。商户按 category 编程时，`configuration` 表示请求尚未发出、改输入即可修正。

O5 拒绝 L2 与 none 的组合，是因为降级为明文直传属于静默降级。编码失败的口径见 O2。

## 证据

`tests/body-dto.spec.ts` 的 10 个用例覆盖三类输入、三种编码失败（循环引用、BigInt、函数）与 L2 组合。digest 断言用 `node:crypto` 在测试内独立计算，不复用 SDK 的 `computeDigestHeader`。复跑命令：

```bash
pnpm exec vitest run tests/body-dto.spec.ts
```
