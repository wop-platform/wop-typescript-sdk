import { WopError } from '../error';

/** K20：HTTPS 绝对 URL，拒绝 query/fragment */
export function validateGatewayUrl(value: string | null | undefined, fieldName: string): string {
  if (value == null || value.trim() === '') {
    throw new WopError(`${fieldName} 不是合法 URL`, 'configuration');
  }
  const trimmed = value.trim();
  // 含 @ 的地址可能带凭据，解析不出 host 时不回显；不含 @ 的照旧回显原地址
  const hasAt = trimmed.includes('@');
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new WopError(`${fieldName} 不是合法 URL${hasAt ? '' : `: ${trimmed}`}`, 'configuration');
  }
  if (!url.hostname && hasAt) {
    throw new WopError(`${fieldName} 不是合法 URL`, 'configuration');
  }
  // WHATWG URL 会吞掉空 user-info（https://@host）与仅密码分隔符（https://:@host），需回看原串 authority；
  // 它解析前先去首部控制符、删制表/换行，scheme 后的斜杠与反斜杠个数不限，回看时同样处理
  const raw = trimmed.replace(/^[\u0000-\u0020]+|[\t\n\r]/g, '');
  const hasDoubleSlash = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
  const rawAuthority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(raw)?.[1] ?? '';
  const rawUserInfo = /^[a-z][a-z0-9+.-]*:[/\\]*([^/?#]*)@/i.exec(raw)?.[1] ?? '';
  const hasUserInfo = url.username !== '' || url.password !== '' || rawUserInfo !== '';
  // 规格第 234 行：解析不出非空 host 且原串含 @ 时不回显地址
  const noEcho = hasAt && (!hasDoubleSlash || rawAuthority === '');
  const echo = (): string => {
    if (noEcho) return '';
    if (!hasUserInfo) return `: ${trimmed}`;
    url.username = '';
    url.password = '';
    return `: ${url.href}`;
  };
  if (url.protocol !== 'https:') {
    throw new WopError(`${fieldName} 须为 HTTPS 绝对 URL${echo()}`, 'configuration');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new WopError(`${fieldName} 不得含 query 或 fragment${echo()}`, 'configuration');
  }
  // 同样把单个 / 或 \ 当 //（https:/gw 与 https:\\gw 都解析成功），scheme 后没有真正的 // 即按解析失败处理；
  // 顺序照 Java 基准：scheme / query 判定在前
  const notUrl = (): string => `${fieldName} 不是合法 URL${hasAt ? '' : `: ${trimmed}`}`;
  if (!hasDoubleSlash) {
    throw new WopError(notUrl(), 'configuration');
  }
  if (hasUserInfo) {
    throw new WopError(`${fieldName} 不得含 user-info: ${url.hostname}`, 'configuration');
  }
  // WHATWG 跳过 `//` 后任意多斜杠/反斜杠，且把 authority 里的 \ 当 / 归一；按原文回看拒绝空 host 与 authority 反斜杠
  if (rawAuthority === '' || rawAuthority.includes('\\')) {
    throw new WopError(notUrl(), 'configuration');
  }
  let normalized = `https://${url.hostname.toLowerCase()}`;
  if (url.port) {
    normalized += `:${url.port}`;
  }
  normalized += url.pathname;
  if (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/** §7.7 API path 语法校验 */
export function validateApiPath(path: string): void {
  // JS 调用方可能传入 null/undefined 等非字符串（Sourcery CR）：先做运行时类型防护，
  // 抛 SDK 定义的 WopError 而非原生 TypeError
  if (typeof path !== 'string' || !path) {
    throw new WopError('请求路径为空', 'configuration');
  }
  // 控制字符扫描须先于任何回显原值的错误：否则 CR/LF/<0x20/0x7F 可通过校验并在签名后的日志行伪造条目
  for (const ch of path) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x20 || cp === 0x7f) {
      // 不回显原值，只回显码点（防错误信息本身被注入）
      throw new WopError(
        `path 含控制字符（码点 U+${cp.toString(16).toUpperCase().padStart(4, '0')}），已拒绝`,
        'configuration',
      );
    }
  }
  // 绝对 URL 检查须先于 / 前缀检查，否则对 "https://..." 永远只报前缀错
  if (/^https?:/i.test(path)) {
    throw new WopError(`path 不得为绝对 URL: ${path}`, 'configuration');
  }
  if (!path.startsWith('/')) {
    throw new WopError(`path 须以 / 开头: ${path}`, 'configuration');
  }
  if (path.startsWith('//')) {
    throw new WopError(`path 不得 // 开头: ${path}`, 'configuration');
  }
  if (path.includes('?') || path.includes('#')) {
    throw new WopError(`path 不得含 query 或 fragment: ${path}`, 'configuration');
  }
}

/** §7.7 字符串拼接 serverRoot + path */
export function joinUrl(serverRoot: string, path: string): string {
  validateApiPath(path);
  // validateApiPath 已保证 path 以 / 开头，无需再补前缀
  const root = serverRoot.endsWith('/') ? serverRoot.slice(0, -1) : serverRoot;
  return root + path;
}
