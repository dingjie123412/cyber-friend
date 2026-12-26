"""SQLite 持久化层：用户、会话、消息与登录会话。

只依赖 Python 标准库 sqlite3，数据库文件位于 backend/data/chat.db。
所有会话数据都按 user_id 隔离：不是本人的会话一律当作不存在。
"""

import hashlib
import hmac
import re
import secrets
import sqlite3
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator

DATA_DIR = Path(__file__).resolve().parent / "data"
DB_PATH = DATA_DIR / "chat.db"

# 登录态有效期：30 天
SESSION_TTL_SECONDS = 30 * 24 * 3600
# PBKDF2 迭代次数（约 60~100ms/次，足够抵挡离线暴力破解）
PBKDF2_ITERATIONS = 120_000
# 方式二分流时写在隐藏记忆消息开头的标记（对话详情里「前文记忆」据此识别）
MEMORY_SUMMARY_PREFIX = "【此前对话总结 · 前文记忆】"

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY,
    phone         TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    is_admin      INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL,
    display_name  TEXT,
    avatar        TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS conversations (
    id         TEXT PRIMARY KEY,
    user_id    TEXT,
    title      TEXT NOT NULL,
    model      TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    pinned_at  TEXT,
    fork_source_id TEXT,
    fork_mode      TEXT
);

CREATE TABLE IF NOT EXISTS messages (
    id              TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    role            TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content         TEXT NOT NULL,
    reasoning       TEXT,
    hidden          INTEGER NOT NULL DEFAULT 0,
    created_at      TEXT NOT NULL,
    seq             INTEGER NOT NULL,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages (conversation_id, seq);
"""


def _now() -> str:
    """UTC 时间，ISO 8601（毫秒 + Z），前端 new Date() 可直接解析。"""
    return (
        datetime.now(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


@contextmanager
def _db() -> Iterator[sqlite3.Connection]:
    """每次请求一个连接：成功提交、异常回滚、最后关闭。"""
    conn = sqlite3.connect(DB_PATH, timeout=10.0)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA foreign_keys = ON")
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with _db() as conn:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(SCHEMA)
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(conversations)").fetchall()}
        # 老库补列：置顶时间（NULL 表示未置顶）
        if "pinned_at" not in cols:
            conn.execute("ALTER TABLE conversations ADD COLUMN pinned_at TEXT")
        # 老库补列：所属用户（老数据先留 NULL，由第一个创建的用户认领）
        if "user_id" not in cols:
            conn.execute("ALTER TABLE conversations ADD COLUMN user_id TEXT")
        # 老库补列：分流来源会话与分流方式（对话详情里的前文记忆、重新总结要用）
        if "fork_source_id" not in cols:
            conn.execute("ALTER TABLE conversations ADD COLUMN fork_source_id TEXT")
        if "fork_mode" not in cols:
            conn.execute("ALTER TABLE conversations ADD COLUMN fork_mode TEXT")
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_conversations_user ON conversations (user_id)"
        )
        # 老库补列：个人资料（昵称、头像 data URL）
        user_cols = {r["name"] for r in conn.execute("PRAGMA table_info(users)").fetchall()}
        if "display_name" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN display_name TEXT")
        if "avatar" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN avatar TEXT")
        # 老库补列：assistant 消息的深度思考过程
        msg_cols = {r["name"] for r in conn.execute("PRAGMA table_info(messages)").fetchall()}
        if "reasoning" not in msg_cols:
            conn.execute("ALTER TABLE messages ADD COLUMN reasoning TEXT")
        # 老库补列：分流带入的前文记忆（hidden=1 的消息只给模型看，不在界面显示）
        if "hidden" not in msg_cols:
            conn.execute("ALTER TABLE messages ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0")


# ---------------- 密码与用户 ----------------


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ITERATIONS)
    return f"pbkdf2_sha256${PBKDF2_ITERATIONS}${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, iterations, salt_hex, hash_hex = stored.split("$")
        if algo != "pbkdf2_sha256":
            return False
        dk = hashlib.pbkdf2_hmac(
            "sha256", password.encode("utf-8"), bytes.fromhex(salt_hex), int(iterations)
        )
        return hmac.compare_digest(dk.hex(), hash_hex)
    except (ValueError, TypeError):
        return False


def _public_user(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "phone": row["phone"],
        "isAdmin": bool(row["is_admin"]),
        "createdAt": row["created_at"],
        "displayName": row["display_name"] or "",
        "avatar": row["avatar"] or "",
    }


def list_users() -> list[dict]:
    with _db() as conn:
        rows = conn.execute(
            "SELECT id, phone, is_admin, created_at, display_name, avatar FROM users ORDER BY created_at ASC"
        ).fetchall()
    return [_public_user(r) for r in rows]


def get_user_by_phone(phone: str) -> dict | None:
    with _db() as conn:
        row = conn.execute(
            "SELECT id, phone, is_admin, created_at, display_name, avatar FROM users WHERE phone = ?",
            (phone,),
        ).fetchone()
    return _public_user(row) if row else None


def create_user(phone: str, password: str, is_admin: bool = False) -> dict | None:
    """新建账号；手机号已存在时返回 None。

    第一个创建的账号会自动认领库里还没归属的老会话（user_id 为 NULL）。
    """
    uid = secrets.token_hex(8)
    now = _now()
    with _db() as conn:
        existing = conn.execute(
            "SELECT 1 FROM users WHERE phone = ?", (phone,)
        ).fetchone()
        if existing is not None:
            return None
        user_count = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
        conn.execute(
            "INSERT INTO users (id, phone, password_hash, is_admin, created_at) VALUES (?, ?, ?, ?, ?)",
            (uid, phone, hash_password(password), 1 if is_admin else 0, now),
        )
        if user_count == 0:
            conn.execute(
                "UPDATE conversations SET user_id = ? WHERE user_id IS NULL", (uid,)
            )
    return {
        "id": uid,
        "phone": phone,
        "isAdmin": is_admin,
        "createdAt": now,
        "displayName": "",
        "avatar": "",
    }


def authenticate(phone: str, password: str) -> dict | None:
    """校验手机号 + 密码，通过则返回用户信息，否则 None。"""
    with _db() as conn:
        row = conn.execute(
            "SELECT id, phone, is_admin, created_at, display_name, avatar, password_hash FROM users WHERE phone = ?",
            (phone,),
        ).fetchone()
    if row is None or not verify_password(password, row["password_hash"]):
        return None
    return _public_user(row)


def update_profile(
    user_id: str, display_name: str | None = None, avatar: str | None = None
) -> dict | None:
    """更新昵称和/或头像；None 表示该字段不变，空字符串表示清空。"""
    with _db() as conn:
        row = conn.execute(
            "SELECT id, phone, is_admin, created_at, display_name, avatar FROM users WHERE id = ?",
            (user_id,),
        ).fetchone()
        if row is None:
            return None
        new_name = row["display_name"] if display_name is None else display_name
        new_avatar = row["avatar"] if avatar is None else avatar
        conn.execute(
            "UPDATE users SET display_name = ?, avatar = ? WHERE id = ?",
            (new_name, new_avatar, user_id),
        )
        row = conn.execute(
            "SELECT id, phone, is_admin, created_at, display_name, avatar FROM users WHERE id = ?",
            (user_id,),
        ).fetchone()
    return _public_user(row)


def set_password(user_id: str, new_password: str) -> bool:
    with _db() as conn:
        cur = conn.execute(
            "UPDATE users SET password_hash = ? WHERE id = ?",
            (hash_password(new_password), user_id),
        )
        updated = cur.rowcount > 0
        if updated:
            # 改密码后让该用户所有旧登录态失效，需要用新密码重新登录
            conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
    return updated


def change_password(user_id: str, old_password: str, new_password: str) -> bool:
    """本人修改密码：先验证旧密码。成功后会清掉所有登录态。"""
    with _db() as conn:
        row = conn.execute(
            "SELECT password_hash FROM users WHERE id = ?", (user_id,)
        ).fetchone()
        if row is None or not verify_password(old_password, row["password_hash"]):
            return False
        conn.execute(
            "UPDATE users SET password_hash = ? WHERE id = ?",
            (hash_password(new_password), user_id),
        )
        conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
    return True


def reset_password_by_phone(phone: str, new_password: str) -> bool:
    """管理员在服务器上用：按手机号直接重置密码（不需要旧密码）。"""
    with _db() as conn:
        row = conn.execute("SELECT id FROM users WHERE phone = ?", (phone,)).fetchone()
        if row is None:
            return False
        conn.execute(
            "UPDATE users SET password_hash = ? WHERE id = ?",
            (hash_password(new_password), row["id"]),
        )
        conn.execute("DELETE FROM sessions WHERE user_id = ?", (row["id"],))
    return True


def change_phone(old_phone: str, new_phone: str) -> bool:
    """改账号手机号（不影响密码和历史会话）。"""
    with _db() as conn:
        if conn.execute("SELECT 1 FROM users WHERE phone = ?", (new_phone,)).fetchone():
            return False
        cur = conn.execute(
            "UPDATE users SET phone = ? WHERE phone = ?", (new_phone, old_phone)
        )
        return cur.rowcount > 0


# ---------------- 登录态（cookie 里的 token） ----------------


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def create_session(user_id: str) -> str:
    """签发登录 token；库里只存它的哈希，cookie 里放原始 token。"""
    token = secrets.token_urlsafe(32)
    now = int(time.time())
    with _db() as conn:
        conn.execute("DELETE FROM sessions WHERE expires_at < ?", (now,))
        conn.execute(
            "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
            (_token_hash(token), user_id, now, now + SESSION_TTL_SECONDS),
        )
    return token


def get_session_user(token: str) -> dict | None:
    if not token:
        return None
    now = int(time.time())
    with _db() as conn:
        row = conn.execute(
            """
            SELECT u.id, u.phone, u.is_admin, u.created_at, u.display_name, u.avatar
            FROM sessions s JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = ? AND s.expires_at > ?
            """,
            (_token_hash(token), now),
        ).fetchone()
    return _public_user(row) if row else None


def delete_session(token: str) -> None:
    if not token:
        return
    with _db() as conn:
        conn.execute("DELETE FROM sessions WHERE token_hash = ?", (_token_hash(token),))


# ---------------- 会话 ----------------


def list_conversations(user_id: str) -> list[dict]:
    with _db() as conn:
        rows = conn.execute(
            """
            SELECT c.id, c.title, c.model, c.created_at, c.updated_at, c.pinned_at,
                   (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.hidden = 0) AS message_count
            FROM conversations c
            WHERE c.user_id = ?
            ORDER BY (c.pinned_at IS NULL), c.pinned_at DESC, c.updated_at DESC
            """,
            (user_id,),
        ).fetchall()
    return [
        {
            "id": r["id"],
            "title": r["title"],
            "model": r["model"],
            "createdAt": r["created_at"],
            "updatedAt": r["updated_at"],
            "pinned": r["pinned_at"] is not None,
            "messageCount": r["message_count"],
        }
        for r in rows
    ]


def get_conversation(conversation_id: str, user_id: str) -> dict | None:
    with _db() as conn:
        conv = conn.execute(
            "SELECT id, title, model, created_at, updated_at, pinned_at, fork_source_id, fork_mode FROM conversations WHERE id = ? AND user_id = ?",
            (conversation_id, user_id),
        ).fetchone()
        if conv is None:
            return None
        rows = conn.execute(
            """
            SELECT id, role, content, reasoning, hidden, created_at FROM messages
            WHERE conversation_id = ? ORDER BY seq ASC
            """,
            (conversation_id,),
        ).fetchall()
    return {
        "id": conv["id"],
        "title": conv["title"],
        "model": conv["model"],
        "createdAt": conv["created_at"],
        "updatedAt": conv["updated_at"],
        "pinned": conv["pinned_at"] is not None,
        "forkSourceId": conv["fork_source_id"],
        "forkMode": conv["fork_mode"],
        "messages": [
            {
                "id": r["id"],
                "role": r["role"],
                "content": r["content"],
                "reasoning": r["reasoning"] or "",
                "hidden": bool(r["hidden"]),
                "timestamp": r["created_at"],
            }
            for r in rows
        ],
    }


def get_conversation_stats(conversation_id: str, user_id: str) -> dict | None:
    """会话详情：最近更新时间、对话轮数（一问一答算一轮）、双方发送的字数（不含空白）。"""
    with _db() as conn:
        conv = conn.execute(
            "SELECT id, title, created_at, updated_at FROM conversations WHERE id = ? AND user_id = ?",
            (conversation_id, user_id),
        ).fetchone()
        if conv is None:
            return None
        rows = conn.execute(
            "SELECT role, content FROM messages WHERE conversation_id = ? AND hidden = 0 ORDER BY seq ASC",
            (conversation_id,),
        ).fetchall()
    user_messages = 0
    assistant_messages = 0
    user_chars = 0
    assistant_chars = 0
    for r in rows:
        chars = len(re.sub(r"\s", "", r["content"] or ""))
        if r["role"] == "user":
            user_messages += 1
            user_chars += chars
        else:
            assistant_messages += 1
            assistant_chars += chars
    return {
        "id": conv["id"],
        "title": conv["title"],
        "createdAt": conv["created_at"],
        "updatedAt": conv["updated_at"],
        # 只有双方都回复了才算完整一轮；只有提问还没回答时不算
        "rounds": min(user_messages, assistant_messages),
        "userMessages": user_messages,
        "assistantMessages": assistant_messages,
        "userChars": user_chars,
        "assistantChars": assistant_chars,
        "totalChars": user_chars + assistant_chars,
    }


def create_conversation(
    conversation_id: str, user_id: str, title: str, model: str | None
) -> dict | None:
    """新建会话；会话 id 已存在且属于别人时返回 None（避免抢注别人的 id）。"""
    now = _now()
    with _db() as conn:
        existing = conn.execute(
            "SELECT id, user_id, title, model, created_at, updated_at, pinned_at FROM conversations WHERE id = ?",
            (conversation_id,),
        ).fetchone()
        if existing is not None:
            if existing["user_id"] != user_id:
                return None
            return {
                "id": existing["id"],
                "title": existing["title"],
                "model": existing["model"],
                "createdAt": existing["created_at"],
                "updatedAt": existing["updated_at"],
            }
        conn.execute(
            """
            INSERT INTO conversations (id, user_id, title, model, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (conversation_id, user_id, title, model, now, now),
        )
    return {
        "id": conversation_id,
        "title": title,
        "model": model,
        "createdAt": now,
        "updatedAt": now,
    }


def create_conversation_copy(
    conversation_id: str,
    user_id: str,
    title: str,
    model: str | None,
    messages: list[dict],
    fork_source_id: str | None = None,
    fork_mode: str | None = None,
) -> dict | None:
    """新建带初始消息的会话（分流用）：会话和消息一次写入。

    messages 每项为 {"role": "user" | "assistant", "content": str, "hidden": bool}；
    hidden=True 的消息是前文记忆，只发给模型、不在界面显示。
    会话 id 已存在（被别人占用或重复）时返回 None。
    """
    now = _now()
    cleaned = [
        {
            "role": m["role"],
            "content": m.get("content") or "",
            "hidden": bool(m.get("hidden")),
        }
        for m in messages
        if m.get("role") in ("user", "assistant")
    ]
    with _db() as conn:
        existing = conn.execute(
            "SELECT 1 FROM conversations WHERE id = ?", (conversation_id,)
        ).fetchone()
        if existing is not None:
            return None
        conn.execute(
            """
            INSERT INTO conversations
                (id, user_id, title, model, created_at, updated_at, fork_source_id, fork_mode)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (conversation_id, user_id, title, model, now, now, fork_source_id, fork_mode),
        )
        saved = []
        for index, msg in enumerate(cleaned):
            mid = secrets.token_hex(8)
            conn.execute(
                """
                INSERT INTO messages (id, conversation_id, role, content, reasoning, hidden, created_at, seq)
                VALUES (?, ?, ?, ?, '', ?, ?, ?)
                """,
                (
                    mid,
                    conversation_id,
                    msg["role"],
                    msg["content"],
                    1 if msg["hidden"] else 0,
                    now,
                    index,
                ),
            )
            saved.append(
                {
                    "id": mid,
                    "role": msg["role"],
                    "content": msg["content"],
                    "reasoning": "",
                    "hidden": msg["hidden"],
                    "timestamp": now,
                }
            )
    return {
        "id": conversation_id,
        "title": title,
        "model": model,
        "createdAt": now,
        "updatedAt": now,
        "forkSourceId": fork_source_id,
        "forkMode": fork_mode,
        "messages": saved,
    }


def get_memory_summary(conversation_id: str, user_id: str) -> dict | None:
    """取出方式二分流的「前文记忆」总结正文；不是总结分流或没有时返回 None。"""
    with _db() as conn:
        conv = conn.execute(
            "SELECT id FROM conversations WHERE id = ? AND user_id = ?",
            (conversation_id, user_id),
        ).fetchone()
        if conv is None:
            return None
        rows = conn.execute(
            """
            SELECT id, content FROM messages
            WHERE conversation_id = ? AND hidden = 1 AND role = 'assistant'
            ORDER BY seq ASC
            """,
            (conversation_id,),
        ).fetchall()
    for row in rows:
        content = row["content"] or ""
        if content.startswith(MEMORY_SUMMARY_PREFIX):
            summary = content[len(MEMORY_SUMMARY_PREFIX):].strip()
            if summary:
                return {"messageId": row["id"], "summary": summary}
    return None


def update_memory_summary(conversation_id: str, user_id: str, summary: str) -> bool:
    """把会话里隐藏的总结消息替换成新的总结正文；找不到可更新的总结时返回 False。"""
    with _db() as conn:
        conv = conn.execute(
            "SELECT id FROM conversations WHERE id = ? AND user_id = ?",
            (conversation_id, user_id),
        ).fetchone()
        if conv is None:
            return False
        rows = conn.execute(
            """
            SELECT id, content FROM messages
            WHERE conversation_id = ? AND hidden = 1 AND role = 'assistant'
            ORDER BY seq ASC
            """,
            (conversation_id,),
        ).fetchall()
        for row in rows:
            if (row["content"] or "").startswith(MEMORY_SUMMARY_PREFIX):
                conn.execute(
                    "UPDATE messages SET content = ? WHERE id = ?",
                    (f"{MEMORY_SUMMARY_PREFIX}\n\n{summary.strip()}", row["id"]),
                )
                return True
    return False


def update_conversation(
    conversation_id: str,
    user_id: str,
    title: str | None = None,
    pinned: bool | None = None,
    model: str | None = None,
) -> dict | None:
    """更新标题和/或置顶状态（只能改自己的会话）。

    只传标题且自己的会话还没落库时顺手补建一条，避免与创建请求的先后顺序打架；
    会话属于别人或改置顶但会话不存在时返回 None。
    """
    now = _now()
    with _db() as conn:
        row = conn.execute(
            "SELECT id, user_id, title, model, pinned_at FROM conversations WHERE id = ?",
            (conversation_id,),
        ).fetchone()
        if row is None:
            if title is None:
                return None
            conn.execute(
                "INSERT INTO conversations (id, user_id, title, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
                (conversation_id, user_id, title, model, now, now),
            )
            return {"id": conversation_id, "title": title, "pinned": False}
        if row["user_id"] != user_id:
            return None
        new_title = title if title is not None else row["title"]
        new_model = model if model is not None else row["model"]
        if pinned is True:
            pinned_at = row["pinned_at"] or now
        elif pinned is False:
            pinned_at = None
        else:
            pinned_at = row["pinned_at"]
        conn.execute(
            "UPDATE conversations SET title = ?, model = ?, pinned_at = ?, updated_at = ? WHERE id = ?",
            (new_title, new_model, pinned_at, now, conversation_id),
        )
    return {
        "id": conversation_id,
        "title": new_title,
        "pinned": pinned_at is not None,
        "updatedAt": now,
    }


def set_conversation_model(conversation_id: str, user_id: str, model: str) -> bool:
    """把会话记录里最近一次实际使用的模型写成 model。"""
    with _db() as conn:
        cur = conn.execute(
            "UPDATE conversations SET model = ? WHERE id = ? AND user_id = ?",
            (model, conversation_id, user_id),
        )
        return cur.rowcount > 0


def delete_conversation(conversation_id: str, user_id: str) -> bool:
    with _db() as conn:
        cur = conn.execute(
            "DELETE FROM conversations WHERE id = ? AND user_id = ?",
            (conversation_id, user_id),
        )
        deleted = cur.rowcount > 0
    return deleted


# ---------------- 消息 ----------------


def upsert_message(
    conversation_id: str,
    user_id: str,
    message_id: str,
    role: str,
    content: str,
    reasoning: str | None = None,
) -> dict | None:
    """写入或更新一条消息（流式过程中会反复更新同一条 assistant 消息）。"""
    if role not in ("user", "assistant"):
        return None
    now = _now()
    with _db() as conn:
        conv = conn.execute(
            "SELECT 1 FROM conversations WHERE id = ? AND user_id = ?",
            (conversation_id, user_id),
        ).fetchone()
        if conv is None:
            return None
        exists = conn.execute(
            "SELECT 1 FROM messages WHERE id = ? AND conversation_id = ?",
            (message_id, conversation_id),
        ).fetchone()
        if exists:
            if reasoning is None:
                conn.execute(
                    "UPDATE messages SET content = ? WHERE id = ?", (content, message_id)
                )
            else:
                conn.execute(
                    "UPDATE messages SET content = ?, reasoning = ? WHERE id = ?",
                    (content, reasoning, message_id),
                )
        else:
            seq = conn.execute(
                "SELECT COALESCE(MAX(seq) + 1, 0) FROM messages WHERE conversation_id = ?",
                (conversation_id,),
            ).fetchone()[0]
            conn.execute(
                """
                INSERT INTO messages (id, conversation_id, role, content, reasoning, created_at, seq)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (message_id, conversation_id, role, content, reasoning or "", now, seq),
            )
        conn.execute(
            "UPDATE conversations SET updated_at = ? WHERE id = ?", (now, conversation_id)
        )
    return {
        "id": message_id,
        "role": role,
        "content": content,
        "reasoning": reasoning or "",
        "timestamp": now,
    }


def delete_message(conversation_id: str, user_id: str, message_id: str) -> int:
    """只删除指定的这一条消息（不影响前后其他消息）。"""
    with _db() as conn:
        owner = conn.execute(
            "SELECT 1 FROM conversations WHERE id = ? AND user_id = ?",
            (conversation_id, user_id),
        ).fetchone()
        if owner is None:
            return 0
        cur = conn.execute(
            "DELETE FROM messages WHERE id = ? AND conversation_id = ?",
            (message_id, conversation_id),
        )
        deleted = cur.rowcount
        if deleted:
            conn.execute(
                "UPDATE conversations SET updated_at = ? WHERE id = ?",
                (_now(), conversation_id),
            )
    return deleted


def delete_messages_from(conversation_id: str, user_id: str, message_id: str) -> int:
    """删除该消息及其之后的所有消息（重新生成时用）。"""
    with _db() as conn:
        owner = conn.execute(
            "SELECT 1 FROM conversations WHERE id = ? AND user_id = ?",
            (conversation_id, user_id),
        ).fetchone()
        if owner is None:
            return 0
        row = conn.execute(
            "SELECT seq FROM messages WHERE id = ? AND conversation_id = ?",
            (message_id, conversation_id),
        ).fetchone()
        if row is None:
            return 0
        cur = conn.execute(
            "DELETE FROM messages WHERE conversation_id = ? AND seq >= ?",
            (conversation_id, row["seq"]),
        )
        conn.execute(
            "UPDATE conversations SET updated_at = ? WHERE id = ?", (_now(), conversation_id)
        )
        deleted = cur.rowcount
    return deleted


init_db()
