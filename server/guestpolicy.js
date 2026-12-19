/**
 * guestpolicy.js —— 访客只读边界（HTTP GET 显式白名单 + WS 消息白名单）
 *
 * 访客只能读取 8 个可见页面所需的数据；其余 GET（Git/网络信息/回收站/审计）与所有写操作一律拒绝。
 */
'use strict';

const GUEST_HTTP_GET = [
  /^\/api\/tree$/,
  /^\/api\/file$/,
  /^\/api\/material$/,
  /^\/api\/docs$/,
  /^\/api\/docs\/[A-Za-z0-9_]+\/html$/,
  /^\/api\/share\/(?:list|info|download)$/,
  /^\/api\/team$/,
  /^\/api\/guest\/me$/,
];

const GUEST_WS_TYPES = new Set(['client:hello', 'ping', 'pong', 'run:history']);

function isGuestHttpAllowed(method, p) {
  if (method !== 'GET' && method !== 'HEAD') return false;
  const path = String(p || '').split('?')[0];
  return GUEST_HTTP_GET.some((re) => re.test(path));
}

function isGuestWsAllowed(type) {
  return GUEST_WS_TYPES.has(String(type || ''));
}

module.exports = { GUEST_HTTP_GET, GUEST_WS_TYPES, isGuestHttpAllowed, isGuestWsAllowed };
