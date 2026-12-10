'use strict';

/* Yousj Chat 前端逻辑：登录/注册、通讯录、聊天（Socket.io） */

// ===== 状态 =====
let token = localStorage.getItem('yc_token') || '';
let me = null;
try { me = JSON.parse(localStorage.getItem('yc_user') || 'null'); } catch (e) { me = null; }
let socket = null;
let contacts = [];        // [{id, email, nickname, online}]
let friendRequests = [];  // [{id, fromId, fromEmail, fromNickname, createdAt}]
let lastMsg = {};         // userId -> {text, createdAt}
let currentChatId = null;
let currentChatName = '';
let lastDateLabel = '';   // 聊天室里上一次显示的时间标签

// ===== 工具 =====
const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (isNaN(d.getTime())) return '';
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (d.toDateString() === now.toDateString()) return hh + ':' + mm;
  return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hh + ':' + mm;
}

function fmtDay(ts) {
  const d = new Date(ts);
  if (isNaN(d.getTime())) return '';
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === now.toDateString()) return '今天 ' + fmtTime(ts);
  if (d.toDateString() === yesterday.toDateString()) return '昨天 ' + fmtTime(ts);
  return (d.getFullYear()) + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + fmtTime(ts);
}

function showAuthMsg(text, isError) {
  const el = $('auth-msg');
  el.textContent = text || '';
  el.className = 'msg' + (isError ? ' error' : '');
}

function showAddMsg(text, isError) {
  const el = $('add-msg');
  el.textContent = text || '';
  el.className = 'msg' + (isError ? ' error' : '');
}

// ===== API =====
async function api(path, method, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = 'Bearer ' + token;
  const res = await fetch('/api' + path, {
    method: method || 'GET',
    headers: headers,
    body: body ? JSON.stringify(body) : null,
  });
  return res.json();
}

// ===== 界面切换 =====
function showScreen(name) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
  $('screen-' + name).classList.add('active');
}

const TAB_TITLES = { chats: '聊天', contacts: '通讯录', me: '我' };

function switchTab(tab) {
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tab);
  });
  document.querySelectorAll('.tab-page').forEach((p) => p.classList.add('hidden'));
  $('tab-' + tab).classList.remove('hidden');
  $('main-title').textContent = TAB_TITLES[tab] || '';
  if (tab === 'chats') renderChats();
  if (tab === 'contacts') renderContacts();
  if (tab === 'me') renderMe();
}

function enterMain() {
  showScreen('main');
  switchTab('chats');
  connectSocket();
  loadContacts();
  loadRequests();
}

// ===== 登录 / 注册 =====
function switchAuthTab(which) {
  $('tab-login').classList.toggle('active', which === 'login');
  $('tab-register').classList.toggle('active', which === 'register');
  $('form-login').classList.toggle('hidden', which !== 'login');
  $('form-register').classList.toggle('hidden', which !== 'register');
  showAuthMsg('');
}

$('tab-login').addEventListener('click', () => switchAuthTab('login'));
$('tab-register').addEventListener('click', () => switchAuthTab('register'));

$('form-login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = $('login-email').value.trim();
  const password = $('login-password').value;
  showAuthMsg('登录中...');
  try {
    const r = await api('/auth/login', 'POST', { email: email, password: password });
    if (!r.ok) { showAuthMsg(r.error || '登录失败', true); return; }
    saveSession(r.token, r.user);
    enterMain();
  } catch (err) {
    showAuthMsg('网络错误，请稍后再试', true);
  }
});

$('btn-send-code').addEventListener('click', async () => {
  const nickname = $('reg-nickname').value.trim();
  const email = $('reg-email').value.trim();
  const password = $('reg-password').value;
  if (!nickname || !email || !password) { showAuthMsg('请先填写昵称、邮箱和密码', true); return; }
  if (password.length < 6) { showAuthMsg('密码至少 6 位', true); return; }
  showAuthMsg('正在发送验证码...');
  try {
    const r = await api('/auth/register', 'POST', { email: email, password: password, nickname: nickname });
    if (!r.ok) { showAuthMsg(r.error || '发送失败', true); return; }
    $('code-row').classList.remove('hidden');
    $('reg-code').focus();
    showAuthMsg(r.message || '验证码已发送，请查收邮箱');
  } catch (err) {
    showAuthMsg('网络错误，请稍后再试', true);
  }
});

$('form-register').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = $('reg-email').value.trim();
  const code = $('reg-code').value.trim();
  if (!code) { showAuthMsg('请先输入邮箱验证码（点“发送验证码”）', true); return; }
  showAuthMsg('验证中...');
  try {
    const r = await api('/auth/verify', 'POST', { email: email, code: code });
    if (!r.ok) { showAuthMsg(r.error || '验证失败', true); return; }
    saveSession(r.token, r.user);
    enterMain();
  } catch (err) {
    showAuthMsg('网络错误，请稍后再试', true);
  }
});

function saveSession(t, u) {
  token = t;
  me = u;
  localStorage.setItem('yc_token', t);
  localStorage.setItem('yc_user', JSON.stringify(u));
}

function logout() {
  token = '';
  me = null;
  localStorage.removeItem('yc_token');
  localStorage.removeItem('yc_user');
  if (socket) { socket.disconnect(); socket = null; }
  contacts = [];
  friendRequests = [];
  lastMsg = {};
  currentChatId = null;
  $('login-password').value = '';
  showAuthMsg('');
  switchAuthTab('login');
  showScreen('auth');
}

$('btn-logout').addEventListener('click', logout);

// ===== Socket.io =====
function connectSocket() {
  if (socket) socket.disconnect();
  socket = io({ auth: { token: token } });

  socket.on('connect', () => { loadContacts(); });

  socket.on('receive_message', (m) => {
    if (!m) return;
    lastMsg[m.fromId] = { text: m.text, createdAt: m.createdAt };
    // 正在和这个人聊天：直接显示
    if (m.fromId === currentChatId) {
      appendMessage(m, false);
    }
    // 如果发来的人还不在通讯录里，刷新一次
    if (!contacts.some((c) => c.id === m.fromId)) loadContacts();
    renderChats();
  });

  socket.on('message_sent', () => { /* 已本地显示，无需处理 */ });

  socket.on('user_online', (d) => {
    const c = contacts.find((x) => x.id === (d && d.userId));
    if (c) { c.online = true; renderContacts(); updateChatStatus(); }
  });
  socket.on('user_offline', (d) => {
    const c = contacts.find((x) => x.id === (d && d.userId));
    if (c) { c.online = false; renderContacts(); updateChatStatus(); }
  });
}

// ===== 聊天列表 =====
async function loadContacts() {
  try {
    const r = await api('/contacts');
    if (!r.ok) return;
    contacts = r.contacts || [];
    // 顺便拉取每个好友的最后一条消息，用于列表预览
    const jobs = contacts.map(async (c) => {
      try {
        const m = await api('/messages/' + c.id);
        if (m.ok && m.messages && m.messages.length) {
          const last = m.messages[m.messages.length - 1];
          lastMsg[c.id] = { text: last.text, createdAt: last.createdAt };
        }
      } catch (e) { /* 忽略单个失败 */ }
    });
    await Promise.allSettled(jobs);
    renderChats();
    renderContacts();
    updateChatStatus();
  } catch (e) { /* 网络错误时保持旧列表 */ }
}

function renderChats() {
  const list = $('chat-list');
  const empty = $('chats-empty');
  const sorted = contacts.slice().sort((a, b) => {
    const ta = lastMsg[a.id] ? new Date(lastMsg[a.id].createdAt).getTime() : 0;
    const tb = lastMsg[b.id] ? new Date(lastMsg[b.id].createdAt).getTime() : 0;
    if (tb !== ta) return tb - ta;
    return String(a.nickname).localeCompare(String(b.nickname), 'zh');
  });
  empty.classList.toggle('hidden', sorted.length > 0);
  list.innerHTML = sorted.map((c) => {
    const lm = lastMsg[c.id];
    return '<div class="list-item" data-id="' + c.id + '" data-name="' + esc(c.nickname) + '">' +
      '<div class="avatar">' + esc(String(c.nickname || '?').slice(0, 1)) +
      (c.online ? '<span class="online-dot"></span>' : '') + '</div>' +
      '<div class="item-body">' +
      '<div class="item-top"><span class="item-name">' + esc(c.nickname) + '</span>' +
      '<span class="item-time">' + (lm ? fmtTime(lm.createdAt) : '') + '</span></div>' +
      '<div class="item-sub">' + (lm ? esc(lm.text) : '点击开始聊天') + '</div>' +
      '</div></div>';
  }).join('');
  list.querySelectorAll('.list-item').forEach((el) => {
    el.addEventListener('click', () => openChat(el.dataset.id, el.dataset.name));
  });
}

// ===== 通讯录 =====
async function loadRequests() {
  try {
    const r = await api('/requests');
    if (!r.ok) return;
    friendRequests = r.requests || [];
    renderContacts();
  } catch (e) { /* 忽略 */ }
}

function renderContacts() {
  const list = $('contact-list');
  const empty = $('contacts-empty');
  empty.classList.toggle('hidden', contacts.length > 0);
  list.innerHTML = contacts.map((c) =>
    '<div class="list-item" data-id="' + c.id + '" data-name="' + esc(c.nickname) + '">' +
    '<div class="avatar">' + esc(String(c.nickname || '?').slice(0, 1)) +
    (c.online ? '<span class="online-dot"></span>' : '') + '</div>' +
    '<div class="item-body">' +
    '<div class="item-top"><span class="item-name">' + esc(c.nickname) + '</span></div>' +
    '<div class="item-sub">' + esc(c.email) + (c.online ? ' · 在线' : ' · 离线') + '</div>' +
    '</div></div>'
  ).join('');
  list.querySelectorAll('.list-item').forEach((el) => {
    el.addEventListener('click', () => openChat(el.dataset.id, el.dataset.name));
  });

  const block = $('requests-block');
  const rlist = $('request-list');
  block.classList.toggle('hidden', friendRequests.length === 0);
  rlist.innerHTML = friendRequests.map((r) =>
    '<div class="list-item">' +
    '<div class="avatar">' + esc(String(r.fromNickname || '?').slice(0, 1)) + '</div>' +
    '<div class="item-body">' +
    '<div class="item-top"><span class="item-name">' + esc(r.fromNickname) + '</span></div>' +
    '<div class="item-sub">' + esc(r.fromEmail) + ' 请求加你为好友</div>' +
    '</div>' +
    '<div class="req-actions">' +
    '<button class="btn-accept" data-id="' + r.id + '" type="button">接受</button>' +
    '<button class="btn-reject" data-id="' + r.id + '" type="button">拒绝</button>' +
    '</div></div>'
  ).join('');
  rlist.querySelectorAll('.btn-accept').forEach((b) => {
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      await api('/contacts/accept', 'POST', { requestId: b.dataset.id });
      loadRequests();
      loadContacts();
    });
  });
  rlist.querySelectorAll('.btn-reject').forEach((b) => {
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      await api('/contacts/reject', 'POST', { requestId: b.dataset.id });
      loadRequests();
    });
  });
}

$('btn-add-friend').addEventListener('click', async () => {
  const email = $('add-email').value.trim();
  if (!email) { showAddMsg('请输入对方邮箱', true); return; }
  showAddMsg('正在发送好友请求...');
  try {
    const r = await api('/contacts/add', 'POST', { email: email });
    if (!r.ok) { showAddMsg(r.error || '添加失败', true); return; }
    $('add-email').value = '';
    showAddMsg(r.message || '好友请求已发送');
    loadContacts();
    loadRequests();
  } catch (e) {
    showAddMsg('网络错误，请稍后再试', true);
  }
});

// ===== 我 =====
function renderMe() {
  if (!me) return;
  $('me-avatar').textContent = String(me.nickname || '?').slice(0, 1);
  $('me-nickname').textContent = me.nickname || '';
  $('me-email').textContent = me.email || '';
}

// ===== 聊天室 =====
function updateChatStatus() {
  if (!currentChatId) return;
  const c = contacts.find((x) => x.id === currentChatId);
  $('chat-status').textContent = c ? (c.online ? '在线' : '离线') : '';
}

async function openChat(userId, nickname) {
  currentChatId = userId;
  currentChatName = nickname;
  lastDateLabel = '';
  $('chat-title').textContent = nickname;
  $('messages').innerHTML = '';
  updateChatStatus();
  showScreen('chat');
  try {
    const r = await api('/messages/' + userId);
    if (r.ok && r.messages) {
      r.messages.forEach((m) => appendMessage(m, m.fromId === (me && me.id)));
    }
    scrollBottom();
  } catch (e) { /* 历史加载失败不阻塞 */ }
}

function appendMessage(m, isMine) {
  const box = $('messages');
  // 日期分隔：同一天只显示一次
  const label = fmtDay(m.createdAt);
  if (label && label !== lastDateLabel) {
    lastDateLabel = label;
    const t = document.createElement('div');
    t.className = 'msg-time';
    t.textContent = label;
    box.appendChild(t);
  }
  const row = document.createElement('div');
  row.className = 'bubble-row ' + (isMine ? 'mine' : 'theirs');
  const b = document.createElement('div');
  b.className = 'bubble';
  b.textContent = m.text;
  row.appendChild(b);
  box.appendChild(row);
  scrollBottom();
}

function scrollBottom() {
  const box = $('messages');
  box.scrollTop = box.scrollHeight;
}

function sendMessage() {
  const input = $('input-msg');
  const text = input.value.trim();
  if (!text || !currentChatId) return;
  if (!socket || !socket.connected) {
    // 没连上时先提示，仍尝试重连一次
    connectSocket();
  }
  socket.emit('send_message', { toId: currentChatId, text: text });
  appendMessage({ text: text, createdAt: new Date().toISOString() }, true);
  lastMsg[currentChatId] = { text: text, createdAt: new Date().toISOString() };
  input.value = '';
  input.focus();
}

$('btn-send').addEventListener('click', sendMessage);
$('input-msg').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); sendMessage(); }
});

$('btn-back').addEventListener('click', () => {
  currentChatId = null;
  currentChatName = '';
  renderChats();
  showScreen('main');
  switchTab('chats');
});

// 底部导航
document.querySelectorAll('.tab-btn').forEach((b) => {
  b.addEventListener('click', () => switchTab(b.dataset.tab));
});

// ===== 启动 =====
(async function init() {
  if (token && me) {
    try {
      const r = await api('/me');
      if (r.ok && r.user) {
        me = r.user;
        localStorage.setItem('yc_user', JSON.stringify(me));
        enterMain();
        return;
      }
    } catch (e) { /* 校验失败则回登录页 */ }
    token = '';
    localStorage.removeItem('yc_token');
    localStorage.removeItem('yc_user');
  }
  showScreen('auth');
})();

// ===== PWA：注册 Service Worker =====
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => { /* 离线缓存不可用也不影响使用 */ });
  });
}
