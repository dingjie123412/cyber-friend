/**
 * 统一的请求封装：任何接口返回 401（未登录/登录失效）时广播事件，
 * 由 App 统一回到登录页，避免每个调用点都写一遍判断。
 */
export const AUTH_EXPIRED_EVENT = 'auth:unauthorized';

export async function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const res = await fetch(input, init);
  if (res.status === 401) {
    window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
  }
  return res;
}
