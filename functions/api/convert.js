/**
 * POST /api/convert - Create a new conversion link
 *
 * Request body:
 *   {
 *     "sourceUrl": "https://example.com/sub",      // required
 *     "targetFormat": "clash",                       // required: clash | singbox | base64 | plain
 *     "protocolFilter": ["vless-reality", "trojan"], // optional array (or string): ss | vmess | vless-tls | vless-reality | vless-xhttp | vless-ws | trojan | hysteria2 | tuic | anytls
 *     "customPath": "my-sub",                        // optional, auto-generated if omitted
 *     "name": "My Subscription"                      // optional display name
 *   }
 *
 * Response:
 *   {
 *     "id": "my-sub",
 *     "sourceUrl": "...",
 *     "targetFormat": "clash",
 *     "customPath": "my-sub",
 *     "subscriptionUrl": "/sub/my-sub",
 *     "name": "My Subscription",
 *     "createdAt": 1234567890
 *   }
 */

import { createLink, pathExists } from '../_lib/store.js';
import { sanitizePath, generateId, validatePublicUrl } from '../_lib/utils.js';
import { json, error, handleCORS } from '../_lib/response.js';
import { authenticate } from '../_lib/auth.js';

const VALID_FORMATS = ['clash', 'singbox', 'base64', 'plain'];
const VALID_PROTOCOLS = [
  'ss',
  'vmess',
  'vless-tls',
  'vless-reality',
  'vless-xhttp',
  'vless-ws',
  'trojan',
  'hysteria2',
  'tuic',
  'anytls',
];

export async function onRequestPost(context) {
  const { request, env } = context;

  const auth = await authenticate(request, env);
  if (!auth.ok) {
    if (auth.reason === 'locked') {
      return error(
        `密码错误次数过多，请 ${Math.ceil(auth.retryAfter / 60)} 分钟后再试`,
        429,
        { 'Retry-After': String(auth.retryAfter) }
      );
    }
    return error('Unauthorized: 访问密码错误或缺失', 401);
  }

  if (!env.SUBCONVERT_KV) {
    return error('KV namespace not configured. Set up SUBCONVERT_KV binding in wrangler.toml.', 500);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return error('Invalid JSON body');
  }

  const { sourceUrl, targetFormat, protocolFilter, customPath, name, userAgent } = body;

  // Validate required fields
  if (!sourceUrl || typeof sourceUrl !== 'string') {
    return error('sourceUrl is required');
  }

  // 长度上限：所有链接都存在单个 KV value 里，超限会撑爆 25MB 上限、
  // 让全部链接一起失效。
  if (sourceUrl.length > 2048) {
    return error('sourceUrl 过长（上限 2048 字符）', 400);
  }
  if (typeof name === 'string' && name.length > 200) {
    return error('name 过长（上限 200 字符）', 400);
  }
  if (typeof userAgent === 'string' && userAgent.length > 512) {
    return error('userAgent 过长（上限 512 字符）', 400);
  }

  // Validate URL format
  try {
    new URL(sourceUrl);
  } catch {
    return error('sourceUrl is not a valid URL');
  }

  // SSRF 防护：服务端会去抓这个地址，必须限制为公网 http(s)。
  // 抓取时（fetchSubscription）还会对重定向的每一跳再校验一次。
  const guard = validatePublicUrl(sourceUrl);
  if (!guard.ok) {
    return error(`sourceUrl 不允许：${guard.reason}`, 400);
  }

  // Validate target format
  if (!targetFormat || !VALID_FORMATS.includes(targetFormat)) {
    return error(`targetFormat must be one of: ${VALID_FORMATS.join(', ')}`);
  }

  // Validate optional protocol filter (supports array or comma-separated string)
  const rawFilters = Array.isArray(protocolFilter)
    ? protocolFilter
    : (typeof protocolFilter === 'string' && protocolFilter.trim()
      ? protocolFilter.split(',')
      : []);
  const normalizedProtocols = Array.from(new Set(
    rawFilters
      .filter(p => typeof p === 'string')
      .map(p => p.trim().toLowerCase())
      .filter(Boolean)
  ));
  const invalidProtocol = normalizedProtocols.find(p => !VALID_PROTOCOLS.includes(p));
  if (invalidProtocol) {
    return error(`Invalid protocolFilter "${invalidProtocol}". Must be one of: ${VALID_PROTOCOLS.join(', ')}`, 400);
  }

  // Sanitize and validate custom path
  const rawPath = customPath ? String(customPath).trim() : '';
  let path = rawPath ? sanitizePath(rawPath) : generateId(8);

  // Reject unsupported characters explicitly instead of silently
  // generating a random path. Spaces are allowed (auto → hyphen).
  // 不允许 "/"（路由只有单段，含斜杠的链接必然 404）和 "."（会产生
  // "." / ".." 这类畸形路径，浏览器还会对 URL 做规范化，导致链接对不上）。
  if (rawPath && !/^[a-zA-Z0-9\-_ ]+$/.test(rawPath)) {
    return error(
      '自定义路径仅支持英文、数字、连字符、下划线（空格会自动转为连字符）；不支持斜杠和点，请修改或留空由系统自动生成',
      400
    );
  }

  if (!path) {
    path = generateId(8);
  }

  // Check if path already exists
  if (await pathExists(env.SUBCONVERT_KV, path)) {
    return error(`Path "${path}" already exists. Choose a different one.`, 409);
  }

  // Create the link
  let link;
  try {
    link = await createLink(env.SUBCONVERT_KV, {
      sourceUrl,
      targetFormat,
      protocolFilter: normalizedProtocols,
      customPath: path,
      name: name || '',
      userAgent: userAgent || '',
    });
  } catch (e) {
    return error(e.message || 'Failed to create link', 400);
  }

  // Build the subscription URL
  const url = new URL(request.url);
  const subscriptionUrl = `${url.origin}/sub/${path}`;

  return json({
    ...link,
    subscriptionUrl,
  });
}

export async function onRequestOptions() {
  return handleCORS();
}
