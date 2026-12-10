# Yousj Chat

一个简洁的开源聊天软件，像微信那样干净。后端跑在自己的服务器上，邮箱注册登录。

A clean, open-source chat app in the style of WeChat. Self-hosted backend, email registration.

## 功能

- 邮箱注册（验证码验证）+ 登录
- 加好友（按邮箱搜索、好友请求）
- 一对一实时聊天（WebSocket）
- 消息记录
- 在线状态
- PWA，可安装到手机桌面

## 技术栈

- 后端：Node.js + Express + Socket.io + SQLite（better-sqlite3）
- 前端：原生 HTML/CSS/JS，无构建步骤，PWA
- 部署：Nginx 反向代理 + Let's Encrypt

## 快速开始

```bash
cd server
npm install
PORT=3001 JWT_SECRET=your-secret NODE_ENV=production node server.js
```

打开 `http://localhost:3001` 即可使用。前端静态文件由后端自动托管。

## 目录

- `server/` — 后端（Node.js）
- `web/` — 前端（PWA）

## License

MIT
