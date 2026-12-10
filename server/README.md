# Yousj Chat — Server

Open-source WeChat-like chat backend. Node.js + Express + Socket.io + SQLite.

## Run

```bash
npm install
npm start
```

Listens on `PORT` (default `3000`). On start it logs:

```
Yousj Chat server listening on :3000
```

## Environment

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` | `3000` | HTTP + Socket.io port |
| `JWT_SECRET` | `yousj-chat-dev-secret` | Set a strong random secret in production |

## Email verification

Registration sends a 6-digit code via SMTP to **localhost:25**, from `noreply@yousj.cc`. Make sure a local mail server (e.g. Postfix) listens on port 25. If sending fails, the code is printed to the server console and registration still returns success, so development can continue by reading the code from the logs.

## Data

SQLite file at `data/chat.db` (created automatically). Tables: `users`, `verify_codes`, `pending_registrations`, `friend_requests`, `friendships`, `messages`.

## API

- `POST /api/auth/register` `{email, password, nickname}` — sends a verification code
- `POST /api/auth/verify` `{email, code}` — creates the account, returns `{token, user}`
- `POST /api/auth/login` `{email, password}` — returns `{token, user}`
- `GET /api/me` (auth)
- `GET /api/contacts` (auth) — friends with `online` status
- `GET /api/requests` (auth) — pending incoming friend requests
- `POST /api/contacts/add` `{email}` (auth)
- `POST /api/contacts/accept` `{requestId}` (auth)
- `POST /api/contacts/reject` `{requestId}` (auth)
- `GET /api/messages/:userId` (auth) — chat history with a friend, oldest first, max 100

Auth header: `Authorization: Bearer <token>`.

## Real-time (Socket.io)

Connect with `auth: { token }`. Events:

- Client → server: `send_message` `{toId, text}` (ack `{ok, id}` or `{ok:false, error}`)
- Server → client: `receive_message` `{id, fromId, toId, text, createdAt}`, `message_sent` (echo to sender), `user_online` `{userId}`, `user_offline` `{userId}`

## Frontend

If a `../web` directory exists next to `server/`, its files are served as static files by the same process.
