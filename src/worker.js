/**
 * JPGE 社区后端
 * Cloudflare Worker + D1 (SQLite) + Web Crypto
 *
 * 安全模型：
 * - 密码使用 PBKDF2-SHA256（随机盐）存储，绝不保存明文。
 * - 登录后签发随机 256 位会话令牌，仅通过 HttpOnly / SameSite=Lax Cookie 传递；
 *   数据库中只保存令牌的 SHA-256 摘要。
 * - 所有权限判断都在服务端完成；关闭后的议题只有 role = 'admin' 的账号可以留言或重开。
 * - 所有 SQL 使用预编译参数绑定；所有写入执行服务端长度、格式与归属校验。
 */

const PBKDF2_ITERATIONS = 100000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_COOKIE = 'jpge_session';
const LIMITS = { email: 254, nickname: 20, passwordMin: 8, passwordMax: 128, title: 100, body: 4000, comment: 1000 };
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff'
};
// 微信站点管理员验证文件：由 Worker 直接提供，避免 Git 自动构建时丢失验证文件。
const WECHAT_VERIFY_PATH = '/b1c34f41c0005584321d1dfabf56b6c4.txt';
const WECHAT_VERIFY_CONTENT = '0a5dc2de4969b321da17574b4e31a2795db4b5d6';
const DUMMY_SALT = new Uint8Array([
  0x6a, 0x70, 0x67, 0x65, 0x2d, 0x64, 0x75, 0x6d, 0x6d, 0x79, 0x2d, 0x73, 0x61, 0x6c, 0x74, 0x21
]);

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...extraHeaders } });
}

function fail(status, message) {
  return json({ error: message }, status);
}

function nowMs() {
  return Date.now();
}

function normalizeEmail(raw) {
  return String(raw == null ? '' : raw).normalize('NFKC').trim().toLowerCase();
}

function isValidEmail(email) {
  if (!email || email.length > LIMITS.email) return false;
  if (email.includes('..') || /[\u0000-\u001f\u007f\s]/.test(email)) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

function normalizeDisplayName(raw) {
  return String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
}

function checkDisplayName(raw) {
  const value = normalizeDisplayName(raw);
  if (!value) return { ok: false, error: '请填写昵称。' };
  if (value.length > LIMITS.nickname) return { ok: false, error: `昵称最多 ${LIMITS.nickname} 个字符。` };
  const compact = value.toLowerCase().replace(/\s+/g, '');
  const reservedWords = ['管理员', '站长', '官方', '版主', '站务'];
  const reservedNames = ['admin', 'administrator', 'root', 'system', 'moderator', 'webmaster', 'official'];
  if (reservedWords.some((word) => compact.includes(word)) || reservedNames.includes(compact)) {
    return { ok: false, error: '昵称不能包含“管理员”“站长”等保留名称，请换一个昵称。' };
  }
  return { ok: true, value };
}

function checkPassword(password) {
  if (typeof password !== 'string') return { ok: false, error: '请输入密码。' };
  if (password.length < LIMITS.passwordMin) return { ok: false, error: `密码至少需要 ${LIMITS.passwordMin} 位字符。` };
  if (password.length > LIMITS.passwordMax) return { ok: false, error: `密码最多 ${LIMITS.passwordMax} 位字符。` };
  return { ok: true, value: password };
}

function checkTitle(raw) {
  const value = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (!value) return { ok: false, error: '请填写议题标题。' };
  if (value.length > LIMITS.title) return { ok: false, error: `标题最多 ${LIMITS.title} 个字符。` };
  return { ok: true, value };
}

function checkText(raw, kind) {
  const value = String(raw == null ? '' : raw).replace(/\r\n/g, '\n').trim();
  const limit = kind === 'comment' ? LIMITS.comment : LIMITS.body;
  const label = kind === 'comment' ? '留言' : '描述';
  if (!value) return { ok: false, error: kind === 'comment' ? '留言内容不能为空。' : '请填写议题的详细描述。' };
  if (value.length > limit) return { ok: false, error: `${label}最多 ${limit} 个字符。` };
  return { ok: true, value };
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function derivePasswordHash(password, saltBytes, iterations) {
  const material = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' }, material, 256
  );
  return bytesToHex(new Uint8Array(bits));
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return bytesToHex(new Uint8Array(digest));
}

function randomBytes(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function getCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return '';
}

function sessionCookie(request, token, maxAgeSeconds) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

function publicUser(row) {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function readJson(request) {
  const origin = request.headers.get('Origin');
  if (origin) {
    let expected;
    try { expected = new URL(request.url).origin; } catch { expected = ''; }
    if (origin !== expected) return { error: fail(403, '跨站请求被拒绝。') };
  }
  const type = request.headers.get('Content-Type') || '';
  if (!type.toLowerCase().startsWith('application/json')) {
    return { error: fail(415, '请求格式不正确，需要 JSON。') };
  }
  const length = Number(request.headers.get('Content-Length') || 0);
  if (length > 128 * 1024) return { error: fail(413, '请求内容过大。') };
  try {
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: fail(400, '请求内容不正确。') };
    return { body };
  } catch (err) {
    return { error: fail(400, '请求内容不是有效的 JSON。') };
  }
}

async function getAuth(request, env) {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token || token.length < 32 || token.length > 128) return null;
  const tokenHash = await sha256Hex(token);
  const now = nowMs();
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.display_name, u.role, u.created_at, u.updated_at, s.token_hash, s.expires_at
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`
  ).bind(tokenHash, now).first();
  if (!row) return null;
  return {
    user: { id: row.id, email: row.email, display_name: row.display_name, role: row.role, created_at: row.created_at, updated_at: row.updated_at },
    tokenHash,
    expiresAt: row.expires_at
  };
}

async function createSession(env, userId, request) {
  const token = bytesToBase64Url(randomBytes(32));
  const tokenHash = await sha256Hex(token);
  const now = nowMs();
  const expiresAt = now + SESSION_TTL_MS;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
    env.DB.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(tokenHash, userId, now, expiresAt)
  ]);
  return { token, cookie: sessionCookie(request, token, Math.floor(SESSION_TTL_MS / 1000)) };
}

/* ============================================================
 * 认证接口
 * ============================================================ */

async function handleRegister(request, env) {
  const parsed = await readJson(request);
  if (parsed.error) return parsed.error;
  const { email: rawEmail, nickname, password } = parsed.body;
  const email = normalizeEmail(rawEmail);
  if (!isValidEmail(email)) return fail(400, '请输入有效的邮箱地址。');
  const name = checkDisplayName(nickname);
  if (!name.ok) return fail(400, name.error);
  const pwd = checkPassword(password);
  if (!pwd.ok) return fail(400, pwd.error);

  const existing = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  if (existing) return fail(409, '该邮箱已注册，请直接登录。');

  const saltBytes = randomBytes(16);
  const saltHex = bytesToHex(saltBytes);
  const hash = await derivePasswordHash(password, saltBytes, PBKDF2_ITERATIONS);
  const countRow = await env.DB.prepare('SELECT COUNT(*) AS total FROM users').first();
  let role = Number(countRow && countRow.total) === 0 ? 'admin' : 'member';
  const now = nowMs();
  let insertResult = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      insertResult = await env.DB.prepare(
        'INSERT INTO users (email, display_name, password_hash, password_salt, password_iterations, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(email, name.value, hash, saltHex, PBKDF2_ITERATIONS, role, now, now).run();
      break;
    } catch (err) {
      if (attempt === 0 && role === 'admin') {
        // 唯一索引保证并发注册时最多只有一个管理员；首个账号抢占失败后按普通成员重试。
        role = 'member';
        continue;
      }
      if (String(err && err.message || '').toLowerCase().includes('unique')) return fail(409, '该邮箱已注册，请直接登录。');
      throw err;
    }
  }
  if (!insertResult) return fail(500, '注册失败，请稍后重试。');
  const userId = Number(insertResult.meta.last_row_id);
  const session = await createSession(env, userId, request);
  return json({
    user: { id: userId, email, displayName: name.value, role, createdAt: now, updatedAt: now }
  }, 201, { 'Set-Cookie': session.cookie });
}

async function handleLogin(request, env) {
  const parsed = await readJson(request);
  if (parsed.error) return parsed.error;
  const email = normalizeEmail(parsed.body.email);
  const password = parsed.body.password;
  if (!isValidEmail(email) || typeof password !== 'string' || !password || password.length > LIMITS.passwordMax) {
    return fail(401, '邮箱或密码不正确。');
  }
  const row = await env.DB.prepare(
    'SELECT id, email, display_name, role, created_at, updated_at, password_hash, password_salt, password_iterations FROM users WHERE email = ?'
  ).bind(email).first();
  if (!row) {
    // 对不存在的邮箱也执行一次等价计算，避免通过响应时间枚举已注册邮箱。
    await derivePasswordHash(password, DUMMY_SALT, PBKDF2_ITERATIONS);
    return fail(401, '邮箱或密码不正确。');
  }
  const derived = await derivePasswordHash(password, hexToBytes(row.password_salt), Number(row.password_iterations));
  if (!timingSafeEqualHex(derived, row.password_hash)) return fail(401, '邮箱或密码不正确。');
  const session = await createSession(env, row.id, request);
  return json({ user: publicUser(row) }, 200, { 'Set-Cookie': session.cookie });
}

async function handleLogout(request, env) {
  const token = getCookie(request, SESSION_COOKIE);
  if (token) {
    const tokenHash = await sha256Hex(token);
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
  }
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(request, '', 0) });
}

async function handleMe(request, env) {
  const auth = await getAuth(request, env);
  return json({ user: auth ? publicUser(auth.user) : null });
}

/* ============================================================
 * 账号管理接口
 * ============================================================ */

async function handleUpdateProfile(request, env) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再继续。');
  const parsed = await readJson(request);
  if (parsed.error) return parsed.error;
  const name = checkDisplayName(parsed.body.displayName);
  if (!name.ok) return fail(400, name.error);
  const now = nowMs();
  await env.DB.prepare('UPDATE users SET display_name = ?, updated_at = ? WHERE id = ?').bind(name.value, now, auth.user.id).run();
  return json({ user: { ...publicUser(auth.user), displayName: name.value, updatedAt: now } });
}

async function handleChangePassword(request, env) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再继续。');
  const parsed = await readJson(request);
  if (parsed.error) return parsed.error;
  const { currentPassword, newPassword } = parsed.body;
  if (typeof currentPassword !== 'string' || !currentPassword) return fail(400, '请输入当前密码。');
  const pwd = checkPassword(newPassword);
  if (!pwd.ok) return fail(400, pwd.error);
  const row = await env.DB.prepare('SELECT password_hash, password_salt, password_iterations FROM users WHERE id = ?').bind(auth.user.id).first();
  if (!row) return fail(401, '账号不存在，请重新登录。');
  const currentHash = await derivePasswordHash(currentPassword, hexToBytes(row.password_salt), Number(row.password_iterations));
  if (!timingSafeEqualHex(currentHash, row.password_hash)) return fail(400, '当前密码不正确。');
  const saltBytes = randomBytes(16);
  const saltHex = bytesToHex(saltBytes);
  const hash = await derivePasswordHash(newPassword, saltBytes, PBKDF2_ITERATIONS);
  const now = nowMs();
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET password_hash = ?, password_salt = ?, password_iterations = ?, updated_at = ? WHERE id = ?').bind(hash, saltHex, PBKDF2_ITERATIONS, now, auth.user.id),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').bind(auth.user.id, auth.tokenHash)
  ]);
  return json({ ok: true });
}

/* ============================================================
 * 论坛接口
 * ============================================================ */

async function handleForum(request, env) {
  const [issuesResult, commentsResult] = await env.DB.batch([
    env.DB.prepare(
      `SELECT i.id, i.title, i.body, i.status, i.created_at, i.updated_at, i.closed_at,
              u.id AS author_id, u.display_name AS author_name, u.role AS author_role,
              c.id AS closed_by_id, c.display_name AS closed_by_name
       FROM issues i
       JOIN users u ON u.id = i.author_id
       LEFT JOIN users c ON c.id = i.closed_by
       ORDER BY i.created_at DESC, i.id DESC`
    ),
    env.DB.prepare(
      `SELECT c.id, c.issue_id, c.body, c.is_admin, c.created_at, c.parent_comment_id,
              u.id AS author_id, u.display_name AS author_name, u.role AS author_role
       FROM comments c
       JOIN users u ON u.id = c.author_id
       ORDER BY c.created_at ASC, c.id ASC`
    )
  ]);
  const commentsByIssue = new Map();
  for (const row of commentsResult.results || []) {
    const list = commentsByIssue.get(row.issue_id) || [];
    list.push({
      id: row.id,
      body: row.body,
      isAdmin: Boolean(row.is_admin),
      createdAt: row.created_at,
      parentId: row.parent_comment_id || null,
      author: { id: row.author_id, displayName: row.author_name, role: row.author_role }
    });
    commentsByIssue.set(row.issue_id, list);
  }
  const issues = (issuesResult.results || []).map((row) => ({
    id: row.id,
    number: row.id,
    title: row.title,
    body: row.body,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at || null,
    author: { id: row.author_id, displayName: row.author_name, role: row.author_role },
    closedBy: row.closed_by_id ? { id: row.closed_by_id, displayName: row.closed_by_name } : null,
    comments: commentsByIssue.get(row.id) || []
  }));
  return json({ issues, serverTime: nowMs() });
}

async function handleCreateIssue(request, env) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再提交议题。');
  const parsed = await readJson(request);
  if (parsed.error) return parsed.error;
  const title = checkTitle(parsed.body.title);
  if (!title.ok) return fail(400, title.error);
  const body = checkText(parsed.body.body, 'issue');
  if (!body.ok) return fail(400, body.error);
  const now = nowMs();
  const result = await env.DB.prepare(
    `INSERT INTO issues (title, body, author_id, status, created_at, updated_at) VALUES (?, ?, ?, 'open', ?, ?)`
  ).bind(title.value, body.value, auth.user.id, now, now).run();
  return json({ ok: true, issueId: Number(result.meta.last_row_id) }, 201);
}

async function handleCreateComment(request, env, issueId) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再留言。');
  const parsed = await readJson(request);
  if (parsed.error) return parsed.error;
  const body = checkText(parsed.body.body, 'comment');
  if (!body.ok) return fail(400, body.error);
  const issue = await env.DB.prepare('SELECT id, status FROM issues WHERE id = ?').bind(issueId).first();
  if (!issue) return fail(404, '这个议题已经不存在了。');
  let parentId = null;
  if (parsed.body.parentId !== undefined && parsed.body.parentId !== null && parsed.body.parentId !== '') {
    const candidate = Number(parsed.body.parentId);
    if (!Number.isSafeInteger(candidate) || candidate < 1) return fail(400, '要回复的留言不存在。');
    const parent = await env.DB.prepare('SELECT id, issue_id FROM comments WHERE id = ?').bind(candidate).first();
    if (!parent || parent.issue_id !== issueId) return fail(400, '要回复的留言不存在或不属于这个议题。');
    parentId = candidate;
  }
  const isAdmin = auth.user.role === 'admin';
  if (issue.status === 'closed' && !isAdmin) return fail(403, '该议题已关闭，只有管理员可以继续留言。');
  const now = nowMs();
  // 条件写入：即使议题在请求处理期间被关闭，普通成员的留言也不会落库。
  const result = await env.DB.prepare(
    `INSERT INTO comments (issue_id, author_id, body, is_admin, created_at, parent_comment_id)
     SELECT ?, ?, ?, ?, ?, ?
     WHERE EXISTS (SELECT 1 FROM issues WHERE id = ? AND (status = 'open' OR ? = 1))`
  ).bind(issueId, auth.user.id, body.value, isAdmin ? 1 : 0, now, parentId, issueId, isAdmin ? 1 : 0).run();
  if (!result.meta.changes) {
    const fresh = await env.DB.prepare('SELECT status FROM issues WHERE id = ?').bind(issueId).first();
    if (!fresh) return fail(404, '这个议题已经不存在了。');
    return fail(403, '该议题已关闭，只有管理员可以继续留言。');
  }
  await env.DB.prepare('UPDATE issues SET updated_at = ? WHERE id = ?').bind(now, issueId).run();
  return json({ ok: true, comment: { id: Number(result.meta.last_row_id), isAdmin, createdAt: now, parentId } }, 201);
}

/* ============================================================
 * 公开个人资料（只返回可公开信息，绝不包含邮箱或凭据）
 * ============================================================ */

async function handlePublicProfile(request, env, userId) {
  const user = await env.DB.prepare(
    'SELECT id, display_name, role, created_at FROM users WHERE id = ?'
  ).bind(userId).first();
  if (!user) return fail(404, '没有找到这个用户。');
  const [statsResult, issuesResult, commentsResult] = await env.DB.batch([
    env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM issues WHERE author_id = ?) AS issues,
              (SELECT COUNT(*) FROM comments WHERE author_id = ?) AS comments`
    ).bind(userId, userId),
    env.DB.prepare(
      `SELECT id, title, status, created_at
       FROM issues WHERE author_id = ?
       ORDER BY created_at DESC, id DESC LIMIT 5`
    ).bind(userId),
    env.DB.prepare(
      `SELECT c.id, c.issue_id, c.body, c.is_admin, c.parent_comment_id, c.created_at, i.title AS issue_title
       FROM comments c JOIN issues i ON i.id = c.issue_id
       WHERE c.author_id = ?
       ORDER BY c.created_at DESC, c.id DESC LIMIT 5`
    ).bind(userId)
  ]);
  const statsRow = (statsResult.results && statsResult.results[0]) || { issues: 0, comments: 0 };
  return json({
    profile: {
      id: user.id,
      displayName: user.display_name,
      role: user.role,
      createdAt: user.created_at,
      stats: { issues: Number(statsRow.issues) || 0, comments: Number(statsRow.comments) || 0 },
      recentIssues: (issuesResult.results || []).map((row) => ({
        id: row.id, title: row.title, status: row.status, createdAt: row.created_at
      })),
      recentComments: (commentsResult.results || []).map((row) => ({
        id: row.id, issueId: row.issue_id, issueTitle: row.issue_title, body: row.body,
        isAdmin: Boolean(row.is_admin), parentId: row.parent_comment_id || null, createdAt: row.created_at
      }))
    }
  });
}

async function handleIssueStatus(request, env, issueId, nextStatus) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再继续。');
  if (auth.user.role !== 'admin') return fail(403, '只有管理员可以更改议题状态。');
  const issue = await env.DB.prepare('SELECT id, status FROM issues WHERE id = ?').bind(issueId).first();
  if (!issue) return fail(404, '这个议题已经不存在了。');
  if (issue.status === nextStatus) return json({ ok: true, unchanged: true });
  const now = nowMs();
  if (nextStatus === 'closed') {
    await env.DB.prepare(
      `UPDATE issues SET status = 'closed', closed_at = ?, closed_by = ?, updated_at = ? WHERE id = ? AND status = 'open'`
    ).bind(now, auth.user.id, now, issueId).run();
  } else {
    await env.DB.prepare(
      `UPDATE issues SET status = 'open', closed_at = NULL, closed_by = NULL, updated_at = ? WHERE id = ? AND status = 'closed'`
    ).bind(now, issueId).run();
  }
  return json({ ok: true });
}

/* ============================================================
 * 路由入口
 * ============================================================ */

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  if (path === WECHAT_VERIFY_PATH && (method === 'GET' || method === 'HEAD')) {
    return new Response(method === 'HEAD' ? null : WECHAT_VERIFY_CONTENT, {
      status: 200,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'public, max-age=300',
        'x-content-type-options': 'nosniff'
      }
    });
  }
  if (!path.startsWith('/api/')) {
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return fail(404, 'Not Found');
  }
  if (path === '/api/health' && method === 'GET') {
    const row = await env.DB.prepare('SELECT 1 AS ok').first();
    return json({ ok: Boolean(row && row.ok === 1), service: 'jpge-forum', database: 'd1', time: nowMs() });
  }
  if (path === '/api/auth/register' && method === 'POST') return handleRegister(request, env);
  if (path === '/api/auth/login' && method === 'POST') return handleLogin(request, env);
  if (path === '/api/auth/logout' && method === 'POST') return handleLogout(request, env);
  if (path === '/api/auth/me' && method === 'GET') return handleMe(request, env);
  if (path === '/api/account/profile' && method === 'PATCH') return handleUpdateProfile(request, env);
  if (path === '/api/account/password' && method === 'POST') return handleChangePassword(request, env);
  if (path === '/api/forum' && method === 'GET') return handleForum(request, env);
  if (path === '/api/issues' && method === 'POST') return handleCreateIssue(request, env);
  const profileMatch = path.match(/^\/api\/users\/(\d+)\/profile$/);
  if (profileMatch && method === 'GET') {
    const userId = Number(profileMatch[1]);
    if (!Number.isSafeInteger(userId) || userId < 1) return fail(404, '没有找到这个用户。');
    return handlePublicProfile(request, env, userId);
  }
  const match = path.match(/^\/api\/issues\/(\d+)\/(comments|close|reopen)$/);
  if (match) {
    const issueId = Number(match[1]);
    if (!Number.isSafeInteger(issueId) || issueId < 1) return fail(404, '这个议题已经不存在了。');
    if (match[2] === 'comments' && method === 'POST') return handleCreateComment(request, env, issueId);
    if (match[2] === 'close' && method === 'POST') return handleIssueStatus(request, env, issueId, 'closed');
    if (match[2] === 'reopen' && method === 'POST') return handleIssueStatus(request, env, issueId, 'open');
  }
  return fail(404, '接口不存在。');
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env);
    } catch (err) {
      console.error('Unhandled API error', err && err.stack ? err.stack : err);
      return fail(500, '服务器暂时开小差了，请稍后再试。');
    }
  }
};
