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
let groups = [];          // [{id, name, memberCount, lastMessage, lastMessageAt}]
let groupLastMsg = {};    // groupId -> {text, createdAt}
let currentChatId = null;
let currentChatName = '';
let currentChatType = 'dm'; // 'dm' | 'group'
let currentGroup = null;  // 群详情 {id, name, creatorId, members:[...]}
let createGroupSel = new Set(); // 创建群聊时选中的好友 id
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
  loadGroups();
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
  groups = [];
  groupLastMsg = {};
  currentChatId = null;
  currentChatType = 'dm';
  currentGroup = null;
  createGroupSel = new Set();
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
    lastMsg[m.fromId] = { text: m.kind === 'image' ? '[图片]' : (m.text || ''), createdAt: m.createdAt };
    // 正在和这个人聊天：直接显示
    if (currentChatType === 'dm' && Number(m.fromId) === Number(currentChatId)) {
      appendMessage(m, false);
    }
    // 如果发来的人还不在通讯录里，刷新一次
    if (!contacts.some((c) => Number(c.id) === Number(m.fromId))) loadContacts();
    renderChats();
  });

  socket.on('receive_group_message', (m) => {
    if (!m) return;
    groupLastMsg[m.groupId] = { text: m.kind === 'image' ? '[图片]' : (m.text || ''), createdAt: m.createdAt };
    // 正在这个群里聊天：直接显示
    if (currentChatType === 'group' && Number(m.groupId) === Number(currentChatId)) {
      appendMessage(m, Number(m.fromId) === Number(me && me.id));
    }
    renderChats();
  });

  socket.on('message_sent', () => { /* 已本地显示，无需处理 */ });

  socket.on('user_online', (d) => {
    const c = contacts.find((x) => Number(x.id) === Number(d && d.userId));
    if (c) { c.online = true; renderContacts(); updateChatStatus(); }
    if (currentGroup && currentGroup.members) {
      const gm = currentGroup.members.find((x) => Number(x.id) === Number(d && d.userId));
      if (gm) gm.online = true;
    }
  });
  socket.on('user_offline', (d) => {
    const c = contacts.find((x) => Number(x.id) === Number(d && d.userId));
    if (c) { c.online = false; renderContacts(); updateChatStatus(); }
    if (currentGroup && currentGroup.members) {
      const gm = currentGroup.members.find((x) => Number(x.id) === Number(d && d.userId));
      if (gm) gm.online = false;
    }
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
          lastMsg[c.id] = { text: last.kind === 'image' ? '[图片]' : (last.text || ''), createdAt: last.createdAt };
        }
      } catch (e) { /* 忽略单个失败 */ }
    });
    await Promise.allSettled(jobs);
    renderChats();
    renderContacts();
    updateChatStatus();
  } catch (e) { /* 网络错误时保持旧列表 */ }
}

// ===== 群聊列表 =====
async function loadGroups() {
  try {
    const r = await api('/groups');
    if (!r.ok) return;
    groups = r.groups || [];
    renderChats();
  } catch (e) { /* 忽略 */ }
}

// 群列表里的最后一条消息可能是字符串，也可能是 {kind, text}，统一转成预览文字
function groupPreview(lm) {
  if (lm == null) return '';
  if (typeof lm === 'string') return lm;
  if (typeof lm === 'object') return lm.kind === 'image' ? '[图片]' : (lm.text || '');
  return String(lm);
}

function renderChats() {
  const list = $('chat-list');
  const empty = $('chats-empty');
  const items = [];
  contacts.forEach((c) => {
    const lm = lastMsg[c.id];
    items.push({
      kind: 'dm', id: c.id, name: c.nickname, online: c.online,
      time: lm ? new Date(lm.createdAt).getTime() : 0,
      timeLabel: lm ? fmtTime(lm.createdAt) : '',
      preview: lm ? lm.text : '点击开始聊天',
    });
  });
  groups.forEach((g) => {
    const lm = groupLastMsg[g.id] || (g.lastMessage ? { text: groupPreview(g.lastMessage), createdAt: g.lastMessageAt } : null);
    items.push({
      kind: 'group', id: g.id, name: g.name, memberCount: g.memberCount || 0, online: false,
      time: lm && lm.createdAt ? new Date(lm.createdAt).getTime() : 0,
      timeLabel: lm && lm.createdAt ? fmtTime(lm.createdAt) : '',
      preview: lm ? lm.text : ('共' + (g.memberCount || 0) + '人'),
    });
  });
  items.sort((a, b) => {
    if (b.time !== a.time) return b.time - a.time;
    return String(a.name).localeCompare(String(b.name), 'zh');
  });
  empty.classList.toggle('hidden', items.length > 0);
  list.innerHTML = items.map((it) => {
    const isGroup = it.kind === 'group';
    return '<div class="list-item" data-kind="' + it.kind + '" data-id="' + it.id + '" data-name="' + esc(it.name) + '">' +
      '<div class="avatar' + (isGroup ? ' group' : '') + '">' + esc(String(it.name || '?').slice(0, 1)) +
      (!isGroup && it.online ? '<span class="online-dot"></span>' : '') + '</div>' +
      '<div class="item-body">' +
      '<div class="item-top"><span class="item-name">' + esc(it.name) +
      (isGroup ? ' <span class="item-time">(' + it.memberCount + '人)</span>' : '') + '</span>' +
      '<span class="item-time">' + it.timeLabel + '</span></div>' +
      '<div class="item-sub">' + esc(it.preview) + '</div>' +
      '</div></div>';
  }).join('');
  list.querySelectorAll('.list-item').forEach((el) => {
    el.addEventListener('click', () => {
      if (el.dataset.kind === 'group') openGroup(el.dataset.id);
      else openChat(el.dataset.id, el.dataset.name);
    });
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
  if (currentChatType === 'group') {
    const count = currentGroup && currentGroup.members
      ? currentGroup.members.length
      : (groups.find((x) => Number(x.id) === Number(currentChatId)) || {}).memberCount || 0;
    $('chat-status').textContent = '共' + count + '人';
    $('chat-title-wrap').classList.add('clickable');
    return;
  }
  const c = contacts.find((x) => Number(x.id) === Number(currentChatId));
  $('chat-status').textContent = c ? (c.online ? '在线' : '离线') : '';
  $('chat-title-wrap').classList.remove('clickable');
}

async function openChat(userId, nickname) {
  currentChatId = Number(userId);
  currentChatType = 'dm';
  currentGroup = null;
  currentChatName = nickname;
  lastDateLabel = '';
  $('chat-title').textContent = nickname;
  $('messages').innerHTML = '';
  updateChatStatus();
  showScreen('chat');
  try {
    const r = await api('/messages/' + userId);
    if (r.ok && r.messages) {
      r.messages.forEach((m) => appendMessage(m, Number(m.fromId) === Number(me && me.id)));
    }
    scrollBottom();
  } catch (e) { /* 历史加载失败不阻塞 */ }
}

async function openGroup(groupId) {
  currentChatId = Number(groupId);
  currentChatType = 'group';
  currentGroup = null;
  lastDateLabel = '';
  const g = groups.find((x) => Number(x.id) === Number(groupId));
  currentChatName = g ? g.name : '群聊';
  $('chat-title').textContent = currentChatName;
  $('messages').innerHTML = '';
  $('chat-status').textContent = g ? ('共' + (g.memberCount || 0) + '人') : '';
  $('chat-title-wrap').classList.add('clickable');
  showScreen('chat');
  try {
    const r = await api('/groups/' + groupId + '/messages');
    if (r.ok && r.messages) {
      r.messages.forEach((m) => appendMessage(m, Number(m.fromId) === Number(me && me.id)));
    }
    scrollBottom();
  } catch (e) { /* 历史加载失败不阻塞 */ }
  // 顺便拉取群详情（成员数、信息页用）
  try {
    const d = await api('/groups/' + groupId);
    if (d.ok && d.group) {
      currentGroup = d.group;
      currentChatName = d.group.name;
      $('chat-title').textContent = d.group.name;
      updateChatStatus();
    }
  } catch (e) { /* 忽略 */ }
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
  let bubbleWrap = row;
  // 群聊里别人的消息，气泡上方显示昵称
  if (currentChatType === 'group' && !isMine && m.fromNickname) {
    const col = document.createElement('div');
    col.className = 'msg-col';
    const sender = document.createElement('div');
    sender.className = 'msg-sender';
    sender.textContent = m.fromNickname;
    col.appendChild(sender);
    row.appendChild(col);
    bubbleWrap = col;
  }
  const b = document.createElement('div');
  b.className = 'bubble';
  if (m.kind === 'image' && m.imageUrl) {
    b.classList.add('has-img');
    const a = document.createElement('a');
    a.href = m.imageUrl;
    a.target = '_blank';
    a.rel = 'noopener';
    const img = document.createElement('img');
    img.className = 'bubble-img';
    img.src = m.imageUrl;
    img.alt = '图片';
    a.appendChild(img);
    b.appendChild(a);
  } else {
    b.textContent = m.text || '';
  }
  bubbleWrap.appendChild(b);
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
  if (currentChatType === 'group') {
    socket.emit('send_group_message', { groupId: currentChatId, kind: 'text', text: text });
    groupLastMsg[currentChatId] = { text: text, createdAt: new Date().toISOString() };
  } else {
    socket.emit('send_message', { toId: currentChatId, kind: 'text', text: text });
    lastMsg[currentChatId] = { text: text, createdAt: new Date().toISOString() };
  }
  appendMessage({ text: text, kind: 'text', createdAt: new Date().toISOString() }, true);
  renderChats();
  input.value = '';
  input.focus();
}

$('btn-send').addEventListener('click', sendMessage);
$('input-msg').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); sendMessage(); }
});

// ===== 图片发送 =====
$('btn-image').addEventListener('click', () => { $('input-image').click(); });

$('input-image').addEventListener('change', async () => {
  const file = $('input-image').files && $('input-image').files[0];
  $('input-image').value = '';
  if (!file || !currentChatId) return;
  if (!/^image\//.test(file.type)) { toastInChat('请选择图片文件'); return; }
  if (file.size > 10 * 1024 * 1024) { toastInChat('图片不能超过 10MB'); return; }
  const row = appendUploadingRow();
  try {
    const url = await uploadImage(file);
    if (!socket || !socket.connected) connectSocket();
    if (currentChatType === 'group') {
      socket.emit('send_group_message', { groupId: currentChatId, kind: 'image', imageUrl: url });
      groupLastMsg[currentChatId] = { text: '[图片]', createdAt: new Date().toISOString() };
    } else {
      socket.emit('send_message', { toId: currentChatId, kind: 'image', imageUrl: url });
      lastMsg[currentChatId] = { text: '[图片]', createdAt: new Date().toISOString() };
    }
    row.remove();
    appendMessage({ kind: 'image', imageUrl: url, createdAt: new Date().toISOString() }, true);
    renderChats();
  } catch (e) {
    const b = row.querySelector('.bubble');
    if (b) { b.textContent = '图片发送失败，请重试'; b.classList.remove('uploading'); b.classList.add('error'); }
  }
});

async function uploadImage(file) {
  const fd = new FormData();
  fd.append('file', file);
  const headers = {};
  if (token) headers['Authorization'] = 'Bearer ' + token;
  const res = await fetch('/api/upload', { method: 'POST', headers: headers, body: fd });
  const r = await res.json();
  if (!r.ok || !r.url) throw new Error(r.error || 'upload failed');
  return r.url;
}

function appendUploadingRow() {
  const box = $('messages');
  const row = document.createElement('div');
  row.className = 'bubble-row mine';
  const b = document.createElement('div');
  b.className = 'bubble uploading';
  b.textContent = '图片发送中...';
  row.appendChild(b);
  box.appendChild(row);
  scrollBottom();
  return row;
}

// 聊天室内短暂提示（如图片格式/大小错误），2.5 秒后消失
function toastInChat(text) {
  const box = $('messages');
  const row = document.createElement('div');
  row.className = 'bubble-row mine';
  const b = document.createElement('div');
  b.className = 'bubble uploading';
  b.textContent = text;
  row.appendChild(b);
  box.appendChild(row);
  scrollBottom();
  setTimeout(() => { if (row.parentNode) row.remove(); }, 2500);
}

$('btn-back').addEventListener('click', () => {
  currentChatId = null;
  currentChatType = 'dm';
  currentGroup = null;
  currentChatName = '';
  renderChats();
  showScreen('main');
  switchTab('chats');
});

// ===== 发起群聊 =====
$('btn-create-group').addEventListener('click', () => {
  createGroupSel = new Set();
  $('input-group-name').value = '';
  showGroupCreateMsg('');
  renderGroupCreateList();
  showScreen('group-create');
});

function renderGroupCreateList() {
  const list = $('group-create-list');
  $('group-create-empty').classList.toggle('hidden', contacts.length > 0);
  list.innerHTML = contacts.map((c) =>
    '<label class="check-row"><input type="checkbox" data-id="' + c.id + '">' +
    '<div class="avatar">' + esc(String(c.nickname || '?').slice(0, 1)) + '</div>' +
    '<div class="item-body"><div class="item-top"><span class="item-name">' + esc(c.nickname) + '</span></div>' +
    '<div class="item-sub">' + esc(c.email) + '</div></div></label>'
  ).join('');
  list.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const id = Number(cb.dataset.id);
      if (cb.checked) createGroupSel.add(id); else createGroupSel.delete(id);
    });
  });
}

function showGroupCreateMsg(text, isError) {
  const el = $('group-create-msg');
  el.textContent = text || '';
  el.className = 'msg' + (isError ? ' error' : '');
}

$('btn-group-create-back').addEventListener('click', () => {
  renderChats();
  showScreen('main');
  switchTab('chats');
});

$('btn-group-create-submit').addEventListener('click', async () => {
  const name = $('input-group-name').value.trim();
  if (!name) { showGroupCreateMsg('请填写群聊名称', true); return; }
  if (createGroupSel.size === 0) { showGroupCreateMsg('请至少选择一位好友', true); return; }
  showGroupCreateMsg('正在创建群聊...');
  try {
    const r = await api('/groups', 'POST', { name: name, memberIds: Array.from(createGroupSel) });
    if (!r.ok || !r.group) { showGroupCreateMsg(r.error || '创建失败', true); return; }
    await loadGroups();
    openGroup(r.group.id);
  } catch (e) {
    showGroupCreateMsg('网络错误，请稍后再试', true);
  }
});

// ===== 群聊信息 =====
$('chat-title-wrap').addEventListener('click', () => {
  if (currentChatType === 'group' && currentChatId) openGroupInfo();
});

async function openGroupInfo() {
  showGroupInfoMsg('');
  try {
    const r = await api('/groups/' + currentChatId);
    if (r.ok && r.group) currentGroup = r.group;
  } catch (e) { /* 用已有的 currentGroup */ }
  if (!currentGroup) return;
  renderGroupInfo();
  showScreen('group-info');
}

function renderGroupInfo() {
  const g = currentGroup;
  if (!g) return;
  $('group-info-avatar').textContent = String(g.name || '群').slice(0, 1);
  $('group-info-name').textContent = g.name || '';
  const members = g.members || [];
  $('group-info-count').textContent = '共' + members.length + '人';
  $('group-info-members').innerHTML = members.map((m) =>
    '<div class="list-item"><div class="avatar">' + esc(String(m.nickname || '?').slice(0, 1)) +
    (m.online ? '<span class="online-dot"></span>' : '') + '</div>' +
    '<div class="item-body"><div class="item-top"><span class="item-name">' + esc(m.nickname) +
    (Number(m.id) === Number(me && me.id) ? '（我）' : '') + '</span></div>' +
    '<div class="item-sub">' + esc(m.email) + (m.online ? ' · 在线' : ' · 离线') + '</div></div></div>'
  ).join('');
  const memberIds = new Set(members.map((m) => Number(m.id)));
  const addable = contacts.filter((c) => !memberIds.has(Number(c.id)));
  $('group-info-add-empty').classList.toggle('hidden', addable.length > 0);
  $('group-info-add-list').innerHTML = addable.map((c) =>
    '<div class="list-item"><div class="avatar">' + esc(String(c.nickname || '?').slice(0, 1)) + '</div>' +
    '<div class="item-body"><div class="item-top"><span class="item-name">' + esc(c.nickname) + '</span></div>' +
    '<div class="item-sub">' + esc(c.email) + '</div></div>' +
    '<button class="btn-accept" data-id="' + c.id + '" type="button">添加</button></div>'
  ).join('');
  $('group-info-add-list').querySelectorAll('.btn-accept').forEach((b) => {
    b.addEventListener('click', async () => {
      const r = await api('/groups/' + currentChatId + '/add', 'POST', { userId: Number(b.dataset.id) });
      if (!r.ok) { showGroupInfoMsg(r.error || '添加失败', true); return; }
      showGroupInfoMsg('已添加');
      await loadGroups();
      openGroupInfo();
    });
  });
}

function showGroupInfoMsg(text, isError) {
  const el = $('group-info-msg');
  el.textContent = text || '';
  el.className = 'msg' + (isError ? ' error' : '');
}

$('btn-group-info-back').addEventListener('click', () => {
  if (currentChatType === 'group' && currentChatId) openGroup(currentChatId);
  else { showScreen('main'); switchTab('chats'); }
});

$('btn-group-leave').addEventListener('click', async () => {
  const r = await api('/groups/' + currentChatId + '/leave', 'POST', {});
  if (!r.ok) { showGroupInfoMsg(r.error || '退出失败', true); return; }
  currentChatId = null;
  currentChatType = 'dm';
  currentGroup = null;
  await loadGroups();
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
