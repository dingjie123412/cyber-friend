"""聊天后端：把前端请求转发到 OpenAI 兼容接口，支持 SSE 流式输出。
模型、接口地址、密钥全部在 backend/.env 里配置（参考 backend/.env.example）。

运行：
    python -m uvicorn main:app --reload --port 8000
（在 backend 目录下执行）
"""

import json
import os
import re
from pathlib import Path
from typing import AsyncIterator, List, Optional
from urllib.parse import quote
from uuid import uuid4

import httpx
from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

import export_docx
import store


def _load_env(path: Path) -> None:
    """极简 .env 加载，避免额外引入 python-dotenv 依赖。"""
    if not path.exists():
        return
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


BASE_DIR = Path(__file__).resolve().parent
_load_env(BASE_DIR / ".env")

def _env(name: str) -> str:
    return (os.environ.get(name) or "").strip()


# 接口地址、密钥、模型 id 全部来自 backend/.env（不写在代码里，方便开源/上传 GitHub）
UPSTREAM_BASE = _env("UPSTREAM_BASE").rstrip("/")
API_KEY = _env("OPENAI_API_KEY")
GPT_MODEL = _env("GPT_MODEL")
DEFAULT_MODEL = _env("MODEL") or GPT_MODEL
# 输出上限：以前按累计字符硬截断（默认 3000 字），会把长回答拦腰截断，体验很怪；
# 现在默认不限制（0 表示不限），只有显式配置 OUTPUT_CHAR_LIMIT>0 才会启用。
OUTPUT_CHAR_LIMIT = int(os.environ.get("OUTPUT_CHAR_LIMIT", "0"))
DEFAULT_MAX_TOKENS = int(os.environ.get("MAX_COMPLETION_TOKENS", "2048"))
# GPT 上游会把整段回复生成完才一次性返回，单次生成超过约 2 分钟会被网关 524 掐断；
# 因此单次输出上限压到 2048，写满后由后端自动续写拼接，既完整又不会超时。
GPT_REPLY_CHUNK_TOKENS = int(os.environ.get("GPT_REPLY_CHUNK_TOKENS", "2048"))
GPT_MAX_CONTINUATIONS = int(os.environ.get("GPT_MAX_CONTINUATIONS", "2"))
# 单轮写满被截断后，自动要求模型无缝续写，拼进同一条回复
GPT_CONTINUE_PROMPT = (
    "请紧接着你上一条回复的最后一句继续往下写，从断掉的地方无缝续写；"
    "不要重复已经写过的内容，不要解释或总结，不要加任何开场白或标记，直接继续正文。"
)
# GPT 上游近期默认输出明显变短（约 1700～2400 字，模型自己提前收束）。
# 固定给 GPT 的请求补一条展开要求，保持原本三四千字的长文质量。
# 注意：实测把要求放进 system 会让该上游偶然吐出英文思考碎片/空回复，所以改为追加在最后一条
# 用户消息末尾（仅发给上游的副本，不落库、界面不可见）；用户明确要求简短时以用户要求为准。
# 【2026-12-26 暂时停用】固定展开要求：用户反馈“不会写就硬写，比之前更差”，先注释掉看原始效果
# GPT_EXPAND_HINT = (
#     "\n\n（像前文一样自然展开写，参考前文的内容与质量，把场景、动作、对话和细节写充分，"
#     "篇幅 3500～4500 字左右，在合适的地方自然收束；我明确要求简短或指定字数时以我的要求为准。）"
# )
GPT_EXPAND_HINT = ""
# 即使加了展开要求，GPT 仍可能提前收束或写超：不足最少字数就自动接着补写，
# 同时按总目标篇幅给每轮续写分配 token 预算，避免一路写到七八千字还停不下来
GPT_TARGET_MIN_CHARS = int(os.environ.get("GPT_TARGET_MIN_CHARS", "3200"))
GPT_TARGET_MAX_CHARS = int(os.environ.get("GPT_TARGET_MAX_CHARS", "4500"))
# 经验值：中文正文约 0.85 token/字（2048 token ≈ 2400～2500 字）
GPT_TARGET_TOKEN_BUDGET = int(GPT_TARGET_MAX_CHARS * 0.85)
GPT_EXPAND_CONTINUE_PROMPT = (
    "请紧接着你上一条回复继续往下写：顺着刚才的场景和人物，继续展开具体的动作、对话、神态、细节与心理活动，"
    "再写大约 {remaining} 字左右就自然收束结尾（整体篇幅控制在 3500～4500 字左右，不要超出太多）。"
    "不要重复已经写过的内容，不要总结，不要加开场白或标题，直接接着正文往下写。"
)

DEEPSEEK_API_KEY = _env("DEEPSEEK_API_KEY")
DEEPSEEK_BASE = _env("DEEPSEEK_BASE").rstrip("/")
DEEPSEEK_MODEL = _env("DEEPSEEK_MODEL")

# 智谱 GLM 开放平台（OpenAI 兼容接口）
GLM_API_KEY = _env("GLM_API_KEY")
GLM_BASE = _env("GLM_BASE").rstrip("/")
GLM_MODEL = _env("GLM_MODEL")
GLM_X_MODEL = _env("GLM_X_MODEL")

# Anthropic Claude（OpenAI 兼容中转，base/key/模型列表均在 .env 配置）
CLAUDE_BASE = _env("CLAUDE_BASE").rstrip("/")
CLAUDE_API_KEY = _env("CLAUDE_API_KEY")
CLAUDE_MODELS = [m.strip() for m in _env("CLAUDE_MODELS").split(",") if m.strip()]

# 会话分流：总结全文、以及分流后新会话默认使用的模型（统一用 GLM）
FORK_MODEL = _env("FORK_MODEL") or GLM_MODEL
FORK_TAIL_ROUNDS = 5
# 方式一分流（摘出用户全部消息）额外附带的最后几轮原对话（用户+AI），保留回复风格与格式
FORK_PROMPTS_TAIL_ROUNDS = 2
FORK_SUMMARY_MAX_TOKENS = 4096
FORK_SUMMARY_MAX_INPUT = 120_000
FORK_SUMMARY_SYSTEM_PROMPT = (
    "你是对话总结助手。请把下面这段完整对话总结成一份「初始记忆」，供新会话继续聊时参考。\n"
    "要求：\n"
    "1. 按主题归纳用户的目标与背景、已经确认的结论或决定、用户的偏好与约束、待办事项和未解决的问题；\n"
    "2. 保留关键事实、数字、名称、路径、链接等具体信息，不要泛泛而谈，也不要编造对话里没有的内容；\n"
    "3. 删掉寒暄、重复表达和无关内容；\n"
    "4. 用简洁的中文 Markdown 输出，可以使用小标题和列表；\n"
    "5. 只输出总结正文，不要加开场白、结束语或“总结如下”之类的套话。"
)

# 前文记忆（方式二 AI 总结）的后续修改：用户手动编辑后确认保存，或告诉 GLM 按意见改写
MEMORY_SUMMARY_MAX_CHARS = 60_000
MEMORY_INSTRUCTION_MAX_CHARS = 2_000
MEMORY_REVISE_SYSTEM_PROMPT = (
    "你是对话记忆整理助手。用户已经有一份「前文记忆」总结，并提出了修改要求。\n"
    "请按用户的要求改写这份前文记忆，输出修改后的完整总结正文。\n"
    "要求：\n"
    "1. 只输出修改后的前文记忆正文，不要解释、不要寒暄、不要加“修改后如下”之类的开场白；\n"
    "2. 保留原有 Markdown 小标题（如 ##）与条目结构，信息尽量准确、简洁、完整；\n"
    "3. 严格按用户的要求增删改，不要编造原总结和用户要求里都没有的事实；\n"
    "4. 用户没有要求修改的部分尽量保持原样。"
)

# 会话标题由这个模型生成（默认用便宜的 DeepSeek Flash，留空回退默认模型）
TITLE_MODEL = _env("TITLE_MODEL") or DEEPSEEK_MODEL
TITLE_SYSTEM_PROMPT = (
    "你是对话标题生成器。请根据用户的第一句话，起一个简短自然的中文标题，像聊天软件会话列表里的标题。\n"
    "规则：\n"
    "1. 4 到 12 个字，尽量短\n"
    "2. 概括话题或意图，用自然口语化的短语，不要生造四字词或堆砌书面语\n"
    "3. 只输出标题本身，不要引号、标点、emoji、序号或任何解释"
)
TITLE_MAX_CHARS = 16

# 登录相关配置：cookie 名、HTTPS 下是否加 Secure 标记、初始管理员账号
SESSION_COOKIE = "chat_session"
COOKIE_SECURE = os.environ.get("COOKIE_SECURE", "0").strip().lower() in ("1", "true", "yes")
ADMIN_PHONE = os.environ.get("ADMIN_PHONE", "").strip()
ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", "").strip()
PHONE_RE = re.compile(r"^1[3-9]\d{9}$")


def _normalize_phone(raw: str) -> str:
    """去掉空格/横线/+86 前缀，只留数字。"""
    digits = re.sub(r"\D", "", raw or "")
    if digits.startswith("86") and len(digits) == 13:
        digits = digits[2:]
    return digits


def _bootstrap_admin() -> None:
    """首次启动时若库里还没有任何账号，按 .env 里的 ADMIN_PHONE/ADMIN_PASSWORD 建管理员。"""
    if not ADMIN_PHONE or not ADMIN_PASSWORD:
        return
    phone = _normalize_phone(ADMIN_PHONE)
    if not PHONE_RE.match(phone) or len(ADMIN_PASSWORD) < 6:
        print("[auth] ADMIN_PHONE / ADMIN_PASSWORD 格式不对，跳过初始化管理员")
        return
    if not store.list_users():
        store.create_user(phone, ADMIN_PASSWORD, is_admin=True)
        print(f"[auth] 已创建初始管理员账号 {phone}")


# 模型专属系统提示词（文件内容会作为 system 消息放在对话最前面；没有配置的模型不注入）
def _read_prompt(filename: str) -> str:
    p = BASE_DIR / "prompts" / filename
    return p.read_text(encoding="utf-8").strip() if p.exists() else ""


# 临时关闭人格提示词（排查回复慢/看原始输出用），恢复时把下一行取消注释即可
# DEEPSEEK_SYSTEM_PROMPT = _read_prompt("deepseek_persona.txt")
DEEPSEEK_SYSTEM_PROMPT = ""

# 模型注册表：model id -> 上游供应商配置（模型 id、地址、密钥都来自 .env）
PROVIDERS: dict[str, dict] = {}


def _register_provider(
    model_id: str,
    *,
    base_url: str,
    api_key: str,
    name: str,
    description: str,
    reasoning: bool,
    **extra,
) -> None:
    if not model_id or not base_url:
        return
    PROVIDERS[model_id] = {
        "base_url": base_url,
        "api_key": api_key,
        "name": name,
        "description": description,
        "reasoning": reasoning,
        **extra,
    }


_register_provider(
    GPT_MODEL,
    base_url=UPSTREAM_BASE,
    api_key=API_KEY,
    name="GPT-6.3 Astra",
    description="通用对话模型",
    reasoning=False,
    # 上游整段缓冲返回且网关约 2 分钟超时：限制单次输出并支持自动续写
    buffered=True,
    max_tokens_cap=GPT_REPLY_CHUNK_TOKENS,
    # 固定追加展开要求，避免上游默认回复变短（仅 GPT）
    expand_hint=GPT_EXPAND_HINT,
)
_register_provider(
    DEEPSEEK_MODEL,
    base_url=DEEPSEEK_BASE,
    api_key=DEEPSEEK_API_KEY,
    name="DeepSeek V4.1 Flash",
    description="理性分析 · 高性价比",
    reasoning=True,
    system_prompt=DEEPSEEK_SYSTEM_PROMPT,
)
_register_provider(
    GLM_MODEL,
    base_url=GLM_BASE,
    api_key=GLM_API_KEY,
    name="GLM-5.3 Flash",
    description="智谱通用对话",
    reasoning=True,
    # GLM-5.3 始终会先思考：不传 reasoning_effort 时默认思考很久，正文一两分钟才出来；
    # 关闭深度思考时压低思考强度（low），开启时用 high 并把思考过程实时展示出来。
    effort_levels=True,
)
_register_provider(
    GLM_X_MODEL,
    base_url=GLM_BASE,
    api_key=GLM_API_KEY,
    name="GLM-5.3 FlashX",
    description="智谱增强推理",
    reasoning=True,
    effort_levels=True,
)
def _claude_display_name(mid: str) -> str:
    """claude-opus-4-6-thinking -> Claude Opus 4.6 Thinking；claude-sonnet-5 -> Claude Sonnet 5"""
    body = mid[len("claude-"):] if mid.startswith("claude-") else mid
    parts = [x for x in body.split("-") if x]
    thinking = bool(parts) and parts[-1] == "thinking"
    if thinking:
        parts = parts[:-1]
    if not parts:
        return mid
    family = parts[0].capitalize()
    version = ".".join(parts[1:])
    name = f"Claude {family} {version}".strip()
    return f"{name} Thinking" if thinking else name


for _claude_id in CLAUDE_MODELS:
    _register_provider(
        _claude_id,
        base_url=CLAUDE_BASE,
        api_key=CLAUDE_API_KEY,
        name=_claude_display_name(_claude_id),
        description="Claude",
        reasoning=False,
    )

if DEFAULT_MODEL not in PROVIDERS:
    DEFAULT_MODEL = next(iter(PROVIDERS), "")

# 官方 API 标准价（美元 / 百万 token，2026-12-25 查证；仅用于界面展示）
MODEL_PRICES: dict[str, dict] = {
    "gpt-6.3-astra": {"input": 8, "output": 40},
    "deepseek-flash": {"input": 0.3, "output": 1.19, "note": "闲时半价"},
    "deepseek-v4-flash": {"input": 0.3, "output": 1.19, "note": "闲时半价"},
    "glm-5.3-flash": {"input": 0.15, "output": 0.5},
    "glm-5.3-flashx": {"input": 0.37, "output": 1.25},
    "claude-opus-4-6": {"input": 5, "output": 25},
    "claude-opus-4-7": {"input": 5, "output": 25},
    "claude-opus-4-8": {"input": 5, "output": 25},
    "claude-opus-5": {"input": 5, "output": 25},
    "claude-opus-5-5": {"input": 4, "output": 20},
    "claude-sonnet-4-6": {"input": 3, "output": 15},
    "claude-sonnet-5": {"input": 2, "output": 10},
    "claude-sonnet-5-5": {"input": 2, "output": 10},
}


def _model_price(mid: str) -> dict | None:
    """模型单价；-thinking 版本与基础模型同价。"""
    base = mid[: -len("-thinking")] if mid.endswith("-thinking") else mid
    return MODEL_PRICES.get(mid) or MODEL_PRICES.get(base)

app = FastAPI(title="Chat Backend", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


_bootstrap_admin()


class ChatMessage(BaseModel):
    role: str
    content: str
    # 分流带入的前文记忆：不展示给用户，仅作为背景上下文发给模型
    hidden: bool = False


class ChatRequest(BaseModel):
    messages: List[ChatMessage] = Field(min_length=1)
    model: Optional[str] = None
    # 所属会话：用于把本次实际使用的模型回写到会话记录（切换模型后保持同步）
    conversation_id: Optional[str] = None
    temperature: Optional[float] = None
    max_completion_tokens: Optional[int] = None
    stream: bool = True
    # 是否回传模型的思考过程（仅对支持 reasoning 的模型生效）
    thinking: bool = False


class TitleRequest(BaseModel):
    message: str = Field(min_length=1)
    model: Optional[str] = None


class LoginRequest(BaseModel):
    phone: str = Field(min_length=1, max_length=20)
    password: str = Field(min_length=1, max_length=128)


class PasswordChange(BaseModel):
    oldPassword: str = Field(min_length=1, max_length=128)
    newPassword: str = Field(min_length=6, max_length=128)


class ProfileUpdate(BaseModel):
    displayName: Optional[str] = None
    avatar: Optional[str] = None


# 头像以压缩后的 data URL 存库：只接受常见图片格式，限制体积
AVATAR_DATAURL_RE = re.compile(r"^data:image/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$")
AVATAR_MAX_CHARS = 400_000  # 约 300KB 二进制，前端会先压到 256x256
DISPLAY_NAME_MAX_CHARS = 20


def current_user(request: Request) -> dict:
    """从 cookie 取登录 token；没登录或已过期统一返回 401。"""
    token = request.cookies.get(SESSION_COOKIE)
    user = store.get_session_user(token) if token else None
    if user is None:
        raise HTTPException(status_code=401, detail="未登录或登录已过期")
    return user


def _set_session_cookie(response: Response, token: str) -> None:
    response.set_cookie(
        key=SESSION_COOKIE,
        value=token,
        max_age=store.SESSION_TTL_SECONDS,
        httponly=True,
        samesite="lax",
        secure=COOKIE_SECURE,
        path="/",
    )


def _clean_title(raw: str) -> str:
    """清理模型输出：取第一行，去掉引号/序号/结尾标点，限制长度。"""
    text = (raw or "").strip()
    if not text:
        return ""
    line = text.splitlines()[0].strip()
    for ch in ['"', "'", "“", "”", "‘", "’", "「", "」", "《", "》", "【", "】", "*", "#", "`"]:
        line = line.replace(ch, "")
    line = re.sub(r"^(?:标题[:：]\s*|[\s\-•·\d]+[\.、\)]?\s*)", "", line).strip()
    line = line.rstrip("。！？!?.，,；;：: ")
    return line[:TITLE_MAX_CHARS]


def _sse(payload: dict) -> str:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


def _headers(api_key: str) -> dict:
    return {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
    }


def _resolve_model(model: Optional[str]):
    """返回 (model_id, provider)；未知模型时 provider 为 None。"""
    model_id = model or DEFAULT_MODEL
    return model_id, PROVIDERS.get(model_id)


def _payload(
    req: ChatRequest,
    model_id: str,
    stream: bool,
    messages_override: list[dict] | None = None,
    max_tokens_override: int | None = None,
) -> dict:
    memory = [m for m in req.messages if m.hidden]
    messages = (
        [dict(m) for m in messages_override]
        if messages_override is not None
        else [{"role": m.role, "content": m.content} for m in req.messages if not m.hidden]
    )
    provider = PROVIDERS.get(model_id) or {}
    system_prompt = provider.get("system_prompt")
    # 仅在客户端未自带 system 消息时注入，避免重复
    if messages_override is None and system_prompt and not (messages and messages[0].get("role") == "system"):
        messages = [{"role": "system", "content": system_prompt}, *messages]
    # 模型专属的回复风格要求（目前只有 GPT 用）：追加在最后一条用户消息末尾，
    # 不改 system（该上游对 system 里的风格要求会偶发思考碎片），也不影响数据库与界面原文
    expand_hint = provider.get("expand_hint")
    if messages_override is None and expand_hint:
        for m in reversed(messages):
            if m.get("role") == "user":
                m["content"] = f"{m.get('content') or ''}{expand_hint}"
                break
    # 分流带入的前文记忆：统一放进一条 system 消息，并明确告诉模型这是之前聊过的上下文
    if messages_override is None and memory:
        blocks = []
        for m in memory:
            label = "用户" if m.role == "user" else "助手"
            blocks.append(f"【{label}】\n{m.content}")
        memory_text = (
            "以下是此前对话保留下来的前文记忆，供你理解背景、保持前后一致。"
            "用户界面上看不到这些记录，但它们都是你们之前真实聊过的内容；"
            "请把它们当作已经发生过的上下文自然延续，不要主动提及“记忆”“系统提示”“分流”等字样。\n\n"
            + "\n\n".join(blocks)
        )
        insert_at = 1 if messages and messages[0].get("role") == "system" else 0
        messages.insert(insert_at, {"role": "system", "content": memory_text})
    max_tokens = req.max_completion_tokens or DEFAULT_MAX_TOKENS
    if max_tokens_override:
        max_tokens = max_tokens_override
    cap = provider.get("max_tokens_cap")
    if cap:
        max_tokens = min(max_tokens, cap)
    body = {
        "model": model_id,
        "messages": messages,
        "stream": stream,
        "max_completion_tokens": max_tokens,
    }
    if req.temperature is not None:
        body["temperature"] = req.temperature
    if provider.get("effort_levels"):
        body["reasoning_effort"] = "high" if req.thinking else "low"
    return body


# ---------------- 登录认证 ----------------


@app.post("/api/auth/login")
def auth_login(req: LoginRequest, response: Response):
    phone = _normalize_phone(req.phone)
    if not PHONE_RE.match(phone):
        raise HTTPException(status_code=400, detail="请输入正确的 11 位手机号")
    user = store.authenticate(phone, req.password)
    if user is None:
        raise HTTPException(status_code=401, detail="手机号或密码不对")
    token = store.create_session(user["id"])
    _set_session_cookie(response, token)
    return {"user": user}


@app.post("/api/auth/logout")
def auth_logout(request: Request, response: Response):
    token = request.cookies.get(SESSION_COOKIE)
    if token:
        store.delete_session(token)
    response.delete_cookie(SESSION_COOKIE, path="/")
    return {"ok": True}


@app.get("/api/auth/me")
def auth_me(user: dict = Depends(current_user)):
    return {"user": user}


@app.patch("/api/auth/profile")
def auth_update_profile(req: ProfileUpdate, user: dict = Depends(current_user)):
    """修改个人资料：昵称（最多 20 字，留空恢复默认）和头像（data URL，留空恢复默认）。"""
    if req.displayName is None and req.avatar is None:
        raise HTTPException(status_code=400, detail="没有可更新的字段")
    display_name = req.displayName
    if display_name is not None:
        display_name = display_name.strip()
        if len(display_name) > DISPLAY_NAME_MAX_CHARS:
            raise HTTPException(status_code=400, detail=f"昵称最多 {DISPLAY_NAME_MAX_CHARS} 个字")
    avatar = req.avatar
    if avatar is not None:
        avatar = avatar.strip()
        if avatar:
            if len(avatar) > AVATAR_MAX_CHARS:
                raise HTTPException(status_code=400, detail="头像图片太大了，请换一张小一点的")
            if not AVATAR_DATAURL_RE.match(avatar):
                raise HTTPException(status_code=400, detail="头像格式不支持，请上传 PNG/JPG/WebP/GIF 图片")
    updated = store.update_profile(user["id"], display_name=display_name, avatar=avatar)
    if updated is None:
        raise HTTPException(status_code=404, detail="账号不存在")
    return {"user": updated}


@app.post("/api/auth/change-password")
def auth_change_password(req: PasswordChange, user: dict = Depends(current_user)):
    if not store.change_password(user["id"], req.oldPassword, req.newPassword):
        raise HTTPException(status_code=400, detail="当前密码不正确")
    # 改密码后旧登录态全部失效，前端需要回到登录页用新密码重新登录
    return {"ok": True, "reloginRequired": True}


@app.get("/api/health")
async def health():
    return {
        "status": "ok",
        "default_model": DEFAULT_MODEL,
        "models": [mid for mid, p in PROVIDERS.items() if p["api_key"]],
    }


@app.get("/api/models")
async def models():
    return {
        "data": [
            {
                "id": mid,
                "name": p["name"],
                "description": p["description"],
                "reasoning": bool(p.get("reasoning")),
                "price": _model_price(mid),
            }
            for mid, p in PROVIDERS.items()
            if p["api_key"]
        ]
    }


# ---------------- 会话持久化（SQLite） ----------------


class ConversationCreate(BaseModel):
    id: Optional[str] = None
    title: str = "新对话"
    model: Optional[str] = None


class ConversationUpdate(BaseModel):
    title: Optional[str] = Field(default=None, min_length=1, max_length=200)
    pinned: Optional[bool] = None
    model: Optional[str] = None


class MessageUpsert(BaseModel):
    role: str
    content: str = ""
    reasoning: Optional[str] = None


@app.get("/api/conversations")
def conversations_list(user: dict = Depends(current_user)):
    return {"data": store.list_conversations(user["id"])}


@app.post("/api/conversations")
def conversations_create(req: ConversationCreate, user: dict = Depends(current_user)):
    cid = (req.id or "").strip() or uuid4().hex[:16]
    created = store.create_conversation(cid, user["id"], req.title.strip() or "新对话", req.model)
    if created is None:
        raise HTTPException(status_code=409, detail="会话编号冲突，请重试")
    return created


@app.get("/api/conversations/{conversation_id}")
def conversations_get(conversation_id: str, user: dict = Depends(current_user)):
    conv = store.get_conversation(conversation_id, user["id"])
    if conv is None:
        raise HTTPException(status_code=404, detail="会话不存在")
    return conv


@app.get("/api/conversations/{conversation_id}/stats")
def conversations_stats(conversation_id: str, user: dict = Depends(current_user)):
    stats = store.get_conversation_stats(conversation_id, user["id"])
    if stats is None:
        raise HTTPException(status_code=404, detail="会话不存在")
    return stats


@app.get("/api/conversations/{conversation_id}/export")
def conversations_export(
    conversation_id: str, kind: str = "full", user: dict = Depends(current_user)
):
    """导出会话为 docx：kind=prompts 仅用户提示词；kind=full 完整问答（带编号目录）。"""
    if kind not in ("prompts", "full"):
        raise HTTPException(status_code=400, detail="不支持的导出类型")
    conv = store.get_conversation(conversation_id, user["id"])
    if conv is None:
        raise HTTPException(status_code=404, detail="会话不存在")
    # 导出的 Word 只包含用户能看到的对话，不带分流记忆
    conv = {**conv, "messages": [m for m in conv["messages"] if not m.get("hidden")]}
    content, filename = export_docx.build_export(conv, kind)
    headers = {
        "Content-Disposition": (
            f"attachment; filename=\"conversation-{kind}.docx\"; "
            f"filename*=UTF-8''{quote(filename)}"
        ),
        "Content-Length": str(len(content)),
    }
    return Response(
        content=content,
        media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        headers=headers,
    )


class ForkRequest(BaseModel):
    mode: str


class MemoryUpdateRequest(BaseModel):
    summary: str


class MemoryReviseRequest(BaseModel):
    instruction: str
    current: str | None = None


def _pick_fork_model() -> tuple[str, dict]:
    """分流统一用 GLM：优先 FORK_MODEL，没配 key 时退到其他可用的 GLM。"""
    for mid in dict.fromkeys((FORK_MODEL, GLM_MODEL, GLM_X_MODEL)):
        provider = PROVIDERS.get(mid)
        if provider and provider["api_key"]:
            return mid, provider
    raise HTTPException(status_code=400, detail="GLM 模型还没有配置 API key，无法分流")


def _fork_title(title: str, existing_titles: set[str]) -> str:
    """新会话标题 = 原会话名 +（2）；如果重名就顺延成（3）（4）…"""
    base = re.sub(r"（\d+）$", "", (title or "").strip()) or "新对话"
    n = 2
    while f"{base}（{n}）" in existing_titles:
        n += 1
    return f"{base}（{n}）"


def _fork_transcript(messages: list[dict]) -> str:
    parts = []
    for m in messages:
        content = (m.get("content") or "").strip()
        if not content:
            continue
        parts.append(f"【{'用户' if m['role'] == 'user' else 'AI'}】\n{content}")
    text = "\n\n".join(parts)
    if len(text) > FORK_SUMMARY_MAX_INPUT:
        half = FORK_SUMMARY_MAX_INPUT // 2
        text = text[:half] + "\n\n……（中间内容过长已省略）……\n\n" + text[-half:]
    return text


async def _glm_complete(
    model_id: str,
    provider: dict,
    system_prompt: str,
    user_prompt: str,
    max_tokens: int = FORK_SUMMARY_MAX_TOKENS,
    error_prefix: str = "总结对话",
) -> str:
    """调用 GLM 做一次非流式文本生成（总结、按要求改写前文记忆）；失败或空内容抛 HTTPException。"""
    payload = {
        "model": model_id,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        "stream": False,
        "temperature": 0.3,
        "max_completion_tokens": max_tokens,
        # 总结/改写只是归纳，不需要长时间思考，压低思考强度避免等待过久
        "reasoning_effort": "low",
    }
    timeout = httpx.Timeout(connect=15.0, read=180.0, write=60.0, pool=10.0)
    last_error = f"{error_prefix}失败，请稍后再试"
    for attempt in (1, 2):
        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                resp = await client.post(
                    f"{provider['base_url']}/chat/completions",
                    headers={**_headers(provider["api_key"]), "Accept": "application/json"},
                    json=payload,
                )
        except httpx.TimeoutException:
            last_error = f"{error_prefix}超时，请稍后再试"
            continue
        except Exception as exc:  # noqa: BLE001
            last_error = f"{error_prefix}失败：{exc}"
            continue
        if resp.status_code >= 500 and attempt == 1:
            last_error = f"{error_prefix}失败，上游返回 {resp.status_code}"
            continue
        if resp.status_code != 200:
            raise HTTPException(
                status_code=502,
                detail=f"{error_prefix}失败，上游返回 {resp.status_code}: {resp.text[:200]}",
            )
        try:
            data = resp.json()
            message = (data.get("choices") or [{}])[0].get("message") or {}
            text = (message.get("content") or "").strip()
        except Exception:  # noqa: BLE001
            text = ""
        if text:
            return text
        last_error = "模型没有返回内容，请稍后再试"
    raise HTTPException(status_code=502, detail=last_error)


async def _summarize_conversation(model_id: str, provider: dict, messages: list[dict]) -> str:
    """用 GLM 总结整段对话；失败或返回空内容时抛出带说明的 HTTPException。"""
    return await _glm_complete(
        model_id,
        provider,
        FORK_SUMMARY_SYSTEM_PROMPT,
        "请总结下面这段对话：\n\n" + _fork_transcript(messages),
        error_prefix="总结对话",
    )


@app.post("/api/conversations/{conversation_id}/fork")
async def conversations_fork(
    conversation_id: str, req: ForkRequest, user: dict = Depends(current_user)
):
    """分流到新会话：prompts=摘出用户全部消息+最后两轮原对话；summary=GLM 总结全文 + 最后五轮原对话。"""
    if req.mode not in ("prompts", "summary"):
        raise HTTPException(status_code=400, detail="不支持的分流方式")
    conv = store.get_conversation(conversation_id, user["id"])
    if conv is None:
        raise HTTPException(status_code=404, detail="会话不存在")
    model_id, provider = _pick_fork_model()

    source = [m for m in conv["messages"] if (m.get("content") or "").strip()]
    if not source:
        raise HTTPException(status_code=400, detail="这个对话还没有内容，无法分流")

    # 分流带过去的内容都是前文记忆：只给模型看，不在新会话界面显示
    if req.mode == "prompts":
        user_indices = [i for i, m in enumerate(source) if m["role"] == "user"]
        if not user_indices:
            raise HTTPException(status_code=400, detail="这个对话里还没有你发送的消息，无法分流")
        # 最后两轮原对话（用户+AI）原样保留，让模型看到此前的回复格式与语气；
        # 更早的用户消息只摘出用户侧，不含 AI 回答
        tail_start = (
            user_indices[-FORK_PROMPTS_TAIL_ROUNDS]
            if len(user_indices) > FORK_PROMPTS_TAIL_ROUNDS
            else user_indices[0]
        )
        earlier_users = [
            m for m in source[:tail_start] if m["role"] == "user"
        ]
        tail = source[tail_start:]
        out_messages = [
            *[
                {"role": "user", "content": m["content"], "hidden": True}
                for m in earlier_users
            ],
            *[
                {"role": m["role"], "content": m["content"], "hidden": True}
                for m in tail
            ],
        ]
    else:
        summary = await _summarize_conversation(model_id, provider, source)
        user_indices = [i for i, m in enumerate(source) if m["role"] == "user"]
        if user_indices:
            start = (
                user_indices[-FORK_TAIL_ROUNDS]
                if len(user_indices) > FORK_TAIL_ROUNDS
                else user_indices[0]
            )
            tail = source[start:]
        else:
            tail = source[-FORK_TAIL_ROUNDS * 2 :]
        out_messages = [
            {
                "role": "assistant",
                "content": f"{store.MEMORY_SUMMARY_PREFIX}\n\n{summary}",
                "hidden": True,
            },
            *[
                {"role": m["role"], "content": m["content"], "hidden": True}
                for m in tail
            ],
        ]

    existing_titles = {c["title"] for c in store.list_conversations(user["id"])}
    title = _fork_title(conv["title"], existing_titles)
    created = store.create_conversation_copy(
        uuid4().hex[:16],
        user["id"],
        title,
        model_id,
        out_messages,
        fork_source_id=conversation_id,
        fork_mode=req.mode,
    )
    if created is None:
        raise HTTPException(status_code=409, detail="创建分流会话失败，请重试")
    return created


@app.get("/api/conversations/{conversation_id}/memory")
def conversation_memory(conversation_id: str, user: dict = Depends(current_user)):
    """对话详情里的「前文记忆」：只返回方式二 AI 总结的正文，不含后 5 轮原文。"""
    conv = store.get_conversation(conversation_id, user["id"])
    if conv is None:
        raise HTTPException(status_code=404, detail="会话不存在")
    info = store.get_memory_summary(conversation_id, user["id"])
    source_id = conv.get("forkSourceId")
    source = store.get_conversation(source_id, user["id"]) if source_id else None
    return {
        "mode": conv.get("forkMode"),
        "hasSummary": info is not None,
        "summary": info["summary"] if info else "",
        "canResummarize": info is not None and source is not None,
        "sourceTitle": source["title"] if source else None,
    }


@app.post("/api/conversations/{conversation_id}/memory/resummarize")
async def conversation_memory_resummarize(
    conversation_id: str, user: dict = Depends(current_user)
):
    """让 GLM 根据最初被分流的那段完整对话重新生成前文记忆总结。"""
    conv = store.get_conversation(conversation_id, user["id"])
    if conv is None:
        raise HTTPException(status_code=404, detail="会话不存在")
    info = store.get_memory_summary(conversation_id, user["id"])
    if info is None:
        raise HTTPException(status_code=400, detail="这个会话没有 AI 总结的前文记忆")
    source_id = conv.get("forkSourceId")
    if not source_id:
        raise HTTPException(status_code=400, detail="找不到最初被总结的原对话，无法重新总结")
    source_conv = store.get_conversation(source_id, user["id"])
    if source_conv is None:
        raise HTTPException(status_code=400, detail="原对话已被删除，无法重新总结")
    source = [m for m in source_conv["messages"] if (m.get("content") or "").strip()]
    if not source:
        raise HTTPException(status_code=400, detail="原对话里没有内容，无法重新总结")
    model_id, provider = _pick_fork_model()
    summary = await _summarize_conversation(model_id, provider, source)
    if not store.update_memory_summary(conversation_id, user["id"], summary):
        raise HTTPException(status_code=404, detail="前文记忆已不存在，请刷新后重试")
    return {"summary": summary, "model": model_id}


@app.patch("/api/conversations/{conversation_id}/memory")
def conversation_memory_update(
    conversation_id: str, req: MemoryUpdateRequest, user: dict = Depends(current_user)
):
    """确认保存修改后的前文记忆（用户直接编辑，或让 GLM 按要求改写后确认）。"""
    summary = (req.summary or "").strip()
    if not summary:
        raise HTTPException(status_code=400, detail="前文记忆不能为空")
    if len(summary) > MEMORY_SUMMARY_MAX_CHARS:
        raise HTTPException(status_code=400, detail="前文记忆内容过长，请精简后再保存")
    conv = store.get_conversation(conversation_id, user["id"])
    if conv is None:
        raise HTTPException(status_code=404, detail="会话不存在")
    if not store.update_memory_summary(conversation_id, user["id"], summary):
        raise HTTPException(status_code=404, detail="前文记忆已不存在，请刷新后重试")
    return {"summary": summary}


@app.post("/api/conversations/{conversation_id}/memory/revise")
async def conversation_memory_revise(
    conversation_id: str, req: MemoryReviseRequest, user: dict = Depends(current_user)
):
    """按用户提出的修改要求，让 GLM 改写现有前文记忆；只返回草稿，确认后再保存。"""
    conv = store.get_conversation(conversation_id, user["id"])
    if conv is None:
        raise HTTPException(status_code=404, detail="会话不存在")
    info = store.get_memory_summary(conversation_id, user["id"])
    if info is None:
        raise HTTPException(status_code=400, detail="这个会话没有 AI 总结的前文记忆")
    instruction = (req.instruction or "").strip()
    if not instruction:
        raise HTTPException(status_code=400, detail="请先写下希望怎么修改前文记忆")
    if len(instruction) > MEMORY_INSTRUCTION_MAX_CHARS:
        raise HTTPException(
            status_code=400, detail="修改要求太长了，请精简到 2000 字以内"
        )
    base = (req.current or "").strip() or info["summary"]
    if len(base) > MEMORY_SUMMARY_MAX_CHARS:
        base = base[:MEMORY_SUMMARY_MAX_CHARS]
    model_id, provider = _pick_fork_model()
    prompt = (
        "【现有前文记忆】\n\n"
        + base
        + "\n\n【用户的修改要求】\n\n"
        + instruction
        + "\n\n请按要求输出修改后的完整前文记忆。"
    )
    revised = await _glm_complete(
        model_id,
        provider,
        MEMORY_REVISE_SYSTEM_PROMPT,
        prompt,
        error_prefix="修改前文记忆",
    )
    return {"summary": revised, "model": model_id}


@app.patch("/api/conversations/{conversation_id}")
def conversations_update(
    conversation_id: str, req: ConversationUpdate, user: dict = Depends(current_user)
):
    if req.title is None and req.pinned is None and req.model is None:
        raise HTTPException(status_code=400, detail="没有可更新的字段")
    title = req.title.strip() if req.title is not None else None
    if req.title is not None and not title:
        raise HTTPException(status_code=400, detail="标题不能为空")
    model = req.model if req.model in PROVIDERS else None
    if req.model is not None and model is None:
        raise HTTPException(status_code=400, detail="不支持的模型")
    updated = store.update_conversation(
        conversation_id, user["id"], title=title or None, pinned=req.pinned, model=model
    )
    if updated is None:
        raise HTTPException(status_code=404, detail="会话不存在")
    return updated


@app.delete("/api/conversations/{conversation_id}")
def conversations_delete(conversation_id: str, user: dict = Depends(current_user)):
    return {"deleted": store.delete_conversation(conversation_id, user["id"])}


@app.put("/api/conversations/{conversation_id}/messages/{message_id}")
def messages_upsert(
    conversation_id: str,
    message_id: str,
    req: MessageUpsert,
    user: dict = Depends(current_user),
):
    saved = store.upsert_message(
        conversation_id, user["id"], message_id, req.role, req.content, req.reasoning
    )
    if saved is None:
        raise HTTPException(status_code=404, detail="会话不存在或角色不合法")
    return saved


@app.delete("/api/conversations/{conversation_id}/messages/{message_id}")
def messages_delete_from(
    conversation_id: str,
    message_id: str,
    single: bool = False,
    user: dict = Depends(current_user),
):
    # single=true 只删这一条；默认删这条及之后的所有消息（重新生成 / 编辑时用）
    if single:
        return {"deleted": store.delete_message(conversation_id, user["id"], message_id)}
    return {"deleted": store.delete_messages_from(conversation_id, user["id"], message_id)}


@app.post("/api/title")
async def make_title(req: TitleRequest, user: dict = Depends(current_user)):
    """用模型把第一句话压缩成简短标题；失败时返回空标题，由前端本地兜底。"""
    model_id, provider = _resolve_model(req.model or TITLE_MODEL)
    if provider is None or not provider["api_key"]:
        model_id, provider = _resolve_model(DEFAULT_MODEL)
    if provider is None or not provider["api_key"]:
        return {"title": ""}

    payload = {
        "model": model_id,
        "messages": [
            {"role": "system", "content": TITLE_SYSTEM_PROMPT},
            {"role": "user", "content": req.message.strip()[:800]},
        ],
        "stream": False,
        "temperature": 0.3,
        # 推理模型会先消耗思考 token，给足余量避免正文为空
        "max_completion_tokens": 800,
    }
    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            resp = await client.post(
                f"{provider['base_url']}/chat/completions",
                headers={**_headers(provider["api_key"]), "Accept": "application/json"},
                json=payload,
            )
        if resp.status_code != 200:
            return {"title": ""}
        data = resp.json()
        content = data["choices"][0]["message"].get("content") or ""
        return {"title": _clean_title(content), "model": model_id}
    except Exception:  # noqa: BLE001
        return {"title": ""}


_REASONING_LEAK_RE = re.compile(
    r"^(?:we need|we should|we must|we can|need (?:respond|continue|write|answer)|let me|the user|"
    r"i need|i should|first,|okay[,.]|alright[,.]|now,|so the user|the assistant)",
    re.IGNORECASE,
)


def _looks_like_bad_gpt_reply(text: str) -> bool:
    """GPT 上游偶发异常：空回复，或把内部英文思考碎片当成正文返回。"""
    stripped = text.strip()
    if not stripped:
        return True
    if len(stripped) >= 1200:
        return False
    head = stripped[:240]
    letters = sum(1 for ch in head if ch.isascii() and ch.isalpha())
    ratio = letters / max(1, len(head))
    return ratio > 0.55 and bool(_REASONING_LEAK_RE.match(stripped))


_BRIEF_RE = re.compile(r"简短|简单说|简单答|一句话|只回|只答|不要展开|别展开|不用展开|不用写长|别写长|精简|字数|几个字|少写一点|短一点")


def _wants_brief_reply(req: ChatRequest) -> bool:
    """用户在最新一条消息里明确要求简短/限定字数时，不再自动补写篇幅。"""
    last_user = ""
    for m in reversed(req.messages):
        if m.role == "user" and not m.hidden:
            last_user = m.content or ""
            break
    return bool(_BRIEF_RE.search(last_user))


async def _stream_buffered(req: ChatRequest, model_id: str, provider: dict) -> AsyncIterator[str]:
    """针对整段缓冲返回的 GPT 上游：限制单次输出，写满后自动续写拼接，避免 2 分钟网关超时。

    每轮先完整缓冲再发送：空回复 / 思考碎片这类异常输出不会推给前端，而是自动重试一次。
    """
    messages = list(_payload(req, model_id, True)["messages"])
    timeout = httpx.Timeout(connect=15.0, read=180.0, write=60.0, pool=10.0)
    full = ""
    emitted = 0
    truncated = False
    for round_index in range(1 + max(0, GPT_MAX_CONTINUATIONS)):
        payload = _payload(req, model_id, True, messages_override=messages)
        chunk = ""
        pending: list[str] = []
        finish_reason = None
        round_truncated = False
        for attempt in (1, 2):
            chunk = ""
            pending = []
            finish_reason = None
            round_truncated = False
            try:
                async with httpx.AsyncClient(timeout=timeout) as client:
                    async with client.stream(
                        "POST",
                        f"{provider['base_url']}/chat/completions",
                        headers=_headers(provider["api_key"]),
                        json=payload,
                    ) as resp:
                        if resp.status_code != 200:
                            body = (await resp.aread()).decode("utf-8", "replace")
                            if resp.status_code >= 500 and attempt == 1:
                                continue
                            yield _sse({"error": f"上游返回 {resp.status_code}: {body[:300]}"})
                            yield _sse({"done": True})
                            return
                        async for line in resp.aiter_lines():
                            line = line.strip()
                            if not line.startswith("data:"):
                                continue
                            data = line[5:].strip()
                            if data == "[DONE]":
                                break
                            try:
                                obj = json.loads(data)
                            except json.JSONDecodeError:
                                continue
                            if obj.get("error"):
                                yield _sse({"error": str(obj["error"])})
                                continue
                            choices = obj.get("choices") or []
                            if not choices:
                                continue
                            if choices[0].get("finish_reason"):
                                finish_reason = choices[0]["finish_reason"]
                            delta = choices[0].get("delta") or {}
                            content = delta.get("content")
                            if not content:
                                continue
                            if OUTPUT_CHAR_LIMIT > 0:
                                remaining = OUTPUT_CHAR_LIMIT - emitted - len(chunk)
                                if remaining <= 0:
                                    round_truncated = True
                                    break
                                if len(content) > remaining:
                                    content = content[:remaining]
                                    round_truncated = True
                            chunk += content
                            pending.append(content)
                            if round_truncated:
                                break
                # 空回复 / 思考碎片：第一轮无效时自动重试一次，不把脏内容推给前端
                if attempt == 1 and not round_truncated and _looks_like_bad_gpt_reply(chunk):
                    continue
                break
            except httpx.TimeoutException:
                if attempt == 1:
                    continue
                yield _sse({"error": "上游响应超时"})
                yield _sse({"done": True})
                return
            except Exception as exc:  # noqa: BLE001
                if attempt == 1:
                    continue
                yield _sse({"error": f"请求上游失败: {exc}"})
                yield _sse({"done": True})
                return
        if not chunk or (not round_truncated and _looks_like_bad_gpt_reply(chunk)):
            yield _sse({"error": "上游返回异常内容（空回复或思考碎片），请重试"})
            yield _sse({"done": True})
            return
        for part in pending:
            emitted += len(part)
            yield _sse({"delta": part})
        full += chunk
        truncated = round_truncated
        if truncated:
            break
        if finish_reason == "length" and round_index < GPT_MAX_CONTINUATIONS:
            # 单轮被 token 预算截断：无缝续写，保证句子和段落完整（不额外要求篇幅）
            messages = [
                *messages,
                {"role": "assistant", "content": full},
                {"role": "user", "content": GPT_CONTINUE_PROMPT},
            ]
            continue
        if finish_reason == "length":
            truncated = True
        break
    if truncated:
        yield _sse({"truncated": True})
    yield _sse({"done": True})


async def _stream_upstream(req: ChatRequest) -> AsyncIterator[str]:
    model_id, provider = _resolve_model(req.model)
    if provider is None:
        yield _sse({"error": f"不支持的模型: {model_id}"})
        yield _sse({"done": True})
        return
    if not provider["api_key"]:
        yield _sse({"error": f"模型 {model_id} 尚未配置 API key"})
        yield _sse({"done": True})
        return

    timeout = httpx.Timeout(connect=15.0, read=180.0, write=60.0, pool=10.0)
    emitted = 0
    truncated = False
    # 还没向客户端吐出任何内容前，遇到上游 5xx / 连接超时 / 断连自动重试一次
    for attempt in (1, 2):
        sent_any = False
        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                async with client.stream(
                    "POST",
                    f"{provider['base_url']}/chat/completions",
                    headers=_headers(provider["api_key"]),
                    json=_payload(req, model_id, stream=True),
                ) as resp:
                    if resp.status_code != 200:
                        body = (await resp.aread()).decode("utf-8", "replace")
                        if resp.status_code >= 500 and attempt == 1:
                            continue
                        yield _sse({"error": f"上游返回 {resp.status_code}: {body[:300]}"})
                        yield _sse({"done": True})
                        return

                    async for line in resp.aiter_lines():
                        line = line.strip()
                        if not line.startswith("data:"):
                            continue
                        data = line[5:].strip()
                        if data == "[DONE]":
                            break
                        try:
                            obj = json.loads(data)
                        except json.JSONDecodeError:
                            continue
                        if obj.get("error"):
                            yield _sse({"error": str(obj["error"])})
                            continue
                        choices = obj.get("choices") or []
                        if not choices:
                            continue
                        delta = choices[0].get("delta") or {}
                        reasoning = delta.get("reasoning_content")
                        if reasoning and req.thinking and provider.get("reasoning"):
                            sent_any = True
                            yield _sse({"reasoning": reasoning})
                        content = delta.get("content")
                        if content:
                            if OUTPUT_CHAR_LIMIT > 0:
                                remaining = OUTPUT_CHAR_LIMIT - emitted
                                if remaining <= 0:
                                    truncated = True
                                    break
                                if len(content) > remaining:
                                    content = content[:remaining]
                                    truncated = True
                            emitted += len(content)
                            sent_any = True
                            yield _sse({"delta": content})
                            if truncated:
                                break
            break  # 正常读完
        except httpx.TimeoutException as exc:
            if attempt == 1 and not sent_any and isinstance(exc, httpx.ConnectTimeout):
                continue
            yield _sse({"error": "上游响应超时"})
            yield _sse({"done": True})
            return
        except Exception as exc:  # noqa: BLE001
            if attempt == 1 and not sent_any:
                continue
            yield _sse({"error": f"请求上游失败: {exc}"})
            yield _sse({"done": True})
            return
    if truncated:
        yield _sse({"truncated": True})
    yield _sse({"done": True})


@app.post("/api/chat")
async def chat(req: ChatRequest, user: dict = Depends(current_user)):
    model_id, provider = _resolve_model(req.model)
    if provider is None:
        return JSONResponse({"error": f"不支持的模型: {model_id}"}, status_code=400)
    if not provider["api_key"]:
        return JSONResponse({"error": f"模型 {model_id} 尚未配置 API key"}, status_code=400)

    # 记录本次实际使用的模型，避免会话仍显示/沿用创建时的旧模型
    if req.conversation_id and req.model:
        store.set_conversation_model(req.conversation_id, user["id"], model_id)

    if not req.stream:
        try:
            async with httpx.AsyncClient(timeout=120.0) as client:
                resp = await client.post(
                    f"{provider['base_url']}/chat/completions",
                    headers={**_headers(provider["api_key"]), "Accept": "application/json"},
                    json=_payload(req, model_id, stream=False),
                )
        except httpx.HTTPError as exc:
            return JSONResponse({"error": f"请求上游失败: {exc}"}, status_code=502)
        if resp.status_code != 200:
            return JSONResponse(
                {"error": f"上游返回 {resp.status_code}: {resp.text[:300]}"},
                status_code=resp.status_code,
            )
        data = resp.json()
        reply = data["choices"][0]["message"]["content"] or ""
        reasoning = ""
        if req.thinking and provider.get("reasoning"):
            reasoning = data["choices"][0]["message"].get("reasoning_content") or ""
        truncated = OUTPUT_CHAR_LIMIT > 0 and len(reply) > OUTPUT_CHAR_LIMIT
        if truncated:
            reply = reply[:OUTPUT_CHAR_LIMIT]
        result = {
            "reply": reply,
            "usage": data.get("usage"),
            "truncated": truncated,
        }
        if reasoning:
            result["reasoning"] = reasoning
        return result

    stream_fn = (
        _stream_buffered(req, model_id, provider)
        if provider.get("buffered")
        else _stream_upstream(req)
    )
    return StreamingResponse(
        stream_fn,
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
