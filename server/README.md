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

SQLite file at `data/chat.db` (created automatically). Tables: `users`, `verify_codes`, `pending_registrations`, `friend_requests`, `friendships`, `messages`, `groups`, `group_members`.

On startup the server migrates older databases automatically: `messages` gains `kind` / `image_url` / `group_id` columns, and `to_id` / `text` are relaxed to nullable (group messages have `to_id` NULL, image messages have `text` NULL). Existing rows are preserved (table rebuild with data copy when needed).

Uploaded images are stored in `uploads/` (created automatically) and served at `/uploads/<filename>`. Only image files (jpg, jpeg, png, gif, webp, max 10MB) are accepted.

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
- `GET /api/messages/:userId` (auth) — chat history with a friend, oldest first, max 100; each message has `kind` (`text` | `image`) and `imageUrl` (null for text)

## Image upload

- `POST /api/upload` (auth, multipart field `file`) — images only (jpg, jpeg, png, gif, webp), max 10MB. Returns `{ok:true, url:"/uploads/<filename>"}`. Files are served statically at `/uploads/...`.

## Groups

- `POST /api/groups` `{name, memberIds}` (auth) — create a group; all `memberIds` must be friends of the creator. Returns `{ok:true, group:{id, name, memberCount, createdAt}}`
- `GET /api/groups` (auth) — my groups, most recent first: `{id, name, memberCount, lastMessage, lastMessageAt}` (`lastMessage` is `"[图片]"` for an image message)
- `GET /api/groups/:groupId` (auth) — group detail with `members:[{id, email, nickname, online}]` (members only)
- `GET /api/groups/:groupId/messages` (auth) — group history, oldest first, max 100; each message has `fromNickname`, `kind`, `text`, `imageUrl` (members only)
- `POST /api/groups/:groupId/add` `{userId}` (auth) — any member can add one of their friends
- `POST /api/groups/:groupId/leave` (auth) — leave the group; the group stays even if the creator leaves

## Real-time (Socket.io)

Connect with `auth: { token }`. The socket joins a personal room `user_<id>` and one room `group_<id>` per group the user belongs to. Events:

- Client → server: `send_message` `{toId, text}` (ack `{ok, id}` or `{ok:false, error}`); also accepts optional `{kind:"image", imageUrl:"/uploads/..."}` for image DMs (backward compatible — text-only clients unchanged)
- Client → server: `send_group_message` `{groupId, kind, text, imageUrl}` (ack `{ok, id}` or `{ok:false, error}`); `kind` is `text` (non-empty, max 2000 chars) or `image` (`imageUrl` must start with `/uploads/`)
- Server → client: `receive_message` `{id, fromId, toId, kind, text, imageUrl, createdAt}`, `message_sent` (echo to sender), `receive_group_message` `{id, groupId, fromId, fromNickname, kind, text, imageUrl, createdAt}`, `group_added` `{groupId}` (when you are added to a group), `user_online` `{userId}`, `user_offline` `{userId}`

## Frontend

If a `../web` directory exists next to `server/`, its files are served as static files by the same process.
