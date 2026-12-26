# 赛博朋友

一个简洁的本地 AI 对话应用：React + TypeScript 前端，FastAPI 后端，支持多家 OpenAI 兼容模型、流式输出、深度思考过程展示、会话管理与对话导出。数据保存在本地 SQLite，支持局域网多设备访问。

## 功能

- **多模型**：GPT（任意 OpenAI 兼容地址）、DeepSeek、智谱 GLM，模型列表由后端环境变量配置；支持切换「深度思考」查看推理过程。
- **流式对话**：SSE 实时输出；针对整段缓冲返回的上游自动分块 + 续写，避免长回答被网关超时掐断。
- **会话管理**：按最后更新时间分组、置顶、重命名、删除、全文搜索、消息编辑/重新生成/删除。
- **对话统计与导出**：更新时间、轮数、字数统计；导出为 Word（仅用户提示词 / 完整问答）。
- **上下文分流**：把长对话分成新会话（方式一：摘出用户全部消息 + 最后两轮原对话；方式二：GLM 总结全文 + 最后五轮原对话），附带「前文记忆」支持查看、重新总结、编辑/让 AI 改写后确认。
- **账号体系**：手机号 + 密码登录，Cookie 会话；初始管理员由环境变量自动创建。

## 技术栈

- 前端：React 19、TypeScript、Vite、Tailwind CSS、lucide-react、react-markdown
- 后端：Python、FastAPI、uvicorn、httpx、SQLite、python-docx

## 目录结构

```
.
├── src/                  # 前端源码（components / App.tsx / lib / types）
├── backend/
│   ├── main.py           # FastAPI 入口、模型注册、对话与分流接口
│   ├── store.py          # SQLite 存储
│   ├── export_docx.py    # 导出 Word
│   ├── manage_users.py   # 用户管理脚本
│   ├── .env.example      # 环境变量模板（复制为 .env 使用）
│   └── requirements.txt
├── index.html
└── vite.config.ts
```

## 快速开始

### 1. 准备环境变量

```bash
cd backend
cp .env.example .env
# 编辑 .env，填入自己的 API key、接口地址和模型 id
```

所有密钥、接口地址（URL）、模型 id 都只在 `backend/.env` 中配置；`.env` 已被 `.gitignore` 忽略，不会提交到仓库。首次启动时如果数据库里还没有任何账号，会按 `ADMIN_PHONE` / `ADMIN_PASSWORD` 自动创建管理员，之后请尽快修改密码。

### 2. 启动后端

```bash
cd backend
python -m venv .venv
# Windows: .venv\Scripts\activate   macOS/Linux: source .venv/bin/activate
pip install -r requirements.txt
python -m uvicorn main:app --reload --host 127.0.0.1 --port 8000
```

### 3. 启动前端

```bash
npm install
npm run dev            # 开发模式，/api 代理到 127.0.0.1:8000
# 或构建后预览
npm run build
npm run preview -- --host 0.0.0.0 --port 4176
```

浏览器打开 `http://localhost:4176`（局域网内可用本机 IP 访问）。

## 主要环境变量

| 变量 | 说明 |
| --- | --- |
| `UPSTREAM_BASE` / `OPENAI_API_KEY` / `GPT_MODEL` | GPT 兼容接口的地址、密钥、模型 id |
| `MODEL` | 新对话默认模型（留空则用 `GPT_MODEL`） |
| `DEEPSEEK_BASE` / `DEEPSEEK_API_KEY` / `DEEPSEEK_MODEL` | DeepSeek 接口配置 |
| `GLM_BASE` / `GLM_API_KEY` / `GLM_MODEL` / `GLM_X_MODEL` | 智谱 GLM 接口配置 |
| `FORK_MODEL` | 上下文分流使用的 GLM 模型 |
| `TITLE_MODEL` | 自动生成会话标题使用的模型 |
| `MAX_COMPLETION_TOKENS` / `OUTPUT_CHAR_LIMIT` | 单次输出 token 上限 / 字符上限（0 为不限） |
| `GPT_REPLY_CHUNK_TOKENS` / `GPT_MAX_CONTINUATIONS` | 缓冲型上游的分块大小与自动续写次数 |
| `ADMIN_PHONE` / `ADMIN_PASSWORD` | 首次启动创建的初始管理员账号 |
| `COOKIE_SECURE` | 部署到 HTTPS 后设为 `1` |

## 说明

- 数据库文件位于 `backend/data/chat.db`，首次启动自动建表，已加入 `.gitignore`。
- 请勿把 `backend/.env` 提交到 GitHub；仓库中只保留 `backend/.env.example` 模板。
