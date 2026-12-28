/**
 * JPGE 社区后端
 * Cloudflare Worker + D1 (SQLite) + Web Crypto
 *
 * 安全模型：
 * - 密码使用 PBKDF2-SHA256（随机盐）存储，绝不保存明文。
 * - 登录后签发随机 256 位会话令牌，仅通过 HttpOnly / SameSite=Lax Cookie 传递；
 *   数据库中只保存令牌的 SHA-256 摘要。
 * - 所有权限判断都在服务端完成：site_admin（网站管理员）与 admin（由网站管理员任命的普通管理员）
 *   可以管理议题；只有 site_admin 可以任命或撤销普通管理员。
 * - 所有 SQL 使用预编译参数绑定；所有写入执行服务端长度、格式与归属校验。
 */

const PBKDF2_ITERATIONS = 100000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_COOKIE = 'jpge_session';
const LIMITS = { email: 254, nickname: 20, passwordMin: 8, passwordMax: 128, title: 100, body: 4000, comment: 1000 };
const AVATAR_MAX_BYTES = 150 * 1024; // 153,600 bytes
const AVATAR_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
// R2 免费层：10 GB-month 存储、每月 100 万次 Class A、1000 万次 Class B。
// 应用侧只使用 80%，为并发、迁移、重试及控制台操作留出余量。
const AVATAR_STORAGE_BUDGET_BYTES = 8 * 1024 * 1024 * 1024; // 8 GiB < 10 GB
const AVATAR_CLASS_A_BUDGET = 800000;
const AVATAR_CLASS_B_BUDGET = 8000000;
const EMAIL_CODE_TTL_MS = 15 * 60 * 1000;
const EMAIL_RESEND_COOLDOWN_MS = 60 * 1000;
const EMAIL_CODE_MAX_ATTEMPTS = 5;
// Resend 免费层：每日 100 封、每月 3000 封；应用侧仅使用 80%。
const EMAIL_DAILY_BUDGET = 80;
const EMAIL_MONTHLY_BUDGET = 2400;
const RESOURCE_MAX_FILE_BYTES = 40 * 1024 * 1024;
const RESOURCE_MAX_IMAGE_TOTAL_BYTES = 5 * 1024 * 1024;
const RESOURCE_MAX_IMAGE_COUNT = 50;
const RESOURCE_MAX_REQUEST_BYTES = RESOURCE_MAX_FILE_BYTES + RESOURCE_MAX_IMAGE_TOTAL_BYTES + 512 * 1024;
const RESOURCE_TITLE_MAX = 20;
const RESOURCE_DESCRIPTION_MAX = 100;
const RESOURCE_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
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

function resolveRole(storedRole, isAppointed) {
  if (storedRole === 'admin' || storedRole === 'site_admin') return 'site_admin';
  return isAppointed ? 'admin' : 'member';
}

function isModerator(user) {
  return Boolean(user && (user.role === 'site_admin' || user.role === 'admin'));
}

function publicUser(row) {
  const effectiveRole = row.effective_role || resolveRole(row.role, Boolean(row.is_appointed));
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: effectiveRole,
    avatarVersion: row.avatar_version ? Number(row.avatar_version) : null,
    emailVerified: Boolean(row.email_verified_at),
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
    `SELECT u.id, u.email, u.display_name, u.role, u.email_verified_at, u.created_at, u.updated_at, s.token_hash, s.expires_at,
            EXISTS(SELECT 1 FROM moderator_appointments ma WHERE ma.user_id = u.id) AS is_appointed,
            (SELECT av.updated_at FROM avatar_objects av WHERE av.user_id = u.id) AS avatar_version
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ? AND u.email_verified_at IS NOT NULL`
  ).bind(tokenHash, now).first();
  if (!row) return null;
  const effectiveRole = resolveRole(row.role, Boolean(row.is_appointed));
  return {
    user: {
      id: row.id, email: row.email, display_name: row.display_name, role: effectiveRole, avatar_version: row.avatar_version || null, email_verified_at: row.email_verified_at,
      effective_role: effectiveRole, created_at: row.created_at, updated_at: row.updated_at
    },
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

async function getUserStats(env, userId, includeHidden = false) {
  const hiddenFlag = includeHidden ? 1 : 0;
  const row = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM issues WHERE author_id = ? AND (hidden_at IS NULL OR ? = 1)) AS issues,
            (SELECT COUNT(*) FROM comments c JOIN issues i ON i.id = c.issue_id
             WHERE c.author_id = ? AND (i.hidden_at IS NULL OR ? = 1)) AS comments`
  ).bind(userId, hiddenFlag, userId, hiddenFlag).first();
  return { issues: Number(row && row.issues) || 0, comments: Number(row && row.comments) || 0 };
}

/* ============================================================
 * 认证接口
 * ============================================================ */

function emailDay(ts) {
  return new Date(ts).toISOString().slice(0, 10);
}

async function reserveEmailSend(env, now) {
  const period = avatarPeriod(now);
  const day = emailDay(now);
  const result = await env.DB.prepare(
    `UPDATE email_send_usage
     SET period = ?,
         day = ?,
         month_count = CASE WHEN period = ? THEN month_count + 1 ELSE 1 END,
         day_count = CASE WHEN day = ? THEN day_count + 1 ELSE 1 END
     WHERE id = 1
       AND (period <> ? OR month_count < ?)
       AND (day <> ? OR day_count < ?)`
  ).bind(period, day, period, day, period, EMAIL_MONTHLY_BUDGET, day, EMAIL_DAILY_BUDGET).run();
  return Boolean(result.meta.changes);
}

async function sendResendEmail(env, to, subject, text, html) {
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) return { ok: false, error: '邮件服务未配置。' };
  const base = String(env.RESEND_API_BASE || 'https://api.resend.com').replace(/\/+$/, '');
  const from = env.RESEND_FROM || 'issue提交区 <onboarding@resend.dev>';
  let response;
  try {
    response = await fetch(base + '/emails', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [to], subject, text, html })
    });
  } catch (err) {
    console.error('Resend network error', err);
    return { ok: false, error: '邮件发送失败，请稍后重试。' };
  }
  let data = null;
  try { data = await response.json(); } catch (err) { data = null; }
  if (!response.ok) {
    console.error('Resend send failed', response.status, data && data.message ? data.message : '');
    return { ok: false, error: '邮件发送失败，请稍后重试。' };
  }
  return { ok: true, id: data && data.id ? data.id : null };
}

async function issueEmailVerification(env, user, now = nowMs()) {
  if (!env.RESEND_API_KEY) return { ok: false, status: 503, error: '邮件服务暂时不可用，请稍后重试。' };
  const existing = await env.DB.prepare('SELECT sent_at FROM email_verifications WHERE user_id = ?').bind(user.id).first();
  if (existing && now >= Number(existing.sent_at) && now - Number(existing.sent_at) < EMAIL_RESEND_COOLDOWN_MS) {
    return { ok: false, status: 429, retryAfter: Math.ceil((EMAIL_RESEND_COOLDOWN_MS - (now - Number(existing.sent_at))) / 1000), error: '验证码发送过于频繁，请稍后再试。' };
  }
  const allowed = await reserveEmailSend(env, now);
  if (!allowed) {
    const usage = await env.DB.prepare('SELECT period, month_count FROM email_send_usage WHERE id = 1').first();
    const monthly = Boolean(usage && usage.period === avatarPeriod(now) && Number(usage.month_count) >= EMAIL_MONTHLY_BUDGET);
    return { ok: false, status: 503, error: monthly ? '本月邮件发送次数已达上限，请下个月再试。' : '今日邮件发送次数已达上限，请明天再试。' };
  }
  const random = new Uint32Array(1);
  crypto.getRandomValues(random);
  const code = String(100000 + (random[0] % 900000));
  const salt = bytesToHex(randomBytes(16));
  const pepper = env.EMAIL_CODE_PEPPER || 'issue-local-code-pepper';
  const codeHash = await sha256Hex(pepper + ':' + user.id + ':' + salt + ':' + code);
  const expiresAt = now + EMAIL_CODE_TTL_MS;
  await env.DB.prepare(
    `INSERT INTO email_verifications (user_id, code_hash, salt, expires_at, sent_at, attempts)
     VALUES (?, ?, ?, ?, ?, 0)
     ON CONFLICT(user_id) DO UPDATE SET
       code_hash = excluded.code_hash, salt = excluded.salt, expires_at = excluded.expires_at, sent_at = excluded.sent_at, attempts = 0`
  ).bind(user.id, codeHash, salt, expiresAt, now).run();
  const subject = '验证码';
  const text = '你的验证码是：' + code + '\n\n15 分钟内有效。请勿转发给他人。\n如果不是你本人操作，请忽略此邮件。';
  const html = '<p>你的验证码是：</p><p style="font-size:28px;font-weight:700;letter-spacing:6px">' + code + '</p><p>15 分钟内有效。请勿转发给他人。</p><p>如果不是你本人操作，请忽略此邮件。</p>';
  const sent = await sendResendEmail(env, user.email, subject, text, html);
  if (!sent.ok) return { ok: false, status: 503, error: '邮件发送失败，请稍后重试。' };
  return { ok: true, expiresAt, retryAfter: Math.ceil(EMAIL_RESEND_COOLDOWN_MS / 1000) };
}

async function handleVerifyEmail(request, env) {
  const parsed = await readJson(request);
  if (parsed.error) return parsed.error;
  const email = normalizeEmail(parsed.body.email);
  const code = String(parsed.body.code == null ? '' : parsed.body.code).trim();
  if (!isValidEmail(email) || !/^\d{6}$/.test(code)) return fail(400, '验证码不正确或已过期。');
  const user = await env.DB.prepare(
    'SELECT id, email, display_name, role, email_verified_at, created_at, updated_at FROM users WHERE email = ?'
  ).bind(email).first();
  if (!user) return fail(400, '验证码不正确或已过期。');
  if (user.email_verified_at) return fail(400, '邮箱已验证，请直接登录。');
  const record = await env.DB.prepare(
    'SELECT code_hash, salt, expires_at, sent_at, attempts FROM email_verifications WHERE user_id = ?'
  ).bind(user.id).first();
  if (!record) return fail(400, '验证码已过期，请重新获取。');
  if (Number(record.attempts) >= EMAIL_CODE_MAX_ATTEMPTS) return json({ error: '验证码尝试次数过多，请重新获取。', code: 'EMAIL_CODE_ATTEMPTS' }, 429);
  const now = nowMs();
  if (now > Number(record.expires_at)) return fail(400, '验证码已过期，请重新获取。');
  const pepper = env.EMAIL_CODE_PEPPER || 'issue-local-code-pepper';
  const candidate = await sha256Hex(pepper + ':' + user.id + ':' + record.salt + ':' + code);
  if (!timingSafeEqualHex(candidate, record.code_hash)) {
    await env.DB.prepare('UPDATE email_verifications SET attempts = attempts + 1 WHERE user_id = ?').bind(user.id).run();
    return fail(400, '验证码不正确或已过期。');
  }
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET email_verified_at = ?, updated_at = ? WHERE id = ?').bind(now, now, user.id),
    env.DB.prepare('DELETE FROM email_verifications WHERE user_id = ?').bind(user.id)
  ]);
  const session = await createSession(env, user.id, request);
  const row = { ...user, email_verified_at: now, updated_at: now, is_appointed: 0, avatar_version: null };
  return json({ ok: true, user: { ...publicUser(row), stats: { issues: 0, comments: 0 } } }, 200, { 'Set-Cookie': session.cookie });
}

async function handleResendVerification(request, env) {
  const parsed = await readJson(request);
  if (parsed.error) return parsed.error;
  const email = normalizeEmail(parsed.body.email);
  if (!isValidEmail(email)) return fail(400, '请输入有效的邮箱地址。');
  const user = await env.DB.prepare('SELECT id, email, email_verified_at FROM users WHERE email = ?').bind(email).first();
  if (!user || user.email_verified_at) {
    return json({ ok: true, message: '如果该邮箱需要验证，验证码已发送。', retryAfter: 60 });
  }
  const issued = await issueEmailVerification(env, user);
  if (!issued.ok) return json({ error: issued.error, code: 'EMAIL_SEND_FAILED', retryAfter: issued.retryAfter || 0 }, issued.status || 503, issued.retryAfter ? { 'Retry-After': String(issued.retryAfter) } : {});
  return json({ ok: true, message: '验证码已发送，请查收邮箱。', retryAfter: issued.retryAfter });
}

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
  const verification = await issueEmailVerification(env, { id: userId, email }, now);
  if (!verification.ok) {
    await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(userId).run();
    return json({ error: verification.error || '验证邮件发送失败，请稍后重试。', code: 'EMAIL_SEND_FAILED' }, verification.status || 503);
  }
  return json({ ok: true, verificationRequired: true, email, retryAfter: verification.retryAfter }, 201);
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
    `SELECT u.id, u.email, u.display_name, u.role, u.email_verified_at, u.created_at, u.updated_at, u.password_hash, u.password_salt, u.password_iterations,
            EXISTS(SELECT 1 FROM moderator_appointments ma WHERE ma.user_id = u.id) AS is_appointed,
            (SELECT av.updated_at FROM avatar_objects av WHERE av.user_id = u.id) AS avatar_version
     FROM users u WHERE u.email = ?`
  ).bind(email).first();
  if (!row) {
    // 对不存在的邮箱也执行一次等价计算，避免通过响应时间枚举已注册邮箱。
    await derivePasswordHash(password, DUMMY_SALT, PBKDF2_ITERATIONS);
    return fail(401, '邮箱或密码不正确。');
  }
  const derived = await derivePasswordHash(password, hexToBytes(row.password_salt), Number(row.password_iterations));
  if (!timingSafeEqualHex(derived, row.password_hash)) return fail(401, '邮箱或密码不正确。');
  if (!row.email_verified_at) {
    const issued = await issueEmailVerification(env, row);
    return json({
      error: '请先验证邮箱。', code: 'EMAIL_VERIFICATION_REQUIRED', email: row.email,
      retryAfter: issued.ok ? issued.retryAfter : (issued.retryAfter || 60), sent: Boolean(issued.ok)
    }, 403);
  }
  const session = await createSession(env, row.id, request);
  const stats = await getUserStats(env, row.id, isModerator(publicUser(row)));
  return json({ user: { ...publicUser(row), stats } }, 200, { 'Set-Cookie': session.cookie });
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
  if (!auth) return json({ user: null });
  const stats = await getUserStats(env, auth.user.id, isModerator(auth.user));
  return json({ user: { ...publicUser(auth.user), stats } });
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
  const stats = await getUserStats(env, auth.user.id, isModerator(auth.user));
  return json({ user: { ...publicUser(auth.user), displayName: name.value, updatedAt: now, stats } });
}

/* ============================================================
 * 头像：浏览器负责超限压缩；服务端按原始字节、MIME 与魔数独立校验，
 * 通过后以 BLOB 保存到独立 user_avatars 表，不污染用户与帖子查询。
 * ============================================================ */

function sameOrigin(request) {
  const origin = request.headers.get('Origin');
  if (!origin) return true;
  try { return new URL(origin).origin === new URL(request.url).origin; } catch { return false; }
}

async function readLimitedBody(request, maxBytes) {
  const declared = Number(request.headers.get('Content-Length') || '');
  if (Number.isFinite(declared) && declared > maxBytes) return { tooLarge: true };
  if (!request.body) return { bytes: new Uint8Array(0) };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch (err) { /* already closed */ }
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch (err) { /* ignore */ }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return { bytes };
}

function detectAvatarType(bytes) {
  if (!bytes || bytes.length < 3) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length >= 8 && png.every((value, index) => bytes[index] === value)) return 'image/png';
  const ascii = (start, end) => String.fromCharCode(...bytes.slice(start, end));
  if (bytes.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'image/gif';
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function avatarBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return Uint8Array.from(value);
  return null;
}

async function handleUploadAvatarLegacyD1(request, env) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再上传头像。');
  if (!sameOrigin(request)) return fail(403, '跨站请求被拒绝。');
  const declared = String(request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (!AVATAR_TYPES.includes(declared)) return fail(415, '仅支持 JPG、PNG、WebP 或 GIF 图片。');
  const read = await readLimitedBody(request, AVATAR_MAX_BYTES);
  if (read.tooLarge) return fail(413, '头像最大为 150KB，请重新选择图片，浏览器会自动压缩超限原图。');
  const bytes = read.bytes;
  if (!bytes || bytes.length === 0) return fail(400, '头像文件为空，请重新选择图片。');
  const detected = detectAvatarType(bytes);
  if (!detected || detected !== declared) return fail(415, '图片格式无效，仅支持真实的 JPG、PNG、WebP 或 GIF 文件。');
  const now = Math.max(nowMs(), Number(auth.user.avatar_version || 0) + 1);
  await env.DB.prepare(
    `INSERT INTO user_avatars (user_id, mime_type, bytes, size_bytes, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       mime_type = excluded.mime_type, bytes = excluded.bytes, size_bytes = excluded.size_bytes, updated_at = excluded.updated_at`
  ).bind(auth.user.id, detected, bytes, bytes.length, now).run();
  return json({ ok: true, avatarVersion: now, avatar: { mimeType: detected, size: bytes.length, updatedAt: now } });
}

async function handleDeleteAvatarLegacyD1(request, env) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再继续。');
  if (!sameOrigin(request)) return fail(403, '跨站请求被拒绝。');
  await env.DB.prepare('DELETE FROM user_avatars WHERE user_id = ?').bind(auth.user.id).run();
  return json({ ok: true, avatarVersion: null });
}

async function handleGetAvatarLegacyD1(request, env, userId) {
  const row = await env.DB.prepare(
    'SELECT mime_type, bytes, size_bytes, updated_at FROM user_avatars WHERE user_id = ?'
  ).bind(userId).first();
  if (!row) return fail(404, '没有找到这个头像。');
  const bytes = avatarBytes(row.bytes);
  if (!bytes || bytes.length === 0) return fail(404, '没有找到这个头像。');
  const etag = '"avatar-' + row.updated_at + '-' + bytes.length + '"';
  const versioned = new URL(request.url).searchParams.get('v') === String(row.updated_at);
  const headers = {
    'content-type': row.mime_type,
    'content-length': String(bytes.length),
    'etag': etag,
    'cache-control': versioned ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cross-origin-resource-policy': 'same-origin'
  };
  if (request.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers });
  const body = request.method.toUpperCase() === 'HEAD' ? null : bytes;
  return new Response(body, { status: 200, headers });
}

/* ============================================================
 * R2 头像存储与免费额度护栏
 * D1 仅保存对象键、MIME、大小、版本与月度用量；图片字节存 R2 Standard。
 * 达到月度预算后拒绝新增上传或新的 R2 读取，缓存命中的读取不占 R2 Class B。
 * ============================================================ */

function avatarPeriod(ts) {
  return new Date(ts).toISOString().slice(0, 7);
}

function avatarObjectKey(userId, version, mime) {
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }[mime] || 'bin';
  return 'avatars/' + userId + '/' + version + '.' + ext;
}

function avatarCache() {
  try { return typeof caches !== 'undefined' && caches.default ? caches.default : null; } catch (err) { return null; }
}

function avatarCacheKey(request, userId) {
  return new Request(new URL('/__avatar_cache/150/' + userId, new URL(request.url).origin).toString(), { method: 'GET' });
}

async function purgeAvatarCache(request, userId) {
  const cache = avatarCache();
  if (!cache) return;
  try { await cache.delete(avatarCacheKey(request, userId)); } catch (err) { console.error('Avatar cache purge failed', err); }
}

async function reserveAvatarUpload(env, userId, newSize, now) {
  const old = await env.DB.prepare('SELECT object_key, size_bytes, updated_at FROM avatar_objects WHERE user_id = ?').bind(userId).first();
  const oldSize = old ? Number(old.size_bytes) : 0;
  const delta = newSize - oldSize;
  const period = avatarPeriod(now);
  const result = await env.DB.prepare(
    `UPDATE avatar_r2_usage
     SET storage_bytes = storage_bytes + ?,
         period = ?,
         class_a = CASE WHEN period = ? THEN class_a + 1 ELSE 1 END,
         class_b = CASE WHEN period = ? THEN class_b ELSE 0 END
     WHERE id = 1
       AND storage_bytes + ? >= 0 AND storage_bytes + ? <= ?
       AND (period <> ? OR class_a < ?)`
  ).bind(
    delta, period, period, period,
    delta, delta, AVATAR_STORAGE_BUDGET_BYTES,
    period, AVATAR_CLASS_A_BUDGET
  ).run();
  if (result.meta.changes) return { ok: true, old, delta, period };
  const usage = await env.DB.prepare('SELECT period, class_a FROM avatar_r2_usage WHERE id = 1').first();
  if (usage && usage.period === period && Number(usage.class_a) >= AVATAR_CLASS_A_BUDGET) {
    return { ok: false, response: json({ error: '本月头像上传次数已达免费额度安全上限，请下个月再试。', code: 'AVATAR_CLASS_A_BUDGET' }, 429) };
  }
  return { ok: false, response: json({ error: '头像存储空间已达到免费额度安全上限，请更换更小的图片或稍后再试。', code: 'AVATAR_STORAGE_BUDGET' }, 507) };
}

async function releaseAvatarStorageReservation(env, delta) {
  try {
    await env.DB.prepare('UPDATE avatar_r2_usage SET storage_bytes = MAX(0, storage_bytes - ?) WHERE id = 1').bind(delta).run();
  } catch (err) {
    console.error('Avatar storage reservation rollback failed', err);
  }
}

async function reserveAvatarRead(env) {
  const period = avatarPeriod(nowMs());
  const result = await env.DB.prepare(
    `UPDATE avatar_r2_usage
     SET period = ?,
         class_a = CASE WHEN period = ? THEN class_a ELSE 0 END,
         class_b = CASE WHEN period = ? THEN class_b + 1 ELSE 1 END
     WHERE id = 1 AND (period <> ? OR class_b < ?)`
  ).bind(period, period, period, period, AVATAR_CLASS_B_BUDGET).run();
  return Boolean(result.meta.changes);
}

async function purgeOldAvatarObject(env, objectKey) {
  if (!objectKey) return;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { await env.AVATARS.delete(objectKey); return; } catch (err) { console.error('Old avatar object delete failed', attempt, err); }
  }
}

async function handleUploadAvatar(request, env) {
  if (!env.AVATARS) return handleUploadAvatarLegacyD1(request, env);
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再上传头像。');
  if (!sameOrigin(request)) return fail(403, '跨站请求被拒绝。');
  const declared = String(request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (!AVATAR_TYPES.includes(declared)) return fail(415, '仅支持 JPG、PNG、WebP 或 GIF 图片。');
  const read = await readLimitedBody(request, AVATAR_MAX_BYTES);
  if (read.tooLarge) return fail(413, '头像最大为 150KB，请重新选择图片，浏览器会自动压缩超限原图。');
  const bytes = read.bytes;
  if (!bytes || bytes.length === 0) return fail(400, '头像文件为空，请重新选择图片。');
  const detected = detectAvatarType(bytes);
  if (!detected || detected !== declared) return fail(415, '图片格式无效，仅支持真实的 JPG、PNG、WebP 或 GIF 文件。');
  const now = Math.max(nowMs(), Number(auth.user.avatar_version || 0) + 1);
  const reservation = await reserveAvatarUpload(env, auth.user.id, bytes.length, now);
  if (!reservation.ok) return reservation.response;
  const key = avatarObjectKey(auth.user.id, now, detected);
  let stored = null;
  try {
    stored = await env.AVATARS.put(key, bytes, {
      httpMetadata: { contentType: detected, cacheControl: 'public, max-age=31536000, immutable' },
      customMetadata: { userId: String(auth.user.id), version: String(now) }
    });
  } catch (err) {
    console.error('R2 avatar put failed', err);
    await releaseAvatarStorageReservation(env, reservation.delta);
    return fail(503, '头像存储暂时不可用，请稍后重试。');
  }
  if (!stored) {
    await releaseAvatarStorageReservation(env, reservation.delta);
    return fail(503, '头像存储暂时不可用，请稍后重试。');
  }
  try {
    await purgeAvatarCache(request, auth.user.id);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO avatar_objects (user_id, object_key, mime_type, size_bytes, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           object_key = excluded.object_key, mime_type = excluded.mime_type, size_bytes = excluded.size_bytes, updated_at = excluded.updated_at`
      ).bind(auth.user.id, key, detected, bytes.length, now),
      env.DB.prepare('DELETE FROM user_avatars WHERE user_id = ?').bind(auth.user.id)
    ]);
  } catch (err) {
    console.error('Avatar metadata commit failed', err);
    try { await env.AVATARS.delete(key); } catch (deleteErr) { console.error('New avatar rollback delete failed', deleteErr); }
    await releaseAvatarStorageReservation(env, reservation.delta);
    return fail(503, '头像保存失败，请稍后重试。');
  }
  if (reservation.old && reservation.old.object_key && reservation.old.object_key !== key) await purgeOldAvatarObject(env, reservation.old.object_key);
  return json({ ok: true, storage: 'r2', avatarVersion: now, avatar: { mimeType: detected, size: bytes.length, updatedAt: now } });
}

async function handleDeleteAvatar(request, env) {
  if (!env.AVATARS) return handleDeleteAvatarLegacyD1(request, env);
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再继续。');
  if (!sameOrigin(request)) return fail(403, '跨站请求被拒绝。');
  const old = await env.DB.prepare('SELECT object_key, size_bytes FROM avatar_objects WHERE user_id = ?').bind(auth.user.id).first();
  await purgeAvatarCache(request, auth.user.id);
  if (old) {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM avatar_objects WHERE user_id = ?').bind(auth.user.id),
      env.DB.prepare('DELETE FROM user_avatars WHERE user_id = ?').bind(auth.user.id),
      env.DB.prepare('UPDATE avatar_r2_usage SET storage_bytes = MAX(0, storage_bytes - ?) WHERE id = 1').bind(Number(old.size_bytes) || 0)
    ]);
    await purgeOldAvatarObject(env, old.object_key);
  } else {
    await env.DB.prepare('DELETE FROM user_avatars WHERE user_id = ?').bind(auth.user.id).run();
  }
  return json({ ok: true, avatarVersion: null });
}

async function handleGetAvatar(request, env, userId) {
  if (!env.AVATARS) return handleGetAvatarLegacyD1(request, env, userId);
  const row = await env.DB.prepare(
    'SELECT object_key, mime_type, size_bytes, updated_at FROM avatar_objects WHERE user_id = ?'
  ).bind(userId).first();
  if (!row) return handleGetAvatarLegacyD1(request, env, userId);
  const versioned = new URL(request.url).searchParams.get('v') === String(row.updated_at);
  const size = Number(row.size_bytes);
  const etag = '"avatar-' + row.updated_at + '-' + size + '"';
  const headers = {
    'content-type': row.mime_type,
    'content-length': String(size),
    'etag': etag,
    'cache-control': versioned ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cross-origin-resource-policy': 'same-origin'
  };
  if (request.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers });
  if (request.method.toUpperCase() === 'HEAD') return new Response(null, { status: 200, headers });
  const cache = avatarCache();
  const cacheKey = avatarCacheKey(request, userId);
  let bytes = null;
  if (cache) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const buffer = await cached.arrayBuffer();
        if (buffer.byteLength === size) bytes = new Uint8Array(buffer);
      }
    } catch (err) { console.error('Avatar edge cache read failed', err); }
  }
  if (!bytes) {
    const allowed = await reserveAvatarRead(env);
    if (!allowed) return json({ error: '本月头像访问次数已达免费额度安全上限，请稍后再试。', code: 'AVATAR_CLASS_B_BUDGET' }, 503, { 'Retry-After': '3600' });
    let object = null;
    try { object = await env.AVATARS.get(row.object_key); }
    catch (err) { console.error('R2 avatar get failed', err); return fail(503, '头像读取暂时不可用，请稍后重试。'); }
    if (!object) {
      const legacy = await handleGetAvatarLegacyD1(request, env, userId);
      if (legacy.status === 200) return legacy;
      return fail(404, '没有找到这个头像。');
    }
    const buffer = await object.arrayBuffer();
    bytes = new Uint8Array(buffer);
    if (bytes.length !== size) console.error('Avatar size mismatch', { userId, expected: size, actual: bytes.length });
    if (cache) {
      try {
        await cache.put(cacheKey, new Response(bytes, {
          status: 200,
          headers: { ...headers, 'cache-control': 'public, max-age=31536000, immutable' }
        }));
      } catch (err) { console.error('Avatar edge cache write failed', err); }
    }
  }
  return new Response(bytes, { status: 200, headers });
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

const ISSUE_PAGE_DEFAULT = 8;
const ISSUE_PAGE_MAX = 50;

function escapeLikePattern(value) {
  return String(value).replace(/[!%_]/g, (ch) => '!' + ch);
}

function makeExcerpt(text, maxLength = 180) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > maxLength ? flat.slice(0, maxLength) : flat;
}

function mapIssueRow(row) {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at || null,
    hiddenAt: row.hidden_at || null,
    adminTag: row.admin_tag || '',
    likeCount: Number(row.like_count) || 0,
    likedByMe: Boolean(row.liked_by_me),
    author: { id: row.author_id, displayName: row.author_name, role: row.author_role, avatarVersion: row.author_avatar_version ? Number(row.author_avatar_version) : null },
    closedBy: row.closed_by_id ? { id: row.closed_by_id, displayName: row.closed_by_name } : null,
    hiddenBy: row.hidden_by_id ? { id: row.hidden_by_id, displayName: row.hidden_by_name } : null,
    commentCount: Number(row.comment_count) || 0
  };
}

async function createNotification(env, { userId, actorId, issueId, commentId = null, type, createdAt }) {
  if (!userId || Number(userId) === Number(actorId)) return;
  try {
    await env.DB.prepare(
      'INSERT INTO notifications (user_id, actor_id, issue_id, comment_id, type, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(userId, actorId, issueId, commentId, type, createdAt).run();
  } catch (err) { console.error('Notification insert failed', type, issueId, err); }
}

/**
 * GET /api/issues
 * 服务端分页、筛选、搜索、排序。只返回当前页议题元数据，不附带任何留言内容。
 * 查询参数：page(默认1)、limit(默认8，最大50)、status=all|open|closed、
 *           sort=newest|updated|comments、q=关键词
 */
async function handleListIssues(request, env) {
  const url = new URL(request.url);
  const params = url.searchParams;
  const parsedPage = Number.parseInt(params.get('page') || '1', 10);
  let page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
  if (page > 1000000) page = 1000000;
  const rawLimit = Number.parseInt(params.get('limit') || params.get('pageSize') || String(ISSUE_PAGE_DEFAULT), 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(ISSUE_PAGE_MAX, Math.max(1, rawLimit)) : ISSUE_PAGE_DEFAULT;
  const rawStatus = params.get('status') || params.get('filter') || 'all';
  const status = rawStatus === 'open' || rawStatus === 'closed' ? rawStatus : 'all';
  const rawSort = params.get('sort') || 'newest';
  const sort = rawSort === 'updated' || rawSort === 'comments' ? rawSort : 'newest';
  const query = String(params.get('q') || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  const auth = await getAuth(request, env);
  const canViewHidden = Boolean(auth && isModerator(auth.user));
  const requestedVisibility = params.get('visibility') || 'visible';
  const visibility = ['visible', 'hidden', 'all'].includes(requestedVisibility) ? requestedVisibility : 'visible';
  if (visibility !== 'visible' && !canViewHidden) return fail(403, '只有管理员可以查看隐藏帖子。');

  const statsPromise = env.DB.prepare(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END), 0) AS open,
            COALESCE(SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END), 0) AS closed,
            (SELECT COUNT(*) FROM comments cc JOIN issues ci ON ci.id = cc.issue_id WHERE ci.hidden_at IS NULL) AS comments
     FROM issues WHERE hidden_at IS NULL`
  ).first();
  const hiddenStatsPromise = canViewHidden
    ? env.DB.prepare('SELECT COUNT(*) AS hidden FROM issues WHERE hidden_at IS NOT NULL').first()
    : Promise.resolve(null);

  const conditions = [];
  const filterBinds = [];
  if (visibility === 'visible') conditions.push('i.hidden_at IS NULL');
  else if (visibility === 'hidden') conditions.push('i.hidden_at IS NOT NULL');
  if (status !== 'all') {
    conditions.push('i.status = ?');
    filterBinds.push(status);
  }
  if (query) {
    const pattern = '%' + escapeLikePattern(query.toLowerCase()) + '%';
    conditions.push(
      `(LOWER(i.title) LIKE ? ESCAPE '!'
        OR LOWER(i.body) LIKE ? ESCAPE '!'
        OR LOWER(u.display_name) LIKE ? ESCAPE '!'
        OR CAST(i.id AS TEXT) = ?
        OR EXISTS (SELECT 1 FROM comments sc WHERE sc.issue_id = i.id AND LOWER(sc.body) LIKE ? ESCAPE '!'))`
    );
    filterBinds.push(pattern, pattern, pattern, query.replace(/^#/, ''), pattern);
  }
  const whereSql = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
  const countPromise = env.DB.prepare(
    `SELECT COUNT(*) AS total FROM issues i JOIN users u ON u.id = i.author_id${whereSql}`
  ).bind(...filterBinds).first();

  const [statsRow, hiddenStatsRow, countRow] = await Promise.all([statsPromise, hiddenStatsPromise, countPromise]);
  const total = Number(countRow && countRow.total) || 0;
  const totalPages = total > 0 ? Math.ceil(total / limit) : 0;
  if (totalPages > 0 && page > totalPages) page = totalPages;
  if (total === 0) page = 1;
  const offset = (page - 1) * limit;
  let orderBy = 'i.created_at DESC, i.id DESC';
  if (sort === 'updated') orderBy = 'i.updated_at DESC, i.id DESC';
  else if (sort === 'comments') orderBy = 'comment_count DESC, i.created_at DESC, i.id DESC';

  const listResult = await env.DB.prepare(
    `SELECT i.id, i.title, i.body, i.status, i.admin_tag, i.created_at, i.updated_at, i.closed_at, i.hidden_at,
            u.id AS author_id, u.display_name AS author_name,
            (SELECT av.updated_at FROM avatar_objects av WHERE av.user_id = u.id) AS author_avatar_version,
            CASE WHEN u.role = 'admin' THEN 'site_admin' WHEN ma.user_id IS NOT NULL THEN 'admin' ELSE 'member' END AS author_role,
            h.id AS hidden_by_id, h.display_name AS hidden_by_name,
            (SELECT COUNT(*) FROM issue_likes il WHERE il.issue_id = i.id) AS like_count,
            EXISTS(SELECT 1 FROM issue_likes lv WHERE lv.issue_id = i.id AND lv.user_id = ?) AS liked_by_me,
            (SELECT COUNT(*) FROM comments cc WHERE cc.issue_id = i.id) AS comment_count
     FROM issues i JOIN users u ON u.id = i.author_id
     LEFT JOIN moderator_appointments ma ON ma.user_id = u.id
     LEFT JOIN users h ON h.id = i.hidden_by${whereSql}
     ORDER BY ${orderBy}
     LIMIT ? OFFSET ?`
  ).bind(auth ? Number(auth.user.id) : 0, ...filterBinds, limit, offset).all();
  const issues = (listResult.results || []).map((row) => {
    const full = mapIssueRow(row);
    return {
      id: full.id,
      title: full.title,
      excerpt: makeExcerpt(full.body),
      status: full.status,
      adminTag: full.adminTag,
      likeCount: full.likeCount,
      likedByMe: full.likedByMe,
      hiddenAt: full.hiddenAt,
      hiddenBy: full.hiddenBy,
      createdAt: full.createdAt,
      updatedAt: full.updatedAt,
      author: full.author,
      commentCount: full.commentCount
    };
  });
  const stats = {
    total: Number(statsRow && statsRow.total) || 0,
    open: Number(statsRow && statsRow.open) || 0,
    closed: Number(statsRow && statsRow.closed) || 0,
    comments: Number(statsRow && statsRow.comments) || 0
  };
  if (canViewHidden) stats.hidden = Number(hiddenStatsRow && hiddenStatsRow.hidden) || 0;
  return json({
    issues,
    pagination: { page, pageSize: limit, total, totalPages, hasNext: page < totalPages, hasPrev: page > 1 },
    stats,
    visibility: canViewHidden ? visibility : 'visible',
    serverTime: nowMs()
  });
}

async function loadIssueById(env, issueId, viewerId = 0) {
  const row = await env.DB.prepare(
    `SELECT i.id, i.title, i.body, i.status, i.admin_tag, i.created_at, i.updated_at, i.closed_at, i.hidden_at,
            u.id AS author_id, u.display_name AS author_name,
            (SELECT av.updated_at FROM avatar_objects av WHERE av.user_id = u.id) AS author_avatar_version,
            CASE WHEN u.role = 'admin' THEN 'site_admin' WHEN ma.user_id IS NOT NULL THEN 'admin' ELSE 'member' END AS author_role,
            c.id AS closed_by_id, c.display_name AS closed_by_name,
            h.id AS hidden_by_id, h.display_name AS hidden_by_name,
            (SELECT COUNT(*) FROM issue_likes il WHERE il.issue_id = i.id) AS like_count,
            EXISTS(SELECT 1 FROM issue_likes lv WHERE lv.issue_id = i.id AND lv.user_id = ?) AS liked_by_me,
            (SELECT COUNT(*) FROM comments cc WHERE cc.issue_id = i.id) AS comment_count
     FROM issues i
     JOIN users u ON u.id = i.author_id
     LEFT JOIN moderator_appointments ma ON ma.user_id = u.id
     LEFT JOIN users c ON c.id = i.closed_by
     LEFT JOIN users h ON h.id = i.hidden_by
     WHERE i.id = ?`
  ).bind(viewerId, issueId).first();
  return row ? mapIssueRow(row) : null;
}

/** GET /api/issues/:id —— 只加载单个议题的详情，不返回回复列表 */
async function handleIssueDetail(request, env, issueId) {
  const auth = await getAuth(request, env);
  const issue = await loadIssueById(env, issueId, auth ? Number(auth.user.id) : 0);
  if (!issue) return fail(404, '这个议题已经不存在了。');
  if (issue.hiddenAt) {
    if (!auth || !isModerator(auth.user)) return fail(404, '这个议题已经不存在了。');
  }
  return json({ issue });
}

/** POST /api/issues/:id/like —— 登录用户点赞或取消点赞；重复请求不会重复计数 */
async function handleToggleIssueLike(request, env, issueId) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再点赞。');
  if (!sameOrigin(request)) return fail(403, '跨站请求被拒绝。');
  const issue = await env.DB.prepare('SELECT id, hidden_at FROM issues WHERE id = ?').bind(issueId).first();
  if (!issue || (issue.hidden_at && !isModerator(auth.user))) return fail(404, '这个议题已经不存在了。');
  const now = nowMs();
  let liked = false;
  const inserted = await env.DB.prepare(
    'INSERT OR IGNORE INTO issue_likes (issue_id, user_id, created_at) VALUES (?, ?, ?)'
  ).bind(issueId, auth.user.id, now).run();
  if (Number(inserted.meta.changes) > 0) liked = true;
  else await env.DB.prepare('DELETE FROM issue_likes WHERE issue_id = ? AND user_id = ?').bind(issueId, auth.user.id).run();
  const row = await env.DB.prepare('SELECT COUNT(*) AS count FROM issue_likes WHERE issue_id = ?').bind(issueId).first();
  return json({ ok: true, issueId, liked, likeCount: Number(row && row.count) || 0 });
}

/**
 * GET /api/issues/hot —— 当前热议推荐。
 * 综合点赞(3分)、评论(2分/条)、独立评论人数(1.5分/人)，结合开放状态与最近互动时间衰减。
 */
async function handleHotIssues(request, env) {
  const url = new URL(request.url);
  const rawLimit = Number.parseInt(url.searchParams.get('limit') || '5', 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(10, Math.max(1, rawLimit)) : 5;
  const now = nowMs();
  const auth = await getAuth(request, env);
  const viewerId = auth ? Number(auth.user.id) : 0;
  const result = await env.DB.prepare(
    `SELECT i.id, i.title, i.status, i.created_at, i.updated_at,
            u.id AS author_id, u.display_name AS author_name,
            (SELECT COUNT(*) FROM issue_likes il WHERE il.issue_id = i.id) AS like_count,
            (SELECT COALESCE(MAX(il.created_at), 0) FROM issue_likes il WHERE il.issue_id = i.id) AS last_like_at,
            EXISTS(SELECT 1 FROM issue_likes lv WHERE lv.issue_id = i.id AND lv.user_id = ?) AS liked_by_me,
            (SELECT COUNT(*) FROM comments c WHERE c.issue_id = i.id) AS comment_count,
            (SELECT COUNT(DISTINCT c.author_id) FROM comments c WHERE c.issue_id = i.id) AS commenter_count,
            (SELECT COALESCE(MAX(c.created_at), 0) FROM comments c WHERE c.issue_id = i.id) AS last_comment_at
     FROM issues i JOIN users u ON u.id = i.author_id
     WHERE i.hidden_at IS NULL`
  ).bind(viewerId).all();
  const ranked = (result.results || []).map((row) => {
    const likeCount = Number(row.like_count) || 0;
    const commentCount = Number(row.comment_count) || 0;
    const commenterCount = Number(row.commenter_count) || 0;
    const lastActivity = Math.max(Number(row.last_comment_at) || 0, Number(row.last_like_at) || 0, Number(row.updated_at) || 0, Number(row.created_at) || 0);
    const idleHours = Math.max(0, now - lastActivity) / 3600000;
    const engagement = likeCount * 3 + commentCount * 2 + Math.min(commenterCount, commentCount) * 1.5;
    const recencyDecay = Math.pow(1 + idleHours / 24, -0.45);
    const statusWeight = row.status === 'open' ? 1 : 0.75;
    const score = (engagement + 1) * recencyDecay * statusWeight;
    return {
      id: row.id,
      title: row.title,
      status: row.status,
      likeCount,
      likedByMe: Boolean(row.liked_by_me),
      commentCount,
      author: { id: row.author_id, displayName: row.author_name },
      hotScore: Math.round(score * 1000) / 1000,
      _score: score,
      _lastActivity: lastActivity
    };
  }).sort((a, b) => b._score - a._score || b._lastActivity - a._lastActivity || b.likeCount - a.likeCount || b.commentCount - a.commentCount || b.id - a.id).slice(0, limit);
  return json({ issues: ranked.map(({ _score, _lastActivity, ...item }) => item), generatedAt: now });
}

/** GET /api/issues/:id/comments —— 按议题按需加载该议题的全部留言与嵌套回复 */
async function handleIssueComments(request, env, issueId) {
  const [issueRow, commentsResult] = await env.DB.batch([
    env.DB.prepare('SELECT id, hidden_at FROM issues WHERE id = ?').bind(issueId),
    env.DB.prepare(
      `SELECT c.id, c.issue_id, c.body, c.is_admin, c.created_at, c.parent_comment_id,
              u.id AS author_id, u.display_name AS author_name,
              (SELECT av.updated_at FROM avatar_objects av WHERE av.user_id = u.id) AS author_avatar_version,
              CASE WHEN u.role = 'admin' THEN 'site_admin' WHEN ma.user_id IS NOT NULL THEN 'admin' ELSE 'member' END AS author_role
       FROM comments c JOIN users u ON u.id = c.author_id
       LEFT JOIN moderator_appointments ma ON ma.user_id = u.id
       WHERE c.issue_id = ?
       ORDER BY c.created_at ASC, c.id ASC`
    ).bind(issueId)
  ]);
  if (!issueRow.results || issueRow.results.length === 0) return fail(404, '这个议题已经不存在了。');
  if (issueRow.results[0].hidden_at) {
    const auth = await getAuth(request, env);
    if (!auth || !isModerator(auth.user)) return fail(404, '这个议题已经不存在了。');
  }
  const comments = (commentsResult.results || []).map((row) => ({
    id: row.id,
    body: row.body,
    isAdmin: Boolean(row.is_admin),
    createdAt: row.created_at,
    parentId: row.parent_comment_id || null,
    author: { id: row.author_id, displayName: row.author_name, role: row.author_role, avatarVersion: row.author_avatar_version ? Number(row.author_avatar_version) : null }
  }));
  return json({ issueId, comments, count: comments.length });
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
  const isAdmin = isModerator(auth.user);
  const parsed = await readJson(request);
  if (parsed.error) return parsed.error;
  const body = checkText(parsed.body.body, 'comment');
  if (!body.ok) return fail(400, body.error);
  const issue = await env.DB.prepare('SELECT id, status, hidden_at, author_id FROM issues WHERE id = ?').bind(issueId).first();
  if (!issue) return fail(404, '这个议题已经不存在了。');
  if (issue.hidden_at && !isAdmin) return fail(404, '这个议题已经不存在了。');
  let parentId = null;
  let parent = null;
  if (parsed.body.parentId !== undefined && parsed.body.parentId !== null && parsed.body.parentId !== '') {
    const candidate = Number(parsed.body.parentId);
    if (!Number.isSafeInteger(candidate) || candidate < 1) return fail(400, '要回复的留言不存在。');
    parent = await env.DB.prepare('SELECT id, issue_id, author_id FROM comments WHERE id = ?').bind(candidate).first();
    if (!parent || parent.issue_id !== issueId) return fail(400, '要回复的留言不存在或不属于这个议题。');
    parentId = candidate;
  }
  if (issue.status === 'closed' && !isAdmin) return fail(403, '该议题已关闭，只有管理员可以继续留言。');
  const now = nowMs();
  // 条件写入：即使议题在请求处理期间被关闭，普通成员的留言也不会落库。
  const result = await env.DB.prepare(
    `INSERT INTO comments (issue_id, author_id, body, is_admin, created_at, parent_comment_id)
     SELECT ?, ?, ?, ?, ?, ?
     WHERE EXISTS (SELECT 1 FROM issues WHERE id = ? AND (status = 'open' OR ? = 1) AND (hidden_at IS NULL OR ? = 1))`
  ).bind(issueId, auth.user.id, body.value, isAdmin ? 1 : 0, now, parentId, issueId, isAdmin ? 1 : 0, isAdmin ? 1 : 0).run();
  if (!result.meta.changes) {
    const fresh = await env.DB.prepare('SELECT status, hidden_at FROM issues WHERE id = ?').bind(issueId).first();
    if (!fresh) return fail(404, '这个议题已经不存在了。');
    if (fresh.hidden_at && !isAdmin) return fail(404, '这个议题已经不存在了。');
    return fail(403, '该议题已关闭，只有管理员可以继续留言。');
  }
  await env.DB.prepare('UPDATE issues SET updated_at = ? WHERE id = ?').bind(now, issueId).run();
  const commentId = Number(result.meta.last_row_id);
  if (parentId) {
    if (parent && parent.author_id) await createNotification(env, { userId: parent.author_id, actorId: auth.user.id, issueId, commentId, type: 'reply', createdAt: now });
  } else if (issue.author_id) {
    await createNotification(env, { userId: issue.author_id, actorId: auth.user.id, issueId, commentId, type: 'comment', createdAt: now });
  }
  return json({ ok: true, comment: { id: commentId, isAdmin, createdAt: now, parentId } }, 201);
}

/* ============================================================
 * 公开个人资料（只返回可公开信息，绝不包含邮箱或凭据）
 * ============================================================ */

async function handlePublicProfile(request, env, userId) {
  const auth = await getAuth(request, env);
  const canViewHidden = Boolean(auth && isModerator(auth.user));
  const hiddenFlag = canViewHidden ? 1 : 0;
  const user = await env.DB.prepare(
    `SELECT u.id, u.display_name, u.role, u.created_at,
            EXISTS(SELECT 1 FROM moderator_appointments ma WHERE ma.user_id = u.id) AS is_appointed
            , (SELECT av.updated_at FROM avatar_objects av WHERE av.user_id = u.id) AS avatar_version
     FROM users u WHERE u.id = ?`
  ).bind(userId).first();
  if (!user) return fail(404, '没有找到这个用户。');
  const [statsResult, issuesResult, commentsResult] = await env.DB.batch([
    env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM issues WHERE author_id = ? AND (hidden_at IS NULL OR ? = 1)) AS issues,
              (SELECT COUNT(*) FROM comments c JOIN issues i ON i.id = c.issue_id
               WHERE c.author_id = ? AND (i.hidden_at IS NULL OR ? = 1)) AS comments`
    ).bind(userId, hiddenFlag, userId, hiddenFlag),
    env.DB.prepare(
      `SELECT id, title, status, admin_tag, hidden_at, created_at,
              (SELECT COUNT(*) FROM issue_likes il WHERE il.issue_id = issues.id) AS like_count
       FROM issues WHERE author_id = ? AND (hidden_at IS NULL OR ? = 1)
       ORDER BY created_at DESC, id DESC LIMIT 5`
    ).bind(userId, hiddenFlag),
    env.DB.prepare(
      `SELECT c.id, c.issue_id, c.body, c.is_admin, c.parent_comment_id, c.created_at, i.title AS issue_title
       FROM comments c JOIN issues i ON i.id = c.issue_id
       WHERE c.author_id = ? AND (i.hidden_at IS NULL OR ? = 1)
       ORDER BY c.created_at DESC, c.id DESC LIMIT 5`
    ).bind(userId, hiddenFlag)
  ]);
  const statsRow = (statsResult.results && statsResult.results[0]) || { issues: 0, comments: 0 };
  return json({
    profile: {
      id: user.id,
      displayName: user.display_name,
      role: resolveRole(user.role, Boolean(user.is_appointed)),
      avatarVersion: user.avatar_version ? Number(user.avatar_version) : null,
      createdAt: user.created_at,
      stats: { issues: Number(statsRow.issues) || 0, comments: Number(statsRow.comments) || 0 },
      recentIssues: (issuesResult.results || []).map((row) => ({
        id: row.id, title: row.title, status: row.status, adminTag: row.admin_tag || '', hiddenAt: row.hidden_at || null, createdAt: row.created_at, likeCount: Number(row.like_count) || 0
      })),
      recentComments: (commentsResult.results || []).map((row) => ({
        id: row.id, issueId: row.issue_id, issueTitle: row.issue_title, body: row.body,
        isAdmin: Boolean(row.is_admin), parentId: row.parent_comment_id || null, createdAt: row.created_at
      }))
    }
  });
}

/** GET /api/members —— 公开的注册成员目录（只含昵称、角色、加入时间，不含邮箱） */
async function handleListMembers(request, env) {
  const url = new URL(request.url);
  const rawPage = Number.parseInt(url.searchParams.get('page') || '1', 10);
  let page = Number.isFinite(rawPage) && rawPage > 0 ? Math.min(rawPage, 1000000) : 1;
  const rawLimit = Number.parseInt(url.searchParams.get('limit') || '8', 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, rawLimit)) : 8;
  const totalRow = await env.DB.prepare('SELECT COUNT(*) AS total FROM users').first();
  const total = Number(totalRow && totalRow.total) || 0;
  const totalPages = total > 0 ? Math.ceil(total / limit) : 0;
  if (totalPages > 0 && page > totalPages) page = totalPages;
  if (total === 0) page = 1;
  const offset = (page - 1) * limit;
  const result = await env.DB.prepare(
    `SELECT u.id, u.display_name, u.role, u.created_at,
            EXISTS(SELECT 1 FROM moderator_appointments ma WHERE ma.user_id = u.id) AS is_appointed,
            (SELECT av.updated_at FROM avatar_objects av WHERE av.user_id = u.id) AS avatar_version
     FROM users u
     ORDER BY CASE WHEN u.role = 'admin' THEN 0
                   WHEN EXISTS(SELECT 1 FROM moderator_appointments ma WHERE ma.user_id = u.id) THEN 1
                   ELSE 2 END,
              u.created_at DESC, u.id DESC
     LIMIT ? OFFSET ?`
  ).bind(limit, offset).all();
  const members = (result.results || []).map((row) => ({
    id: row.id,
    displayName: row.display_name,
    role: resolveRole(row.role, Boolean(row.is_appointed)),
    avatarVersion: row.avatar_version ? Number(row.avatar_version) : null,
    createdAt: row.created_at
  }));
  return json({ members, total, page, pageSize: limit, totalPages });
}

async function handleIssueStatus(request, env, issueId, nextStatus) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再继续。');
  if (!isModerator(auth.user)) return fail(403, '只有管理员可以更改议题状态。');
  const issue = await env.DB.prepare('SELECT id, status, author_id FROM issues WHERE id = ?').bind(issueId).first();
  if (!issue) return fail(404, '这个议题已经不存在了。');
  if (issue.status === nextStatus) return json({ ok: true, unchanged: true });
  const now = nowMs();
  let changed = false;
  if (nextStatus === 'closed') {
    const result = await env.DB.prepare(
      `UPDATE issues SET status = 'closed', closed_at = ?, closed_by = ?, updated_at = ? WHERE id = ? AND status = 'open'`
    ).bind(now, auth.user.id, now, issueId).run();
    changed = Boolean(result.meta.changes);
  } else {
    const result = await env.DB.prepare(
      `UPDATE issues SET status = 'open', closed_at = NULL, closed_by = NULL, updated_at = ? WHERE id = ? AND status = 'closed'`
    ).bind(now, issueId).run();
    changed = Boolean(result.meta.changes);
  }
  if (changed && issue.author_id) await createNotification(env, { userId: issue.author_id, actorId: auth.user.id, issueId, type: nextStatus === 'closed' ? 'closed' : 'reopened', createdAt: now });
  return json({ ok: true });
}

async function handleSetIssueTag(request, env, issueId) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再继续。');
  if (!isModerator(auth.user)) return fail(403, '只有管理员可以设置议题标签。');
  const parsed = await readJson(request);
  if (parsed.error) return parsed.error;
  if (typeof parsed.body.tag !== 'string') return fail(400, '标签格式不正确。');
  const tag = parsed.body.tag.replace(/\s+/g, ' ').trim();
  if (tag.length > 20) return fail(400, '标签最多 20 个字。');
  const issue = await env.DB.prepare('SELECT id FROM issues WHERE id = ?').bind(issueId).first();
  if (!issue) return fail(404, '这个议题已经不存在了。');
  await env.DB.prepare('UPDATE issues SET admin_tag = ? WHERE id = ?').bind(tag, issueId).run();
  return json({ ok: true, tag });
}

/* ============================================================
 * 帖子治理：网站管理员和任命的普通管理员均可隐藏或删除帖子。
 * 隐藏帖子仅管理员列表、详情及回复接口可见；删除会连同回复永久移除。
 * ============================================================ */

async function handleSetIssueHidden(request, env, issueId, hidden) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再继续。');
  if (!isModerator(auth.user)) return fail(403, '只有管理员可以隐藏或取消隐藏帖子。');
  const issue = await env.DB.prepare('SELECT id, hidden_at FROM issues WHERE id = ?').bind(issueId).first();
  if (!issue) return fail(404, '这个帖子已经不存在了。');
  if (hidden) {
    if (issue.hidden_at) return json({ ok: true, unchanged: true, hiddenAt: issue.hidden_at });
    const now = nowMs();
    await env.DB.prepare('UPDATE issues SET hidden_at = ?, hidden_by = ? WHERE id = ? AND hidden_at IS NULL')
      .bind(now, auth.user.id, issueId).run();
    return json({ ok: true, hiddenAt: now });
  }
  if (!issue.hidden_at) return json({ ok: true, unchanged: true });
  await env.DB.prepare('UPDATE issues SET hidden_at = NULL, hidden_by = NULL WHERE id = ?').bind(issueId).run();
  return json({ ok: true, hiddenAt: null });
}

async function handleDeleteIssue(request, env, issueId) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再继续。');
  if (!isModerator(auth.user)) return fail(403, '只有管理员可以删除帖子。');
  const issue = await env.DB.prepare('SELECT id FROM issues WHERE id = ?').bind(issueId).first();
  if (!issue) return fail(404, '这个帖子已经不存在了。');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM comments WHERE issue_id = ?').bind(issueId),
    env.DB.prepare('DELETE FROM issues WHERE id = ?').bind(issueId)
  ]);
  return json({ ok: true, deletedId: issueId });
}

/* ============================================================
 * 消息中心：仅返回当前登录用户自己的通知。
 * ============================================================ */

async function countVisibleUnreadNotifications(env, auth) {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS count FROM notifications n LEFT JOIN issues i ON i.id = n.issue_id
     WHERE n.user_id = ? AND n.read_at IS NULL AND (n.type = 'broadcast' OR i.hidden_at IS NULL OR ? = 1)`
  ).bind(auth.user.id, isModerator(auth.user) ? 1 : 0).first();
  return Number(row && row.count) || 0;
}

/** GET /api/notifications/unread-count —— 右上角红点的轻量轮询接口 */
async function handleUnreadNotificationCount(request, env) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再查看消息。');
  return json({ unreadCount: await countVisibleUnreadNotifications(env, auth), canBroadcast: isModerator(auth.user) });
}

/** GET /api/notifications?limit=30&before=<id> —— 当前用户的消息，按最新排序 */
async function handleListNotifications(request, env) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再查看消息。');
  const url = new URL(request.url);
  const rawLimit = Number.parseInt(url.searchParams.get('limit') || '30', 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, rawLimit)) : 30;
  const rawBefore = Number.parseInt(url.searchParams.get('before') || '', 10);
  const before = Number.isSafeInteger(rawBefore) && rawBefore > 0 ? rawBefore : null;
  const rawType = url.searchParams.get('type') || 'all';
  const category = rawType === 'comment' || rawType === 'reply' || rawType === 'system' ? rawType : 'all';
  const canSeeHidden = isModerator(auth.user) ? 1 : 0;
  const conditions = ['n.user_id = ?', "(n.type = 'broadcast' OR i.hidden_at IS NULL OR ? = 1)"];
  const binds = [auth.user.id, canSeeHidden];
  if (category === 'comment' || category === 'reply') { conditions.push('n.type = ?'); binds.push(category); }
  else if (category === 'system') conditions.push("n.type IN ('closed', 'reopened', 'broadcast')");
  if (before) { conditions.push('n.id < ?'); binds.push(before); }
  binds.push(limit + 1);
  const rows = await env.DB.prepare(
    `SELECT n.id, n.type, n.issue_id, n.comment_id, n.created_at, n.read_at,
            a.id AS actor_id, a.display_name AS actor_name,
            i.title AS issue_title, i.status AS issue_status,
            c.body AS comment_body, b.id AS broadcast_id, b.title AS broadcast_title, b.body AS broadcast_body
     FROM notifications n
     LEFT JOIN issues i ON i.id = n.issue_id
     LEFT JOIN users a ON a.id = n.actor_id
     LEFT JOIN comments c ON c.id = n.comment_id
     LEFT JOIN broadcasts b ON b.id = n.broadcast_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY n.created_at DESC, n.id DESC LIMIT ?`
  ).bind(...binds).all();
  const all = rows.results || [];
  const hasMore = all.length > limit;
  const notifications = all.slice(0, limit).map((row) => ({
    id: Number(row.id),
    type: row.type,
    actor: { id: row.actor_id ? Number(row.actor_id) : null, displayName: row.actor_name || '已注销用户' },
    issue: row.issue_id ? { id: Number(row.issue_id), title: row.issue_title, status: row.issue_status } : null,
    comment: row.comment_id ? { id: Number(row.comment_id), excerpt: makeExcerpt(row.comment_body || '', 160) } : null,
    broadcast: row.broadcast_id ? { id: Number(row.broadcast_id), title: row.broadcast_title, excerpt: makeExcerpt(row.broadcast_body || '', 160) } : null,
    createdAt: Number(row.created_at),
    readAt: row.read_at ? Number(row.read_at) : null
  }));
  return json({ notifications, unreadCount: await countVisibleUnreadNotifications(env, auth), hasMore, category });
}

/** POST /api/notifications/read —— 打开消息中心后，将自己的全部通知标为已读 */
async function handleReadNotifications(request, env) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再继续。');
  if (!sameOrigin(request)) return fail(403, '跨站请求被拒绝。');
  const now = nowMs();
  await env.DB.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL').bind(now, auth.user.id).run();
  return json({ ok: true, readAt: now, unreadCount: 0 });
}

/* ============================================================
 * 全站信：仅网站管理员和任命的管理员可发布。
 * delivery=inbox 写入每个注册用户的消息中心；delivery=popup 由在线登录用户逐一确认。
 * ============================================================ */

async function handleCreateBroadcast(request, env) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再继续。');
  if (!isModerator(auth.user)) return fail(403, '只有管理员可以发布全站信。');
  const parsed = await readJson(request);
  if (parsed.error) return parsed.error;
  const delivery = parsed.body.delivery;
  if (delivery !== 'inbox' && delivery !== 'popup') return fail(400, '请选择消息中心或全站弹窗。');
  if (typeof parsed.body.title !== 'string' || typeof parsed.body.body !== 'string') return fail(400, '请填写标题和正文。');
  const title = parsed.body.title.replace(/\s+/g, ' ').trim();
  const body = parsed.body.body.replace(/\r\n?/g, '\n').trim();
  if (!title) return fail(400, '请填写标题。');
  if (title.length > 50) return fail(400, '标题最多 50 个字。');
  if (!body) return fail(400, '请填写正文。');
  if (body.length > 1000) return fail(400, '正文最多 1000 个字。');
  const now = nowMs();
  let result;
  try {
    result = await env.DB.prepare(
      'INSERT INTO broadcasts (title, body, delivery, created_by, created_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(title, body, delivery, auth.user.id, now).run();
  } catch (err) { console.error('Broadcast insert failed', err); return fail(503, '发布失败，请稍后重试。'); }
  const broadcastId = Number(result.meta.last_row_id);
  if (!Number.isSafeInteger(broadcastId) || broadcastId < 1) return fail(503, '发布失败，请稍后重试。');
  let recipients = 0;
  if (delivery === 'inbox') {
    try {
      const delivered = await env.DB.prepare(
        `INSERT INTO notifications (user_id, actor_id, issue_id, comment_id, broadcast_id, type, created_at)
         SELECT id, ?, NULL, NULL, ?, 'broadcast', ? FROM users`
      ).bind(auth.user.id, broadcastId, now).run();
      recipients = Number(delivered.meta.changes) || 0;
    } catch (err) {
      console.error('Broadcast delivery failed', broadcastId, err);
      try { await env.DB.prepare('DELETE FROM broadcasts WHERE id = ?').bind(broadcastId).run(); } catch (cleanupErr) { console.error('Broadcast rollback failed', cleanupErr); }
      return fail(503, '发布失败，请稍后重试。');
    }
  } else {
    const countRow = await env.DB.prepare('SELECT COUNT(*) AS count FROM users').first();
    recipients = Number(countRow && countRow.count) || 0;
  }
  return json({ ok: true, broadcast: { id: broadcastId, title, body, delivery, createdAt: now, actor: { id: auth.user.id, displayName: auth.user.displayName } }, recipients }, 201);
}

async function handlePendingPopup(request, env) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再查看消息。');
  const row = await env.DB.prepare(
    `SELECT b.id, b.title, b.body, b.created_at, a.display_name AS actor_name
     FROM broadcasts b LEFT JOIN users a ON a.id = b.created_by
     WHERE b.delivery = 'popup' AND NOT EXISTS (
       SELECT 1 FROM broadcast_receipts r WHERE r.broadcast_id = b.id AND r.user_id = ?
     ) ORDER BY b.created_at ASC, b.id ASC LIMIT 1`
  ).bind(auth.user.id).first();
  return json({ popup: row ? { id: Number(row.id), title: row.title, body: row.body, createdAt: Number(row.created_at), actor: { displayName: row.actor_name || '管理员' } } : null });
}

async function handlePopupSeen(request, env, broadcastId) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再继续。');
  if (!sameOrigin(request)) return fail(403, '跨站请求被拒绝。');
  const broadcast = await env.DB.prepare("SELECT id FROM broadcasts WHERE id = ? AND delivery = 'popup'").bind(broadcastId).first();
  if (!broadcast) return fail(404, '这份全站通知不存在。');
  await env.DB.prepare('INSERT OR IGNORE INTO broadcast_receipts (broadcast_id, user_id, seen_at) VALUES (?, ?, ?)').bind(broadcastId, auth.user.id, nowMs()).run();
  return json({ ok: true });
}

/** GET /api/broadcasts —— 管理员查看已发布的全站弹窗及确认人数 */
async function handleListBroadcasts(request, env) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再继续。');
  if (!isModerator(auth.user)) return fail(403, '只有管理员可以管理全站弹窗。');
  const rows = await env.DB.prepare(
    `SELECT b.id, b.title, b.body, b.delivery, b.created_at,
            a.display_name AS actor_name,
            (SELECT COUNT(*) FROM broadcast_receipts r WHERE r.broadcast_id = b.id) AS seen_count,
            (SELECT COUNT(*) FROM users) AS recipient_count
     FROM broadcasts b LEFT JOIN users a ON a.id = b.created_by
     WHERE b.delivery = 'popup'
     ORDER BY b.created_at DESC, b.id DESC LIMIT 100`
  ).all();
  return json({
    broadcasts: (rows.results || []).map((row) => ({
      id: Number(row.id),
      title: row.title,
      body: row.body,
      delivery: row.delivery,
      createdAt: Number(row.created_at),
      actor: { displayName: row.actor_name || '管理员' },
      seenCount: Number(row.seen_count) || 0,
      recipientCount: Number(row.recipient_count) || 0
    }))
  });
}

/** DELETE /api/broadcasts/:id —— 仅允许删除全站弹窗，消息中心类型不可删除 */
async function handleDeleteBroadcast(request, env, broadcastId) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再继续。');
  if (!isModerator(auth.user)) return fail(403, '只有管理员可以删除全站弹窗。');
  if (!sameOrigin(request)) return fail(403, '跨站请求被拒绝。');
  const broadcast = await env.DB.prepare('SELECT id, title, delivery FROM broadcasts WHERE id = ?').bind(broadcastId).first();
  if (!broadcast) return fail(404, '这份全站信不存在或已经删除。');
  if (broadcast.delivery !== 'popup') return fail(403, '只能删除弹窗类型的全站信，消息中心全站信不可删除。');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM notifications WHERE broadcast_id = ?').bind(broadcastId),
    env.DB.prepare('DELETE FROM broadcast_receipts WHERE broadcast_id = ?').bind(broadcastId),
    env.DB.prepare("DELETE FROM broadcasts WHERE id = ? AND delivery = 'popup'").bind(broadcastId)
  ]);
  return json({ ok: true, id: broadcastId, title: broadcast.title });
}

/* ============================================================
 * 蓝图列表：.vehicle 文件与可选图片上传、列表、详情、下载
 * 文件与图片字节存 R2；D1 保存编号、元数据和用量。
 * ============================================================ */

function isUploadedFile(value) {
  return Boolean(value && typeof value === 'object' && typeof value.name === 'string' && typeof value.size === 'number' && typeof value.arrayBuffer === 'function');
}

function resourceFileName(raw) {
  const value = String(raw || '').trim();
  const name = value.split(/[\\/]/).pop() || '';
  if (!name || name.length > 180 || /[\u0000-\u001f\u007f]/.test(name)) return null;
  if (name.length <= 8 || !name.toLowerCase().endsWith('.vehicle')) return null;
  return name;
}

function resourceImageExtension(mime) {
  return { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }[mime] || 'bin';
}

function resourceAttachmentHeader(fileName) {
  const fallback = String(fileName || 'download.vehicle').replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download.vehicle';
  let encoded = 'download.vehicle';
  try { encoded = encodeURIComponent(fileName); } catch (err) { encoded = 'download.vehicle'; }
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

async function reserveResourceStorage(env, bytes, putCount, now) {
  const period = avatarPeriod(now);
  const result = await env.DB.prepare(
    `UPDATE avatar_r2_usage
     SET storage_bytes = storage_bytes + ?,
         period = ?,
         class_a = CASE WHEN period = ? THEN class_a + ? ELSE ? END,
         class_b = CASE WHEN period = ? THEN class_b ELSE 0 END
     WHERE id = 1
       AND storage_bytes + ? >= 0 AND storage_bytes + ? <= ?
       AND (period <> ? OR class_a + ? <= ?)`
  ).bind(
    bytes, period, period, putCount, putCount, period,
    bytes, bytes, AVATAR_STORAGE_BUDGET_BYTES,
    period, putCount, AVATAR_CLASS_A_BUDGET
  ).run();
  return Boolean(result.meta.changes);
}

async function deleteResourceObjects(env, keys) {
  for (const key of keys) {
    try { await env.RESOURCES.delete(key); } catch (err) { console.error('Resource object cleanup failed', key, err); }
  }
}

function resourceSummary(row) {
  return {
    id: Number(row.id),
    title: row.title,
    description: row.description || '',
    fileName: row.file_name,
    fileSize: Number(row.file_size),
    downloadCount: Number(row.download_count) || 0,
    createdAt: Number(row.created_at),
    coverImageId: row.cover_image_id ? Number(row.cover_image_id) : null,
    imageCount: Number(row.image_count) || 0,
    author: {
      id: Number(row.author_id),
      displayName: row.author_name,
      role: resolveRole(row.author_role, Boolean(row.author_appointed))
    }
  };
}

const RESOURCE_SELECT = `
  SELECT r.id, r.title, r.description, r.author_id, r.file_name, r.file_size, r.download_count, r.created_at,
         u.display_name AS author_name, u.role AS author_role,
         EXISTS(SELECT 1 FROM moderator_appointments ma WHERE ma.user_id = u.id) AS author_appointed,
         (SELECT ri.id FROM resource_images ri WHERE ri.resource_id = r.id ORDER BY ri.position, ri.id LIMIT 1) AS cover_image_id,
         (SELECT COUNT(*) FROM resource_images ri WHERE ri.resource_id = r.id) AS image_count
  FROM resources r JOIN users u ON u.id = r.author_id`;

async function handleListResources(request, env) {
  const url = new URL(request.url);
  const rawPage = Number.parseInt(url.searchParams.get('page') || '1', 10);
  const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.min(rawPage, 1000000) : 1;
  const rawLimit = Number.parseInt(url.searchParams.get('limit') || '12', 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, rawLimit)) : 12;
  const query = String(url.searchParams.get('q') || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  const rawSort = url.searchParams.get('sort');
  const sort = rawSort === 'downloads' || rawSort === 'oldest' ? rawSort : 'newest';
  const orderBy = { newest: 'r.created_at DESC, r.id DESC', downloads: 'r.download_count DESC, r.created_at DESC, r.id DESC', oldest: 'r.created_at ASC, r.id ASC' }[sort];
  let where = '';
  let filters = [];
  if (query) {
    const pattern = '%' + query.replace(/[!%_]/g, '!$&') + '%';
    where = " WHERE (r.title LIKE ? ESCAPE '!' OR r.description LIKE ? ESCAPE '!' OR r.file_name LIKE ? ESCAPE '!' OR u.display_name LIKE ? ESCAPE '!')";
    filters = [pattern, pattern, pattern, pattern];
  }
  const totalRow = await env.DB.prepare('SELECT COUNT(*) AS total FROM resources r JOIN users u ON u.id = r.author_id' + where).bind(...filters).first();
  const total = Number(totalRow && totalRow.total) || 0;
  const totalPages = Math.ceil(total / limit);
  const result = await env.DB.prepare(
    RESOURCE_SELECT + where + ' ORDER BY ' + orderBy + ' LIMIT ? OFFSET ?'
  ).bind(...filters, limit, (page - 1) * limit).all();
  const resources = (result.results || []).map(resourceSummary);
  return json({ resources, page, limit, total, totalPages, hasNext: page * limit < total, hasPrev: page > 1, query, sort });
}

async function handleResourceDetail(request, env, resourceId) {
  const row = await env.DB.prepare(RESOURCE_SELECT + ' WHERE r.id = ?').bind(resourceId).first();
  if (!row) return fail(404, '资源不存在。');
  const imagesResult = await env.DB.prepare(
    'SELECT id, mime_type, size_bytes, position FROM resource_images WHERE resource_id = ? ORDER BY position, id'
  ).bind(resourceId).all();
  const images = (imagesResult.results || []).map((image) => ({
    id: Number(image.id),
    mimeType: image.mime_type,
    sizeBytes: Number(image.size_bytes),
    url: '/api/resource-images/' + image.id
  }));
  return json({ resource: { ...resourceSummary(row), fileUrl: '/api/resources/' + resourceId + '/file', images } });
}

async function handleCreateResource(request, env) {
  if (!env.RESOURCES) return fail(503, '蓝图列表暂时不可用，请稍后重试。');
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再继续。');
  if (!sameOrigin(request)) return fail(403, '跨站请求被拒绝。');
  const contentType = String(request.headers.get('Content-Type') || '').toLowerCase();
  if (!contentType.startsWith('multipart/form-data')) return fail(415, '请求格式不正确。');
  const declared = Number(request.headers.get('Content-Length') || '');
  if (Number.isFinite(declared) && declared > RESOURCE_MAX_REQUEST_BYTES) return fail(413, '上传内容过大。');
  let form;
  try { form = await request.formData(); }
  catch (err) { return fail(400, '请求格式不正确。'); }
  const rawTitle = form.get('title');
  const rawDescription = form.get('description');
  if (typeof rawTitle !== 'string') return fail(400, '请填写标题。');
  if (rawDescription !== null && typeof rawDescription !== 'string') return fail(400, '请求格式不正确。');
  const title = rawTitle.replace(/\s+/g, ' ').trim();
  const description = String(rawDescription || '').replace(/\r\n/g, '\n').trim();
  if (!title) return fail(400, '请填写标题。');
  if (title.length > RESOURCE_TITLE_MAX) return fail(400, `标题最多 ${RESOURCE_TITLE_MAX} 个字。`);
  if (description.length > RESOURCE_DESCRIPTION_MAX) return fail(400, `介绍最多 ${RESOURCE_DESCRIPTION_MAX} 个字。`);
  const fileEntry = form.get('file');
  if (!isUploadedFile(fileEntry) || !fileEntry.name) return fail(400, '请选择文件。');
  const fileName = resourceFileName(fileEntry.name);
  if (!fileName) return fail(415, '仅支持 .vehicle 文件。');
  if (fileEntry.size <= 0) return fail(400, '文件不能为空。');
  if (fileEntry.size > RESOURCE_MAX_FILE_BYTES) return fail(413, '文件不能超过 40MB。');
  let fileBytes;
  try { fileBytes = new Uint8Array(await fileEntry.arrayBuffer()); }
  catch (err) { return fail(400, '文件读取失败，请重新选择。'); }
  if (!fileBytes.length) return fail(400, '文件不能为空。');
  if (fileBytes.length > RESOURCE_MAX_FILE_BYTES) return fail(413, '文件不能超过 40MB。');
  const imageEntries = form.getAll('images');
  if (imageEntries.length > RESOURCE_MAX_IMAGE_COUNT) return fail(400, `最多上传 ${RESOURCE_MAX_IMAGE_COUNT} 张图片。`);
  const images = [];
  let imageTotal = 0;
  for (const entry of imageEntries) {
    if (!isUploadedFile(entry) || entry.size <= 0) return fail(400, '图片格式无效。');
    if (imageTotal + entry.size > RESOURCE_MAX_IMAGE_TOTAL_BYTES) return fail(413, '图片总共不能超过 5MB。');
    let bytes;
    try { bytes = new Uint8Array(await entry.arrayBuffer()); }
    catch (err) { return fail(400, '图片读取失败，请重新选择。'); }
    imageTotal += bytes.length;
    if (imageTotal > RESOURCE_MAX_IMAGE_TOTAL_BYTES) return fail(413, '图片总共不能超过 5MB。');
    const mime = detectAvatarType(bytes);
    if (!mime || !RESOURCE_IMAGE_TYPES.includes(mime)) return fail(415, '仅支持 JPG、PNG、WebP 或 GIF 图片。');
    images.push({ bytes, mime, size: bytes.length });
  }
  const now = nowMs();
  const totalBytes = fileBytes.length + imageTotal;
  const reserved = await reserveResourceStorage(env, totalBytes, 1 + images.length, now);
  if (!reserved) return json({ error: '存储空间不足，请稍后再试。', code: 'RESOURCE_STORAGE_BUDGET' }, 503);
  const token = bytesToHex(randomBytes(16));
  const fileKey = 'resources/' + token + '/file.vehicle';
  const objects = [{ key: fileKey, bytes: fileBytes, mime: 'application/octet-stream' }];
  images.forEach((image, index) => {
    objects.push({
      key: 'resources/' + token + '/image-' + (index + 1) + '.' + resourceImageExtension(image.mime),
      bytes: image.bytes, mime: image.mime
    });
  });
  const uploaded = [];
  try {
    for (const object of objects) {
      const stored = await env.RESOURCES.put(object.key, object.bytes, {
        httpMetadata: {
          contentType: object.mime,
          cacheControl: object.key === fileKey ? 'private, no-store' : 'public, max-age=31536000, immutable'
        },
        customMetadata: { upload: token }
      });
      if (!stored) throw new Error('R2 put returned empty result');
      uploaded.push(object.key);
    }
  } catch (err) {
    console.error('Resource upload to R2 failed', err);
    await deleteResourceObjects(env, uploaded);
    await releaseAvatarStorageReservation(env, totalBytes);
    return fail(503, '上传失败，请稍后重试。');
  }
  let insertedId = null;
  try {
    const insert = await env.DB.prepare(
      `INSERT INTO resources (title, description, author_id, file_key, file_name, file_size, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(title, description, auth.user.id, fileKey, fileName, fileBytes.length, now, now).run();
    insertedId = Number(insert.meta.last_row_id);
    if (!Number.isSafeInteger(insertedId) || insertedId < 1) throw new Error('Resource insert returned no ID');
    if (images.length) {
      await env.DB.batch(images.map((image, index) => env.DB.prepare(
        'INSERT INTO resource_images (resource_id, image_key, mime_type, size_bytes, position, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).bind(insertedId, objects[index + 1].key, image.mime, image.size, index, now)));
    }
  } catch (err) {
    console.error('Resource metadata commit failed', err);
    if (insertedId) {
      try { await env.DB.prepare('DELETE FROM resources WHERE id = ?').bind(insertedId).run(); } catch (cleanupErr) { console.error('Resource row rollback failed', cleanupErr); }
    }
    await deleteResourceObjects(env, uploaded);
    await releaseAvatarStorageReservation(env, totalBytes);
    return fail(503, '上传失败，请稍后重试。');
  }
  return json({ ok: true, id: insertedId }, 201);
}

async function handleDeleteResource(request, env, resourceId) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再继续。');
  if (!sameOrigin(request)) return fail(403, '跨站请求被拒绝。');
  if (!env.RESOURCES) return fail(503, '蓝图列表暂时不可用，请稍后重试。');
  const row = await env.DB.prepare('SELECT id, author_id, file_key, file_size FROM resources WHERE id = ?').bind(resourceId).first();
  if (!row) return fail(404, '资源不存在。');
  if (Number(row.author_id) !== Number(auth.user.id) && !isModerator(auth.user)) return fail(403, '没有权限删除这个资源。');
  const imageResult = await env.DB.prepare('SELECT image_key, size_bytes FROM resource_images WHERE resource_id = ?').bind(resourceId).all();
  const images = imageResult.results || [];
  let freedBytes = 0;
  try {
    await env.RESOURCES.delete(row.file_key);
    freedBytes += Number(row.file_size) || 0;
  } catch (err) { console.error('Resource file delete failed', resourceId, err); }
  for (const image of images) {
    try {
      await env.RESOURCES.delete(image.image_key);
      freedBytes += Number(image.size_bytes) || 0;
    } catch (err) { console.error('Resource image delete failed', resourceId, image.image_key, err); }
  }
  await env.DB.batch([
    env.DB.prepare('DELETE FROM resource_images WHERE resource_id = ?').bind(resourceId),
    env.DB.prepare('DELETE FROM resources WHERE id = ?').bind(resourceId),
    env.DB.prepare('UPDATE avatar_r2_usage SET storage_bytes = MAX(0, storage_bytes - ?) WHERE id = 1').bind(freedBytes)
  ]);
  return json({ ok: true, id: resourceId });
}

async function handleGetResourceFile(request, env, resourceId) {
  const row = await env.DB.prepare(
    'SELECT id, file_key, file_name, file_size FROM resources WHERE id = ?'
  ).bind(resourceId).first();
  if (!row) return fail(404, '资源不存在。');
  const headers = {
    'content-type': 'application/octet-stream',
    'content-length': String(row.file_size),
    'content-disposition': resourceAttachmentHeader(row.file_name),
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cross-origin-resource-policy': 'same-origin'
  };
  if (request.method.toUpperCase() === 'HEAD') return new Response(null, { status: 200, headers });
  if (!env.RESOURCES) return fail(503, '蓝图列表暂时不可用，请稍后重试。');
  const allowed = await reserveAvatarRead(env);
  if (!allowed) return json({ error: '本月下载次数已达上限，请稍后再试。', code: 'AVATAR_CLASS_B_BUDGET' }, 503, { 'Retry-After': '3600' });
  let object;
  try { object = await env.RESOURCES.get(row.file_key); }
  catch (err) { console.error('Resource file get failed', err); return fail(503, '下载失败，请稍后重试。'); }
  if (!object) return fail(404, '文件不存在。');
  try { await env.DB.prepare('UPDATE resources SET download_count = download_count + 1 WHERE id = ?').bind(resourceId).run(); }
  catch (err) { console.error('Resource download count failed', resourceId, err); }
  return new Response(object.body, { status: 200, headers });
}

async function handleGetResourceImage(request, env, imageId) {
  if (!env.RESOURCES) return fail(503, '蓝图列表暂时不可用，请稍后重试。');
  const row = await env.DB.prepare(
    'SELECT id, image_key, mime_type, size_bytes FROM resource_images WHERE id = ?'
  ).bind(imageId).first();
  if (!row) return fail(404, '图片不存在。');
  const size = Number(row.size_bytes);
  const etag = '"resource-image-' + imageId + '-' + size + '"';
  const headers = {
    'content-type': row.mime_type,
    'content-length': String(size),
    'etag': etag,
    'cache-control': 'public, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cross-origin-resource-policy': 'same-origin'
  };
  if (request.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers });
  if (request.method.toUpperCase() === 'HEAD') return new Response(null, { status: 200, headers });
  const cache = avatarCache();
  const cacheKey = new Request(new URL('/__resource_image_cache/v1/' + imageId, new URL(request.url).origin).toString(), { method: 'GET' });
  let bytes = null;
  if (cache) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const buffer = await cached.arrayBuffer();
        if (buffer.byteLength === size) bytes = new Uint8Array(buffer);
      }
    } catch (err) { console.error('Resource image cache read failed', err); }
  }
  if (!bytes) {
    const allowed = await reserveAvatarRead(env);
    if (!allowed) return json({ error: '本月图片访问次数已达上限，请稍后再试。', code: 'AVATAR_CLASS_B_BUDGET' }, 503, { 'Retry-After': '3600' });
    let object;
    try { object = await env.RESOURCES.get(row.image_key); }
    catch (err) { console.error('Resource image get failed', err); return fail(503, '图片读取失败，请稍后重试。'); }
    if (!object) return fail(404, '图片不存在。');
    const buffer = await object.arrayBuffer();
    bytes = new Uint8Array(buffer);
    if (bytes.length !== size) console.error('Resource image size mismatch', { imageId, expected: size, actual: bytes.length });
    if (cache) {
      try { await cache.put(cacheKey, new Response(bytes, { status: 200, headers })); }
      catch (err) { console.error('Resource image cache write failed', err); }
    }
  }
  return new Response(bytes, { status: 200, headers });
}

/* ============================================================
 * 网站管理员专属：任命 / 撤销普通管理员
 * 被任命的普通管理员有议题管理权限，但没有任命权。
 * ============================================================ */

async function handleSetUserRole(request, env, targetId) {
  const auth = await getAuth(request, env);
  if (!auth) return fail(401, '请先登录后再继续。');
  if (auth.user.role !== 'site_admin') return fail(403, '只有网站管理员可以任命或撤销管理员。');
  const parsed = await readJson(request);
  if (parsed.error) return parsed.error;
  const nextRole = parsed.body.role;
  if (nextRole !== 'admin' && nextRole !== 'member') return fail(400, '只能设置为管理员或普通成员。');
  const target = await env.DB.prepare(
    `SELECT u.id, u.display_name, u.role,
            EXISTS(SELECT 1 FROM moderator_appointments ma WHERE ma.user_id = u.id) AS is_appointed
     FROM users u WHERE u.id = ?`
  ).bind(targetId).first();
  if (!target) return fail(404, '没有找到这个用户。');
  const currentRole = resolveRole(target.role, Boolean(target.is_appointed));
  if (currentRole === 'site_admin') return fail(400, '网站管理员身份不可通过此操作更改。');
  if (nextRole === 'admin') {
    await env.DB.prepare(
      'INSERT OR IGNORE INTO moderator_appointments (user_id, appointed_by, appointed_at) VALUES (?, ?, ?)'
    ).bind(target.id, auth.user.id, nowMs()).run();
  } else {
    await env.DB.prepare('DELETE FROM moderator_appointments WHERE user_id = ?').bind(target.id).run();
  }
  return json({ ok: true, user: { id: target.id, displayName: target.display_name, role: nextRole } });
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
  if (path === '/api/auth/verify-email' && method === 'POST') return handleVerifyEmail(request, env);
  if (path === '/api/auth/resend-verification' && method === 'POST') return handleResendVerification(request, env);
  if (path === '/api/auth/logout' && method === 'POST') return handleLogout(request, env);
  if (path === '/api/auth/me' && method === 'GET') return handleMe(request, env);
  if (path === '/api/account/profile' && method === 'PATCH') return handleUpdateProfile(request, env);
  if (path === '/api/account/password' && method === 'POST') return handleChangePassword(request, env);
  if (path === '/api/account/avatar' && method === 'POST') return handleUploadAvatar(request, env);
  if (path === '/api/account/avatar' && method === 'DELETE') return handleDeleteAvatar(request, env);
  // 兼容旧路径：/api/forum 现在等同于分页的 GET /api/issues，不再返回全量留言。
  if ((path === '/api/issues' || path === '/api/forum') && method === 'GET') return handleListIssues(request, env);
  if (path === '/api/issues' && method === 'POST') return handleCreateIssue(request, env);
  if (path === '/api/members' && method === 'GET') return handleListMembers(request, env);
  if (path === '/api/resources' && method === 'GET') return handleListResources(request, env);
  if (path === '/api/resources' && method === 'POST') return handleCreateResource(request, env);
  const resourceFileMatch = path.match(/^\/api\/resources\/(\d+)\/file$/);
  if (resourceFileMatch && (method === 'GET' || method === 'HEAD')) {
    const resourceId = Number(resourceFileMatch[1]);
    if (!Number.isSafeInteger(resourceId) || resourceId < 1) return fail(404, '资源不存在。');
    return handleGetResourceFile(request, env, resourceId);
  }
  const resourceMatch = path.match(/^\/api\/resources\/(\d+)$/);
  if (resourceMatch && method === 'GET') {
    const resourceId = Number(resourceMatch[1]);
    if (!Number.isSafeInteger(resourceId) || resourceId < 1) return fail(404, '资源不存在。');
    return handleResourceDetail(request, env, resourceId);
  }
  if (resourceMatch && method === 'DELETE') {
    const resourceId = Number(resourceMatch[1]);
    if (!Number.isSafeInteger(resourceId) || resourceId < 1) return fail(404, '资源不存在。');
    return handleDeleteResource(request, env, resourceId);
  }
  const resourceImageMatch = path.match(/^\/api\/resource-images\/(\d+)$/);
  if (resourceImageMatch && (method === 'GET' || method === 'HEAD')) {
    const imageId = Number(resourceImageMatch[1]);
    if (!Number.isSafeInteger(imageId) || imageId < 1) return fail(404, '图片不存在。');
    return handleGetResourceImage(request, env, imageId);
  }
  if (path === '/api/notifications/unread-count' && method === 'GET') return handleUnreadNotificationCount(request, env);
  if (path === '/api/notifications' && method === 'GET') return handleListNotifications(request, env);
  if (path === '/api/notifications/read' && method === 'POST') return handleReadNotifications(request, env);
  if (path === '/api/broadcasts' && method === 'POST') return handleCreateBroadcast(request, env);
  if (path === '/api/broadcasts' && method === 'GET') return handleListBroadcasts(request, env);
  if (path === '/api/broadcasts/pending' && method === 'GET') return handlePendingPopup(request, env);
  const broadcastSeenMatch = path.match(/^\/api\/broadcasts\/(\d+)\/seen$/);
  if (broadcastSeenMatch && method === 'POST') {
    const broadcastId = Number(broadcastSeenMatch[1]);
    if (!Number.isSafeInteger(broadcastId) || broadcastId < 1) return fail(404, '这份全站通知不存在。');
    return handlePopupSeen(request, env, broadcastId);
  }
  const broadcastDeleteMatch = path.match(/^\/api\/broadcasts\/(\d+)$/);
  if (broadcastDeleteMatch && method === 'DELETE') {
    const broadcastId = Number(broadcastDeleteMatch[1]);
    if (!Number.isSafeInteger(broadcastId) || broadcastId < 1) return fail(404, '这份全站信不存在或已经删除。');
    return handleDeleteBroadcast(request, env, broadcastId);
  }
  const roleMatch = path.match(/^\/api\/admin\/users\/(\d+)\/role$/);
  if (roleMatch && method === 'POST') {
    const targetId = Number(roleMatch[1]);
    if (!Number.isSafeInteger(targetId) || targetId < 1) return fail(404, '没有找到这个用户。');
    return handleSetUserRole(request, env, targetId);
  }
  const avatarMatch = path.match(/^\/api\/users\/(\d+)\/avatar$/);
  if (avatarMatch && (method === 'GET' || method === 'HEAD')) {
    const userId = Number(avatarMatch[1]);
    if (!Number.isSafeInteger(userId) || userId < 1) return fail(404, '没有找到这个头像。');
    return handleGetAvatar(request, env, userId);
  }
  const profileMatch = path.match(/^\/api\/users\/(\d+)\/profile$/);
  if (profileMatch && method === 'GET') {
    const userId = Number(profileMatch[1]);
    if (!Number.isSafeInteger(userId) || userId < 1) return fail(404, '没有找到这个用户。');
    return handlePublicProfile(request, env, userId);
  }
  if (path === '/api/issues/hot' && method === 'GET') return handleHotIssues(request, env);
  const issueMatch = path.match(/^\/api\/issues\/(\d+)$/);
  if (issueMatch && method === 'GET') {
    const issueId = Number(issueMatch[1]);
    if (!Number.isSafeInteger(issueId) || issueId < 1) return fail(404, '这个议题已经不存在了。');
    return handleIssueDetail(request, env, issueId);
  }
  if (issueMatch && method === 'DELETE') {
    const issueId = Number(issueMatch[1]);
    if (!Number.isSafeInteger(issueId) || issueId < 1) return fail(404, '这个帖子已经不存在了。');
    return handleDeleteIssue(request, env, issueId);
  }
  const match = path.match(/^\/api\/issues\/(\d+)\/(comments|close|reopen|hide|unhide|delete|tag|like)$/);
  if (match) {
    const issueId = Number(match[1]);
    if (!Number.isSafeInteger(issueId) || issueId < 1) return fail(404, '这个议题已经不存在了。');
    if (match[2] === 'comments' && method === 'GET') return handleIssueComments(request, env, issueId);
    if (match[2] === 'comments' && method === 'POST') return handleCreateComment(request, env, issueId);
    if (match[2] === 'close' && method === 'POST') return handleIssueStatus(request, env, issueId, 'closed');
    if (match[2] === 'reopen' && method === 'POST') return handleIssueStatus(request, env, issueId, 'open');
    if (match[2] === 'hide' && method === 'POST') return handleSetIssueHidden(request, env, issueId, true);
    if (match[2] === 'unhide' && method === 'POST') return handleSetIssueHidden(request, env, issueId, false);
    if (match[2] === 'delete' && method === 'POST') return handleDeleteIssue(request, env, issueId);
    if (match[2] === 'tag' && method === 'POST') return handleSetIssueTag(request, env, issueId);
    if (match[2] === 'like' && method === 'POST') return handleToggleIssueLike(request, env, issueId);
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
