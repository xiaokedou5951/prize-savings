/**
 * 统一日志入口：给每条输出加本地时间戳前缀，保证终端可读性与格式一致。
 * 用法：log(...) / warn(...) / error(...)，参数与 console 同名方法一致。
 * 不要在 keeper 其它模块里直接用 console.*，统一走这里，避免格式割裂。
 */

function now(): string {
  const d = new Date();
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function log(...args: unknown[]): void {
  console.log(`[${now()}]`, ...args);
}

export function warn(...args: unknown[]): void {
  console.warn(`[${now()}]`, ...args);
}

export function error(...args: unknown[]): void {
  console.error(`[${now()}]`, ...args);
}
