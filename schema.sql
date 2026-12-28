-- JPGE 社区 D1 数据库结构
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL COLLATE NOCASE UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  password_iterations INTEGER NOT NULL CHECK (password_iterations >= 10000),
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  email_verified_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 数据库层保证至多只有一个首次引导管理员，避免并发注册产生多个管理员。
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_single_admin ON users(role) WHERE role = 'admin';
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

-- 邮箱验证码：只存加盐哈希，不保存明文验证码；验证成功或过期重发时替换。
CREATE TABLE IF NOT EXISTS email_verifications (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  sent_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)
);

-- Resend 免费额度护栏：每日 100 封 / 每月 3000 封；应用侧仅使用 80%。
CREATE TABLE IF NOT EXISTS email_send_usage (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  period TEXT NOT NULL DEFAULT '',
  day TEXT NOT NULL DEFAULT '',
  month_count INTEGER NOT NULL DEFAULT 0 CHECK (month_count >= 0),
  day_count INTEGER NOT NULL DEFAULT 0 CHECK (day_count >= 0)
);
INSERT OR IGNORE INTO email_send_usage (id, period, day, month_count, day_count) VALUES (1, '', '', 0, 0);

-- 由网站管理员任命的普通管理员。拥有议题管理权限，但没有任命/撤销管理员的权利。
-- users.role = 'admin' 的唯一初始账号是网站管理员；其他管理员只存在于此表。
CREATE TABLE IF NOT EXISTS moderator_appointments (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  appointed_by INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  appointed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

-- 用户头像：独立于 users 行保存原始二进制，避免列表和认证查询读取图片数据。
-- 单张上限 150 KiB（153,600 字节）；浏览器上传前会自动压缩超限原图。
CREATE TABLE IF NOT EXISTS user_avatars (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp', 'image/gif')),
  bytes BLOB NOT NULL CHECK (length(bytes) > 0 AND length(bytes) <= 153600),
  size_bytes INTEGER NOT NULL CHECK (size_bytes = length(bytes) AND size_bytes <= 153600),
  updated_at INTEGER NOT NULL
);

-- 头像对象存储元数据：R2 存图片字节，D1 只存索引与版本信息。
-- 旧的 user_avatars BLOB 表保留用于迁移/降级回退，正常读写不再把图片放进 D1。
CREATE TABLE IF NOT EXISTS avatar_objects (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL UNIQUE,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp', 'image/gif')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 153600),
  updated_at INTEGER NOT NULL
);

-- R2 免费额度护栏：应用侧只使用免费额度的 80%，达到预算后主动拒绝新增操作。
-- 存储预算 8 GiB（低于 10 GB 免费层）；Class A 80 万次/月；Class B 800 万次/月。
CREATE TABLE IF NOT EXISTS avatar_r2_usage (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  storage_bytes INTEGER NOT NULL DEFAULT 0 CHECK (storage_bytes >= 0),
  period TEXT NOT NULL DEFAULT '',
  class_a INTEGER NOT NULL DEFAULT 0 CHECK (class_a >= 0),
  class_b INTEGER NOT NULL DEFAULT 0 CHECK (class_b >= 0)
);
INSERT OR IGNORE INTO avatar_r2_usage (id, storage_bytes, period, class_a, class_b) VALUES (1, 0, '', 0, 0);

-- 蓝图列表：每次上传一个 .vehicle 文件（最大 40 MiB）和多张可选图片（合计最大 5 MiB）。
CREATE TABLE IF NOT EXISTS resources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL CHECK (length(title) > 0 AND length(title) <= 20),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 100),
  author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  file_key TEXT NOT NULL UNIQUE,
  file_name TEXT NOT NULL,
  file_size INTEGER NOT NULL CHECK (file_size > 0 AND file_size <= 41943040),
  download_count INTEGER NOT NULL DEFAULT 0 CHECK (download_count >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_resources_created ON resources(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_resources_author ON resources(author_id);

CREATE TABLE IF NOT EXISTS resource_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  resource_id INTEGER NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  image_key TEXT NOT NULL UNIQUE,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp', 'image/gif')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
  position INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_resource_images_resource ON resource_images(resource_id, position, id);

CREATE TABLE IF NOT EXISTS issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER,
  closed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  hidden_at INTEGER,
  hidden_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  admin_tag TEXT NOT NULL DEFAULT '' CHECK (length(admin_tag) <= 20)
);
CREATE INDEX IF NOT EXISTS idx_issues_created ON issues(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_issues_status ON issues(status);
CREATE INDEX IF NOT EXISTS idx_issues_hidden ON issues(hidden_at);

CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  body TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
  created_at INTEGER NOT NULL,
  parent_comment_id INTEGER REFERENCES comments(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_comments_issue ON comments(issue_id, created_at);
CREATE INDEX IF NOT EXISTS idx_comments_author ON comments(author_id);
CREATE INDEX IF NOT EXISTS idx_comments_parent ON comments(parent_comment_id);

-- 议题点赞：每个登录用户对每个议题最多一个赞。
CREATE TABLE IF NOT EXISTS issue_likes (
  issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (issue_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_issue_likes_user ON issue_likes(user_id, issue_id);

-- 全站信：delivery=inbox 投递到每人消息中心；delivery=popup 由在线登录用户弹窗确认。
CREATE TABLE IF NOT EXISTS broadcasts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL CHECK (length(title) > 0 AND length(title) <= 50),
  body TEXT NOT NULL CHECK (length(body) > 0 AND length(body) <= 1000),
  delivery TEXT NOT NULL CHECK (delivery IN ('inbox', 'popup')),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_broadcasts_delivery ON broadcasts(delivery, created_at, id);

CREATE TABLE IF NOT EXISTS broadcast_receipts (
  broadcast_id INTEGER NOT NULL REFERENCES broadcasts(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (broadcast_id, user_id)
);

-- 消息中心：评论、回复、议题状态操作及全站信（系统类型）。
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  issue_id INTEGER REFERENCES issues(id) ON DELETE CASCADE,
  comment_id INTEGER REFERENCES comments(id) ON DELETE SET NULL,
  broadcast_id INTEGER REFERENCES broadcasts(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('comment', 'reply', 'closed', 'reopened', 'broadcast')),
  created_at INTEGER NOT NULL,
  read_at INTEGER,
  CHECK (type = 'broadcast' OR issue_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_unread ON notifications(user_id, read_at, id DESC);
