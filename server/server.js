// Yousj Chat server — open-source WeChat-like chat backend.
// Express + Socket.io + SQLite (better-sqlite3). Plain CommonJS.
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const nodemailer = require('nodemailer');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'yousj-chat-dev-secret';
const CODE_TTL_MS = 10 * 60 * 1000; // verification code valid 10 minutes

// ---------- Database ----------
const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
const db = new Database(path.join(dataDir, 'chat.db'));
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  nickname TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS verify_codes (
  email TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pending_registrations (
  email TEXT PRIMARY KEY,
  password_hash TEXT NOT NULL,
  nickname TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS friend_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id INTEGER NOT NULL,
  to_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(from_id, to_id)
);
CREATE TABLE IF NOT EXISTS friendships (
  user_id INTEGER NOT NULL,
  friend_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, friend_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id INTEGER NOT NULL,
  to_id INTEGER,
  kind TEXT NOT NULL DEFAULT 'text',
  text TEXT,
  image_url TEXT,
  group_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  creator_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS group_members (
  group_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY(group_id, user_id)
);
`);

// ---------- Migrations (existing DBs created before groups/images) ----------
// - messages gains kind / image_url / group_id columns if missing.
// - to_id / text were NOT NULL in v0.1.0; group messages need to_id NULL and
//   image messages need text NULL, so rebuild the table if either is still NOT NULL.
(function migrate() {
  const cols = db.prepare('PRAGMA table_info(messages)').all();
  const has = (name) => cols.some((c) => c.name === name);
  const toIdCol = cols.find((c) => c.name === 'to_id');
  const textCol = cols.find((c) => c.name === 'text');
  const needsRebuild = (toIdCol && toIdCol.notnull === 1) || (textCol && textCol.notnull === 1);
  if (needsRebuild) {
    const rebuild = db.transaction(() => {
      db.exec(`
        CREATE TABLE messages_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          from_id INTEGER NOT NULL,
          to_id INTEGER,
          kind TEXT NOT NULL DEFAULT 'text',
          text TEXT,
          image_url TEXT,
          group_id INTEGER,
          created_at INTEGER NOT NULL
        );
        INSERT INTO messages_new (id, from_id, to_id, kind, text, image_url, group_id, created_at)
          SELECT id, from_id, to_id, 'text', text, NULL, NULL, created_at FROM messages;
        DROP TABLE messages;
        ALTER TABLE messages_new RENAME TO messages;
      `);
    });
    rebuild();
    console.log('[db] migrated messages table (nullable to_id/text, added kind/image_url/group_id)');
  } else {
    if (!has('kind')) db.exec("ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'text'");
    if (!has('image_url')) db.exec('ALTER TABLE messages ADD COLUMN image_url TEXT');
    if (!has('group_id')) db.exec('ALTER TABLE messages ADD COLUMN group_id INTEGER');
  }
})();

// ---------- Mail ----------
const mailer = nodemailer.createTransport({
  host: 'localhost',
  port: 25,
  secure: false,
  ignoreTLS: true,
});

async function sendVerifyCode(email, code) {
  try {
    await mailer.sendMail({
      from: 'Yousj Chat <noreply@yousj.cc>',
      to: email,
      subject: 'Yousj Chat 注册验证码',
      text: `你的 Yousj Chat 注册验证码是 ${code}，10 分钟内有效。`,
    });
    console.log(`[mail] verify code sent to ${email}`);
  } catch (err) {
    console.log(`[mail] failed to send to ${email}, code is ${code} (error: ${err.message})`);
  }
}

// ---------- Helpers ----------
function signToken(user) {
  return jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '30d' });
}
function publicUser(u) {
  return { id: u.id, email: u.email, nickname: u.nickname };
}
function isEmail(s) {
  return typeof s === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}
function areFriends(a, b) {
  return !!db.prepare('SELECT 1 FROM friendships WHERE user_id = ? AND friend_id = ?').get(a, b);
}
function getGroup(groupId) {
  return db.prepare('SELECT * FROM groups WHERE id = ?').get(groupId);
}
function isGroupMember(groupId, userId) {
  return !!db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?').get(groupId, userId);
}
function groupMemberCount(groupId) {
  return db.prepare('SELECT COUNT(*) c FROM group_members WHERE group_id = ?').get(groupId).c;
}

// Online users: userId -> socketId (in memory)
const onlineUsers = new Map();

// ---------- Express app ----------
const app = express();
app.use(express.json());

// Serve frontend static files from ../web if it exists
const webDir = path.join(__dirname, '..', 'web');
if (fs.existsSync(webDir)) {
  app.use(express.static(webDir));
}

// ---------- Image uploads ----------
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
// Only the uploads directory is served from disk; nothing else.
app.use('/uploads', express.static(uploadDir));

const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.gif', '.webp'];
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, Date.now() + '-' + Math.round(Math.random() * 1e9) + ext);
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (req, file, cb) => {
    const okMime = typeof file.mimetype === 'string' && file.mimetype.startsWith('image/');
    const okExt = IMAGE_EXTS.includes(path.extname(file.originalname).toLowerCase());
    if (okMime && okExt) cb(null, true);
    else cb(new Error('only image files (jpg, jpeg, png, gif, webp) are allowed'));
  },
});

// ---------- Auth middleware ----------
function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return res.status(401).json({ ok: false, error: 'unauthorized' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (e) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
}

// ---------- Upload ----------
// POST /api/upload (auth, multipart field `file`, images only, max 10MB)
app.post('/api/upload', auth, (req, res) => {
  upload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ ok: false, error: err.message || 'upload failed' });
    if (!req.file) return res.status(400).json({ ok: false, error: 'no file uploaded' });
    return res.json({ ok: true, url: '/uploads/' + req.file.filename });
  });
});

// ---------- Auth routes ----------
// POST /api/auth/register {email, password, nickname}
app.post('/api/auth/register', async (req, res) => {
  const { email, password, nickname } = req.body || {};
  if (!isEmail(email)) return res.status(400).json({ ok: false, error: 'invalid email' });
  if (typeof password !== 'string' || password.length < 6) {
    return res.status(400).json({ ok: false, error: 'password must be at least 6 characters' });
  }
  if (typeof nickname !== 'string' || !nickname.trim()) {
    return res.status(400).json({ ok: false, error: 'nickname required' });
  }
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) return res.status(400).json({ ok: false, error: 'email already registered' });
  const code = String(Math.floor(100000 + Math.random() * 900000));
  const expiresAt = Date.now() + CODE_TTL_MS;
  const hash = bcrypt.hashSync(password, 10);
  db.prepare('INSERT INTO verify_codes (email, code, expires_at) VALUES (?, ?, ?) ON CONFLICT(email) DO UPDATE SET code = excluded.code, expires_at = excluded.expires_at').run(email, code, expiresAt);
  db.prepare('INSERT INTO pending_registrations (email, password_hash, nickname, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(email) DO UPDATE SET password_hash = excluded.password_hash, nickname = excluded.nickname, expires_at = excluded.expires_at').run(email, hash, nickname.trim(), expiresAt);
  await sendVerifyCode(email, code);
  return res.json({ ok: true, message: 'verification code sent' });
});

// POST /api/auth/verify {email, code}
app.post('/api/auth/verify', (req, res) => {
  const { email, code } = req.body || {};
  if (!isEmail(email) || typeof code !== 'string') {
    return res.status(400).json({ ok: false, error: 'invalid input' });
  }
  const row = db.prepare('SELECT * FROM verify_codes WHERE email = ?').get(email);
  if (!row || row.code !== code) {
    return res.status(400).json({ ok: false, error: 'invalid code' });
  }
  if (Date.now() > row.expires_at) {
    return res.status(400).json({ ok: false, error: 'code expired' });
  }
  const pending = db.prepare('SELECT * FROM pending_registrations WHERE email = ?').get(email);
  if (!pending) return res.status(400).json({ ok: false, error: 'registration expired, please register again' });
  let userId;
  try {
    const info = db.prepare('INSERT INTO users (email, password_hash, nickname, created_at) VALUES (?, ?, ?, ?)').run(email, pending.password_hash, pending.nickname, Date.now());
    userId = info.lastInsertRowid;
  } catch (e) {
    return res.status(400).json({ ok: false, error: 'email already registered' });
  }
  db.prepare('DELETE FROM verify_codes WHERE email = ?').run(email);
  db.prepare('DELETE FROM pending_registrations WHERE email = ?').run(email);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  return res.json({ ok: true, token: signToken(user), user: publicUser(user) });
});

// POST /api/auth/login {email, password}
app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  if (!isEmail(email) || typeof password !== 'string') {
    return res.status(400).json({ ok: false, error: 'invalid input' });
  }
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    return res.status(401).json({ ok: false, error: 'invalid email or password' });
  }
  return res.json({ ok: true, token: signToken(user), user: publicUser(user) });
});

// ---------- Me / contacts ----------
// GET /api/me
app.get('/api/me', auth, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!user) return res.status(401).json({ ok: false, error: 'unauthorized' });
  return res.json({ ok: true, user: publicUser(user) });
});

// GET /api/contacts
app.get('/api/contacts', auth, (req, res) => {
  const rows = db.prepare(`
    SELECT u.id, u.email, u.nickname
    FROM friendships f JOIN users u ON u.id = f.friend_id
    WHERE f.user_id = ? ORDER BY u.nickname
  `).all(req.user.id);
  const contacts = rows.map((r) => ({ id: r.id, email: r.email, nickname: r.nickname, online: onlineUsers.has(r.id) }));
  return res.json({ ok: true, contacts });
});

// GET /api/requests
app.get('/api/requests', auth, (req, res) => {
  const rows = db.prepare(`
    SELECT fr.id, fr.from_id AS fromId, u.email AS fromEmail, u.nickname AS fromNickname, fr.created_at AS createdAt
    FROM friend_requests fr JOIN users u ON u.id = fr.from_id
    WHERE fr.to_id = ? ORDER BY fr.created_at DESC
  `).all(req.user.id);
  return res.json({ ok: true, requests: rows });
});

// POST /api/contacts/add {email}
app.post('/api/contacts/add', auth, (req, res) => {
  const { email } = req.body || {};
  if (!isEmail(email)) return res.status(400).json({ ok: false, error: 'invalid email' });
  const target = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!target) return res.status(404).json({ ok: false, error: 'user not found' });
  if (target.id === req.user.id) return res.status(400).json({ ok: false, error: 'cannot add yourself' });
  if (areFriends(req.user.id, target.id)) return res.status(400).json({ ok: false, error: 'already friends' });
  const pending = db.prepare('SELECT id FROM friend_requests WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)').get(req.user.id, target.id, target.id, req.user.id);
  if (pending) return res.status(400).json({ ok: false, error: 'request already pending' });
  db.prepare('INSERT INTO friend_requests (from_id, to_id, created_at) VALUES (?, ?, ?)').run(req.user.id, target.id, Date.now());
  return res.json({ ok: true, message: 'friend request sent' });
});

// POST /api/contacts/accept {requestId}
app.post('/api/contacts/accept', auth, (req, res) => {
  const { requestId } = req.body || {};
  const fr = db.prepare('SELECT * FROM friend_requests WHERE id = ?').get(requestId);
  if (!fr) return res.status(404).json({ ok: false, error: 'request not found' });
  if (fr.to_id !== req.user.id) return res.status(403).json({ ok: false, error: 'not your request' });
  const now = Date.now();
  const insert = db.prepare('INSERT OR IGNORE INTO friendships (user_id, friend_id, created_at) VALUES (?, ?, ?)');
  insert.run(fr.from_id, fr.to_id, now);
  insert.run(fr.to_id, fr.from_id, now);
  db.prepare('DELETE FROM friend_requests WHERE id = ?').run(requestId);
  return res.json({ ok: true });
});

// POST /api/contacts/reject {requestId}
app.post('/api/contacts/reject', auth, (req, res) => {
  const { requestId } = req.body || {};
  const fr = db.prepare('SELECT * FROM friend_requests WHERE id = ?').get(requestId);
  if (!fr) return res.status(404).json({ ok: false, error: 'request not found' });
  if (fr.to_id !== req.user.id) return res.status(403).json({ ok: false, error: 'not your request' });
  db.prepare('DELETE FROM friend_requests WHERE id = ?').run(requestId);
  return res.json({ ok: true });
});

// ---------- Messages (REST history) ----------
// GET /api/messages/:userId
app.get('/api/messages/:userId', auth, (req, res) => {
  const otherId = parseInt(req.params.userId, 10);
  if (!Number.isInteger(otherId)) return res.status(400).json({ ok: false, error: 'invalid user id' });
  const other = db.prepare('SELECT id FROM users WHERE id = ?').get(otherId);
  if (!other) return res.status(404).json({ ok: false, error: 'user not found' });
  if (!areFriends(req.user.id, otherId)) return res.status(403).json({ ok: false, error: 'not friends' });
  const rows = db.prepare(`
    SELECT id, from_id AS fromId, to_id AS toId, kind, text, image_url AS imageUrl, created_at AS createdAt
    FROM messages
    WHERE group_id IS NULL AND ((from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?))
    ORDER BY created_at ASC, id ASC LIMIT 100
  `).all(req.user.id, otherId, otherId, req.user.id);
  return res.json({ ok: true, messages: rows });
});

// ---------- Groups ----------
// POST /api/groups {name, memberIds} — create a group; members must all be friends of the creator
app.post('/api/groups', auth, (req, res) => {
  const { name, memberIds } = req.body || {};
  if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ ok: false, error: 'name required' });
  if (name.trim().length > 50) return res.status(400).json({ ok: false, error: 'name too long (max 50)' });
  if (!Array.isArray(memberIds) || memberIds.length === 0) return res.status(400).json({ ok: false, error: 'memberIds required' });
  const uniqueIds = [...new Set(memberIds.filter((id) => Number.isInteger(id) && id !== req.user.id))];
  if (uniqueIds.length === 0) return res.status(400).json({ ok: false, error: 'memberIds required' });
  for (const id of uniqueIds) {
    const u = db.prepare('SELECT id FROM users WHERE id = ?').get(id);
    if (!u) return res.status(404).json({ ok: false, error: 'user not found: ' + id });
    if (!areFriends(req.user.id, id)) return res.status(403).json({ ok: false, error: 'not friends with user: ' + id });
  }
  const now = Date.now();
  const create = db.transaction(() => {
    const info = db.prepare('INSERT INTO groups (name, creator_id, created_at) VALUES (?, ?, ?)').run(name.trim(), req.user.id, now);
    const gid = info.lastInsertRowid;
    const ins = db.prepare('INSERT INTO group_members (group_id, user_id, joined_at) VALUES (?, ?, ?)');
    ins.run(gid, req.user.id, now);
    uniqueIds.forEach((id) => ins.run(gid, id, now));
    return gid;
  });
  const groupId = create();
  return res.json({ ok: true, group: { id: groupId, name: name.trim(), memberCount: uniqueIds.length + 1, createdAt: now } });
});

// GET /api/groups — my groups, ordered by most recent activity
app.get('/api/groups', auth, (req, res) => {
  const rows = db.prepare(`
    SELECT g.id, g.name, g.created_at AS createdAt,
      (SELECT COUNT(*) FROM group_members WHERE group_id = g.id) AS memberCount,
      (SELECT kind FROM messages WHERE group_id = g.id ORDER BY created_at DESC, id DESC LIMIT 1) AS lastKind,
      (SELECT text FROM messages WHERE group_id = g.id ORDER BY created_at DESC, id DESC LIMIT 1) AS lastText,
      (SELECT created_at FROM messages WHERE group_id = g.id ORDER BY created_at DESC, id DESC LIMIT 1) AS lastMessageAt
    FROM groups g JOIN group_members gm ON gm.group_id = g.id
    WHERE gm.user_id = ?
    ORDER BY COALESCE(lastMessageAt, g.created_at) DESC
  `).all(req.user.id);
  const groups = rows.map((r) => ({
    id: r.id,
    name: r.name,
    memberCount: r.memberCount,
    lastMessage: r.lastKind === 'image' ? '[图片]' : (r.lastText || null),
    lastMessageAt: r.lastMessageAt || null,
  }));
  return res.json({ ok: true, groups });
});

// GET /api/groups/:groupId — group detail with members (members only)
app.get('/api/groups/:groupId', auth, (req, res) => {
  const groupId = parseInt(req.params.groupId, 10);
  if (!Number.isInteger(groupId)) return res.status(400).json({ ok: false, error: 'invalid group id' });
  const group = getGroup(groupId);
  if (!group) return res.status(404).json({ ok: false, error: 'group not found' });
  if (!isGroupMember(groupId, req.user.id)) return res.status(403).json({ ok: false, error: 'not a member' });
  const members = db.prepare(`
    SELECT u.id, u.email, u.nickname FROM group_members gm
    JOIN users u ON u.id = gm.user_id WHERE gm.group_id = ? ORDER BY u.nickname
  `).all(groupId).map((m) => ({ id: m.id, email: m.email, nickname: m.nickname, online: onlineUsers.has(m.id) }));
  return res.json({ ok: true, group: { id: group.id, name: group.name, creatorId: group.creator_id, members } });
});

// GET /api/groups/:groupId/messages — group history, oldest first, max 100 (members only)
app.get('/api/groups/:groupId/messages', auth, (req, res) => {
  const groupId = parseInt(req.params.groupId, 10);
  if (!Number.isInteger(groupId)) return res.status(400).json({ ok: false, error: 'invalid group id' });
  const group = getGroup(groupId);
  if (!group) return res.status(404).json({ ok: false, error: 'group not found' });
  if (!isGroupMember(groupId, req.user.id)) return res.status(403).json({ ok: false, error: 'not a member' });
  const rows = db.prepare(`
    SELECT m.id, m.group_id AS groupId, m.from_id AS fromId, u.nickname AS fromNickname,
      m.kind, m.text, m.image_url AS imageUrl, m.created_at AS createdAt
    FROM messages m JOIN users u ON u.id = m.from_id
    WHERE m.group_id = ?
    ORDER BY m.created_at ASC, m.id ASC LIMIT 100
  `).all(groupId);
  return res.json({ ok: true, messages: rows });
});

// POST /api/groups/:groupId/add {userId} — any member can add one of their friends
app.post('/api/groups/:groupId/add', auth, (req, res) => {
  const groupId = parseInt(req.params.groupId, 10);
  if (!Number.isInteger(groupId)) return res.status(400).json({ ok: false, error: 'invalid group id' });
  const { userId } = req.body || {};
  if (!Number.isInteger(userId)) return res.status(400).json({ ok: false, error: 'invalid userId' });
  const group = getGroup(groupId);
  if (!group) return res.status(404).json({ ok: false, error: 'group not found' });
  if (!isGroupMember(groupId, req.user.id)) return res.status(403).json({ ok: false, error: 'not a member' });
  const target = db.prepare('SELECT id FROM users WHERE id = ?').get(userId);
  if (!target) return res.status(404).json({ ok: false, error: 'user not found' });
  if (!areFriends(req.user.id, userId)) return res.status(403).json({ ok: false, error: 'not your friend' });
  if (isGroupMember(groupId, userId)) return res.status(400).json({ ok: false, error: 'already a member' });
  db.prepare('INSERT INTO group_members (group_id, user_id, joined_at) VALUES (?, ?, ?)').run(groupId, userId, Date.now());
  // If the added user is online, put their socket in the group room right away
  // and tell their client to refresh its group list.
  const sid = onlineUsers.get(userId);
  if (sid) {
    const sock = io.sockets.sockets.get(sid);
    if (sock) {
      sock.join('group_' + groupId);
      io.to('user_' + userId).emit('group_added', { groupId });
    }
  }
  return res.json({ ok: true });
});

// POST /api/groups/:groupId/leave — leave the group (group stays even if the creator leaves)
app.post('/api/groups/:groupId/leave', auth, (req, res) => {
  const groupId = parseInt(req.params.groupId, 10);
  if (!Number.isInteger(groupId)) return res.status(400).json({ ok: false, error: 'invalid group id' });
  const group = getGroup(groupId);
  if (!group) return res.status(404).json({ ok: false, error: 'group not found' });
  if (!isGroupMember(groupId, req.user.id)) return res.status(403).json({ ok: false, error: 'not a member' });
  db.prepare('DELETE FROM group_members WHERE group_id = ? AND user_id = ?').run(groupId, req.user.id);
  const sid = onlineUsers.get(req.user.id);
  if (sid) {
    const sock = io.sockets.sockets.get(sid);
    if (sock) sock.leave('group_' + groupId);
  }
  return res.json({ ok: true });
});

// ---------- Socket.io ----------
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*', methods: ['GET', 'POST'] } });

io.use((socket, next) => {
  const token = socket.handshake.auth && socket.handshake.auth.token;
  if (!token) return next(new Error('unauthorized'));
  try {
    socket.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (e) {
    next(new Error('unauthorized'));
  }
});

io.on('connection', (socket) => {
  const userId = socket.user.id;
  onlineUsers.set(userId, socket.id);
  // Personal room for DMs, plus one room per group the user belongs to.
  socket.join('user_' + userId);
  db.prepare('SELECT group_id FROM group_members WHERE user_id = ?').all(userId)
    .forEach((r) => socket.join('group_' + r.group_id));
  socket.broadcast.emit('user_online', { userId });
  console.log(`[socket] user ${userId} connected (${socket.id})`);

  socket.on('send_message', (payload, ack) => {
    const reply = (obj) => { if (typeof ack === 'function') ack(obj); };
    const { toId, text, kind, imageUrl } = payload || {};
    if (!Number.isInteger(toId)) return reply({ ok: false, error: 'invalid toId' });
    const target = db.prepare('SELECT id FROM users WHERE id = ?').get(toId);
    if (!target) return reply({ ok: false, error: 'user not found' });
    if (!areFriends(userId, toId)) return reply({ ok: false, error: 'not friends' });
    // kind defaults to 'text' (existing clients send only {toId, text}).
    // kind 'image' requires imageUrl starting with '/uploads/'.
    let msgKind = 'text';
    let cleanText = null;
    let cleanImage = null;
    if (kind === 'image') {
      if (typeof imageUrl !== 'string' || !imageUrl.startsWith('/uploads/')) return reply({ ok: false, error: 'invalid imageUrl' });
      msgKind = 'image';
      cleanImage = imageUrl;
    } else {
      if (typeof text !== 'string' || !text.trim()) return reply({ ok: false, error: 'text required' });
      if (text.length > 2000) return reply({ ok: false, error: 'text too long (max 2000)' });
      cleanText = text;
    }
    const now = Date.now();
    const info = db.prepare('INSERT INTO messages (from_id, to_id, kind, text, image_url, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(userId, toId, msgKind, cleanText, cleanImage, now);
    const msg = { id: info.lastInsertRowid, fromId: userId, toId, kind: msgKind, text: cleanText, imageUrl: cleanImage, createdAt: now };
    if (onlineUsers.has(toId)) io.to('user_' + toId).emit('receive_message', msg);
    socket.emit('message_sent', msg);
    return reply({ ok: true, id: msg.id });
  });

  socket.on('send_group_message', (payload, ack) => {
    const reply = (obj) => { if (typeof ack === 'function') ack(obj); };
    const { groupId, kind, text, imageUrl } = payload || {};
    if (!Number.isInteger(groupId)) return reply({ ok: false, error: 'invalid groupId' });
    const group = getGroup(groupId);
    if (!group) return reply({ ok: false, error: 'group not found' });
    if (!isGroupMember(groupId, userId)) return reply({ ok: false, error: 'not a member' });
    let cleanText = null;
    let cleanImage = null;
    if (kind === 'text') {
      if (typeof text !== 'string' || !text.trim()) return reply({ ok: false, error: 'text required' });
      if (text.length > 2000) return reply({ ok: false, error: 'text too long (max 2000)' });
      cleanText = text;
    } else if (kind === 'image') {
      if (typeof imageUrl !== 'string' || !imageUrl.startsWith('/uploads/')) return reply({ ok: false, error: 'invalid imageUrl' });
      cleanImage = imageUrl;
    } else {
      return reply({ ok: false, error: 'invalid kind' });
    }
    const now = Date.now();
    const info = db.prepare('INSERT INTO messages (from_id, to_id, kind, text, image_url, group_id, created_at) VALUES (?, NULL, ?, ?, ?, ?, ?)').run(userId, kind, cleanText, cleanImage, groupId, now);
    const sender = db.prepare('SELECT nickname FROM users WHERE id = ?').get(userId);
    const msg = { id: info.lastInsertRowid, groupId, fromId: userId, fromNickname: sender ? sender.nickname : '', kind, text: cleanText, imageUrl: cleanImage, createdAt: now };
    io.to('group_' + groupId).emit('receive_group_message', msg);
    return reply({ ok: true, id: msg.id });
  });

  socket.on('disconnect', () => {
    onlineUsers.delete(userId);
    socket.broadcast.emit('user_offline', { userId });
    console.log(`[socket] user ${userId} disconnected`);
  });
});

// ---------- Start ----------
server.listen(PORT, () => {
  console.log(`Yousj Chat server listening on :${PORT}`);
});
