// Yousj Chat server — open-source WeChat-like chat backend.
// Express + Socket.io + SQLite (better-sqlite3). Plain CommonJS.
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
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
  to_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`);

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
    SELECT id, from_id AS fromId, to_id AS toId, text, created_at AS createdAt
    FROM messages
    WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)
    ORDER BY created_at ASC, id ASC LIMIT 100
  `).all(req.user.id, otherId, otherId, req.user.id);
  return res.json({ ok: true, messages: rows });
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
  socket.broadcast.emit('user_online', { userId });
  console.log(`[socket] user ${userId} connected (${socket.id})`);

  socket.on('send_message', (payload, ack) => {
    const reply = (obj) => { if (typeof ack === 'function') ack(obj); };
    const { toId, text } = payload || {};
    if (!Number.isInteger(toId)) return reply({ ok: false, error: 'invalid toId' });
    if (typeof text !== 'string' || !text.trim()) return reply({ ok: false, error: 'text required' });
    if (text.length > 2000) return reply({ ok: false, error: 'text too long (max 2000)' });
    const target = db.prepare('SELECT id FROM users WHERE id = ?').get(toId);
    if (!target) return reply({ ok: false, error: 'user not found' });
    if (!areFriends(userId, toId)) return reply({ ok: false, error: 'not friends' });
    const info = db.prepare('INSERT INTO messages (from_id, to_id, text, created_at) VALUES (?, ?, ?, ?)').run(userId, toId, text, Date.now());
    const msg = { id: info.lastInsertRowid, fromId: userId, toId, text, createdAt: Date.now() };
    const targetSocketId = onlineUsers.get(toId);
    if (targetSocketId) io.to(targetSocketId).emit('receive_message', msg);
    socket.emit('message_sent', msg);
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
