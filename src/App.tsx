import { useState, useCallback, useRef, useEffect } from 'react';
import Sidebar from './components/Sidebar';
import ChatArea from './components/ChatArea';
import LoginPage from './components/LoginPage';
import { apiFetch, AUTH_EXPIRED_EVENT } from './lib/api';
import type { Conversation, Message, Model, User } from './types';

const generateId = () => Math.random().toString(36).substring(2, 15);

const DEEP_THINKING_KEY = 'chat_deep_thinking';

function readDeepThinking(): boolean {
  try {
    return localStorage.getItem(DEEP_THINKING_KEY) === '1';
  } catch {
    return false;
  }
}

/** 用第一个问题提炼会话标题：取第一句，过长则截断 */
function deriveTitle(text: string): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '新对话';
  const firstSentence = cleaned.split(/[。！？!?\n]/)[0].trim() || cleaned;
  return firstSentence.length <= 20 ? firstSentence : `${firstSentence.slice(0, 20)}…`;
}

/** 持久化：新建会话 */
async function persistConversation(conv: Conversation, model: string) {
  try {
    await apiFetch('/api/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: conv.id, title: conv.title, model }),
    });
  } catch {
    // 落库失败不打断聊天，本地状态仍可用
  }
}

/** 持久化：写入/更新一条消息（流式回复会反复调用同一个 id 的更新） */
function persistMessage(
  conversationId: string,
  message: { id: string; role: 'user' | 'assistant'; content: string; reasoning?: string }
) {
  void apiFetch(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(message.id)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: message.role,
        content: message.content,
        ...(message.reasoning !== undefined ? { reasoning: message.reasoning } : {}),
      }),
    }
  ).catch(() => {});
}

interface ServerConversationRow {
  id: string;
  title: string;
  model: string | null;
  createdAt: string;
  updatedAt: string;
  pinned?: boolean;
  messageCount: number;
}

interface ServerConversationDetail {
  id: string;
  title: string;
  model: string | null;
  messages: {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    reasoning?: string;
    hidden?: boolean;
    timestamp: string;
  }[];
}

interface StreamPayload {
  delta?: string;
  reasoning?: string;
  error?: string;
  truncated?: boolean;
  done?: boolean;
}

function App() {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [models, setModels] = useState<Model[]>([]);
  const [selectedModel, setSelectedModel] = useState('');
  const [deepThinking, setDeepThinking] = useState<boolean>(readDeepThinking);
  // 登录态：启动时先问后端当前 cookie 是谁，再决定显示登录页还是聊天页
  const [user, setUser] = useState<User | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [loginNotice, setLoginNotice] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  /** 已经拿到完整消息列表的会话 id（新建的会话或从后端拉过的） */
  const loadedIdsRef = useRef<Set<string>>(new Set());
  /** 用户手动改过名的会话，不再被模型生成的标题覆盖 */
  const renamedIdsRef = useRef<Set<string>>(new Set());

  // 启动时确认登录态
  useEffect(() => {
    fetch('/api/auth/me')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.user) setUser(data.user as User);
      })
      .catch(() => {})
      .finally(() => setAuthChecked(true));
  }, []);

  // 任何接口返回 401 时统一回登录页（登录过期 / 在别处改了密码）
  useEffect(() => {
    const onExpired = () => {
      abortRef.current?.abort();
      abortRef.current = null;
      setIsStreaming(false);
      setUser(null);
      setConversations([]);
      setActiveConversationId(null);
      setLoginNotice('登录已失效，请重新登录');
    };
    window.addEventListener(AUTH_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(AUTH_EXPIRED_EVENT, onExpired);
  }, []);

  useEffect(() => {
    apiFetch('/api/models')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        const list: Model[] | undefined = data?.data;
        if (list?.length) {
          setModels(list);
          setSelectedModel((current) =>
            list.some((m) => m.id === current) ? current : list[0].id
          );
        }
      })
      .catch(() => {});
  }, []);

  // 登录后从 SQLite 拉取当前用户的历史会话列表（消息在点开具体会话时再加载）
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    apiFetch('/api/conversations')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return;
        const rows: ServerConversationRow[] | undefined = data?.data;
        if (!rows?.length) return;
        const fromServer: Conversation[] = rows.map((r) => ({
          id: r.id,
          title: r.title,
          messages: [],
          createdAt: new Date(r.createdAt),
          updatedAt: new Date(r.updatedAt),
          pinned: Boolean(r.pinned),
          model: r.model || undefined,
        }));
        setConversations((prev) => {
          const localOnly = prev.filter((c) => !fromServer.some((s) => s.id === c.id));
          return [...localOnly, ...fromServer];
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [user]);

  const handleLogin = useCallback((nextUser: User) => {
    setLoginNotice('');
    setUser(nextUser);
  }, []);

  const handleLogout = useCallback(async () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setIsStreaming(false);
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // 网络失败也照常回到登录页
    }
    setLoginNotice('');
    setUser(null);
    setConversations([]);
    setActiveConversationId(null);
  }, []);

  /** 修改密码：成功返回 null；失败返回后端给的错误文案。成功后需要重新登录。 */
  const handleChangePassword = useCallback(
    async (oldPassword: string, newPassword: string): Promise<string | null> => {
      try {
        const res = await fetch('/api/auth/change-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ oldPassword, newPassword }),
        });
        const data = (await res.json().catch(() => null)) as { detail?: string } | null;
        if (!res.ok) {
          return data?.detail || '修改失败，请稍后再试';
        }
      } catch {
        return '网络异常，请稍后再试';
      }
      // 改密码后后端已清掉所有旧登录态，这里直接回登录页用新密码登录
      abortRef.current?.abort();
      abortRef.current = null;
      setIsStreaming(false);
      setUser(null);
      setConversations([]);
      setActiveConversationId(null);
      setLoginNotice('密码已修改，请用新密码重新登录');
      return null;
    },
    []
  );

  /** 修改个人资料（昵称 / 头像）：成功返回 null；失败返回错误文案 */
  const handleUpdateProfile = useCallback(
    async (profile: { displayName?: string; avatar?: string }): Promise<string | null> => {
      try {
        const res = await apiFetch('/api/auth/profile', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(profile),
        });
        const data = (await res.json().catch(() => null)) as
          | { user?: User; detail?: string }
          | null;
        if (!res.ok || !data?.user) {
          return data?.detail || '保存失败，请稍后再试';
        }
        setUser(data.user);
        return null;
      } catch {
        return '网络异常，请稍后再试';
      }
    },
    []
  );

  const handleToggleSidebar = useCallback(() => {
    setSidebarOpen((v) => !v);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        setSidebarOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleNewConversation = useCallback(() => {
    abortRef.current?.abort();
    setActiveConversationId(null);
  }, []);

  /** 请求模型用第一句话生成简短标题；失败则保留本地规则标题 */
  const requestGeneratedTitle = useCallback(async (conversationId: string, firstMessage: string) => {
    try {
      const res = await apiFetch('/api/title', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: firstMessage }),
      });
      if (!res.ok) return;
      const data = (await res.json()) as { title?: string };
      const title = data.title?.trim();
      if (!title) return;
      if (renamedIdsRef.current.has(conversationId)) return;
      setConversations((prev) =>
        prev.map((conv) =>
          conv.id === conversationId && conv.messages[0]?.content === firstMessage
            ? { ...conv, title }
            : conv
        )
      );
      void apiFetch(`/api/conversations/${encodeURIComponent(conversationId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
      }).catch(() => {});
    } catch {
      // 网络失败时保留本地标题，不打扰对话
    }
  }, []);

  const handleSelectConversation = useCallback(
    async (id: string) => {
      setActiveConversationId(id);
      // 先按本地会话记录恢复模型；已加载过的会话也恢复，避免沿用上一个会话的模型
      const local = conversations.find((c) => c.id === id);
      if (local?.model && models.some((m) => m.id === local.model)) {
        setSelectedModel(local.model);
      }
      if (loadedIdsRef.current.has(id)) return;
      try {
        const res = await apiFetch(`/api/conversations/${encodeURIComponent(id)}`);
        if (!res.ok) return;
        const data = (await res.json()) as ServerConversationDetail;
        const loaded: Message[] = (data.messages || []).map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          reasoning: m.reasoning || '',
          hidden: Boolean(m.hidden),
          timestamp: new Date(m.timestamp),
        }));
        loadedIdsRef.current.add(id);
        setConversations((prev) =>
          prev.map((conv) =>
            conv.id === id
              ? { ...conv, messages: loaded, model: data.model || conv.model }
              : conv
          )
        );
        // 恢复该会话当时用的模型
        if (data.model && models.some((m) => m.id === data.model)) {
          setSelectedModel(data.model);
        }
      } catch {
        // 加载失败时保持空消息，用户可再点一次
      }
    },
    [models, conversations]
  );

  /** 用户手动切换模型：更新当前会话的模型并落库，避免重开会话又变回旧模型 */
  const handleSelectModel = useCallback(
    (model: string) => {
      setSelectedModel(model);
      const convId = activeConversationId;
      if (!convId) return;
      setConversations((prev) =>
        prev.map((c) => (c.id === convId ? { ...c, model } : c))
      );
      void apiFetch(`/api/conversations/${encodeURIComponent(convId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model }),
      }).catch(() => {});
    },
    [activeConversationId]
  );

  /** 置顶 / 取消置顶 */
  const handleTogglePinConversation = useCallback(async (id: string, pinned: boolean) => {
    setConversations((prev) => prev.map((c) => (c.id === id ? { ...c, pinned } : c)));
    try {
      await apiFetch(`/api/conversations/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pinned }),
      });
    } catch {
      // 落库失败不回滚本地状态，下次刷新以服务端为准
    }
  }, []);

  /** 重命名 */
  const handleRenameConversation = useCallback(async (id: string, title: string) => {
    const next = title.trim();
    if (!next) return;
    renamedIdsRef.current.add(id);
    setConversations((prev) => prev.map((c) => (c.id === id ? { ...c, title: next } : c)));
    try {
      await apiFetch(`/api/conversations/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: next }),
      });
    } catch {
      // 同上
    }
  }, []);

  /** 删除会话（连同消息一起删） */
  const handleDeleteConversation = useCallback(
    async (id: string) => {
      if (id === activeConversationId) {
        abortRef.current?.abort();
        abortRef.current = null;
        setIsStreaming(false);
        setActiveConversationId(null);
      }
      loadedIdsRef.current.delete(id);
      setConversations((prev) => prev.filter((c) => c.id !== id));
      try {
        await apiFetch(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' });
      } catch {
        // 同上
      }
    },
    [activeConversationId]
  );

  const activeConversation = conversations.find((c) => c.id === activeConversationId);
  const currentMessages = activeConversation?.messages || [];

  /** 把一段历史发给模型并流式写回一条新的 assistant 消息 */
  const runStream = useCallback(
    async (conversationId: string, history: Message[], model: string, thinking: boolean) => {
    setIsStreaming(true);
    const controller = new AbortController();
    abortRef.current = controller;

    const assistantId = generateId();
    let started = false;
    let acc = '';
    let reasoningAcc = '';
    let lastSavedAt = 0;

    /** 新建或更新正在流式生成的 assistant 消息（正文 + 推理过程） */
    const syncMessage = () => {
      if (!started) {
        started = true;
        const assistantMessage: Message = {
          id: assistantId,
          role: 'assistant',
          content: acc,
          reasoning: reasoningAcc,
          timestamp: new Date(),
        };
        setConversations((prev) =>
          prev.map((conv) =>
            conv.id === conversationId
              ? {
                  ...conv,
                  messages: [...conv.messages, assistantMessage],
                  updatedAt: new Date(),
                }
              : conv
          )
        );
      } else {
        setConversations((prev) =>
          prev.map((conv) =>
            conv.id === conversationId
              ? {
                  ...conv,
                  messages: conv.messages.map((m) =>
                    m.id === assistantId
                      ? { ...m, content: acc, reasoning: reasoningAcc }
                      : m
                  ),
                }
              : conv
          )
        );
      }
      // 流式过程中节流落库，刷新/崩溃也不会丢已经生成的部分
      const now = Date.now();
      if (now - lastSavedAt > 800) {
        lastSavedAt = now;
        persistMessage(conversationId, {
          id: assistantId,
          role: 'assistant',
          content: acc,
          reasoning: reasoningAcc,
        });
      }
    };

    const appendChunk = (chunk: string) => {
      acc += chunk;
      syncMessage();
    };

    const appendReasoning = (chunk: string) => {
      reasoningAcc += chunk;
      syncMessage();
    };

    try {
      const response = await apiFetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          conversation_id: conversationId,
          stream: true,
          thinking,
          messages: history.map((m) => ({
            role: m.role,
            content: m.content,
            ...(m.hidden ? { hidden: true } : {}),
          })),
        }),
        signal: controller.signal,
      });

      if (!response.ok || !response.body) {
        const detail = await response.text().catch(() => '');
        throw new Error(`请求失败 (${response.status}) ${detail.slice(0, 200)}`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let sepIndex = buffer.indexOf('\n\n');
        while (sepIndex !== -1) {
          const rawEvent = buffer.slice(0, sepIndex);
          buffer = buffer.slice(sepIndex + 2);

          for (const line of rawEvent.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const data = trimmed.slice(5).trim();
            if (!data || data === '[DONE]') continue;

            let payload: StreamPayload;
            try {
              payload = JSON.parse(data);
            } catch {
              continue;
            }

            if (payload.truncated) {
              appendChunk('\n\n（已达单条回复长度上限，已自动停止）');
            } else if (payload.error) {
              appendChunk(`${acc ? '\n\n' : ''}⚠️ ${payload.error}`);
            } else if (payload.reasoning) {
              appendReasoning(payload.reasoning);
            } else if (payload.delta) {
              appendChunk(payload.delta);
            }
          }

          sepIndex = buffer.indexOf('\n\n');
        }
      }
    } catch (error) {
      if ((error as Error).name === 'AbortError') {
        // 用户主动停止，保留已生成的内容
      } else {
        appendChunk(`${acc ? '\n\n' : ''}⚠️ ${(error as Error).message}`);
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      if (acc || reasoningAcc) {
        persistMessage(conversationId, {
          id: assistantId,
          role: 'assistant',
          content: acc,
          reasoning: reasoningAcc,
        });
      }
      setIsStreaming(false);
    }
  },
  []
  );

  const handleSendMessage = useCallback(
    async (text: string) => {
      const model = selectedModel;
      let conversationId = activeConversationId;
      const existing = conversations.find((c) => c.id === conversationId);
      let history: Message[] = existing ? existing.messages : [];

      if (!conversationId) {
        conversationId = generateId();
        const newConversation: Conversation = {
          id: conversationId,
          title: deriveTitle(text),
          messages: [],
          createdAt: new Date(),
          updatedAt: new Date(),
          model,
        };
        loadedIdsRef.current.add(conversationId);
        setConversations((prev) => [newConversation, ...prev]);
        setActiveConversationId(conversationId);
        // 先落库会话，再写消息，保证外键顺序
        await persistConversation(newConversation, model);
        void requestGeneratedTitle(conversationId, text);
      }

      const userMessage: Message = {
        id: generateId(),
        role: 'user',
        content: text,
        timestamp: new Date(),
      };
      history = [...history, userMessage];

      setConversations((prev) =>
        prev.map((conv) =>
          conv.id === conversationId
            ? {
                ...conv,
                title: conv.messages.length === 0 ? deriveTitle(text) : conv.title,
                messages: [...conv.messages, userMessage],
                updatedAt: new Date(),
              }
            : conv
        )
      );
      persistMessage(conversationId, { id: userMessage.id, role: 'user', content: text });

      await runStream(
        conversationId,
        history,
        model,
        deepThinking && Boolean(models.find((m) => m.id === model)?.reasoning)
      );
    },
    [activeConversationId, conversations, deepThinking, models, requestGeneratedTitle, runStream, selectedModel]
  );

  /** 重新生成：删掉该条回复及之后的内容，用之前的上下文重新请求 */
  const handleRegenerate = useCallback(
    async (messageId: string) => {
      if (isStreaming) return;
      const conv = conversations.find((c) => c.id === activeConversationId);
      if (!conv) return;
      const index = conv.messages.findIndex((m) => m.id === messageId);
      if (index < 0 || conv.messages[index].role !== 'assistant') return;

      const history = conv.messages.slice(0, index);
      const last = history[history.length - 1];
      if (!last || last.role !== 'user') return;

      abortRef.current?.abort();
      // 先删库里的旧回复（含之后的消息），再生成新的，避免先后顺序打架
      try {
        await apiFetch(
          `/api/conversations/${encodeURIComponent(conv.id)}/messages/${encodeURIComponent(messageId)}`,
          { method: 'DELETE' }
        );
      } catch {
        // 删库失败不阻止本地重新生成
      }
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conv.id ? { ...c, messages: history, updatedAt: new Date() } : c
        )
      );
      await runStream(
        conv.id,
        history,
        selectedModel,
        deepThinking && Boolean(models.find((m) => m.id === selectedModel)?.reasoning)
      );
    },
    [activeConversationId, conversations, deepThinking, isStreaming, models, runStream, selectedModel]
  );

  /** 编辑用户消息：改内容后删掉这条之后的全部回复，按新内容重新生成 */
  const handleEditMessage = useCallback(
    async (messageId: string, content: string) => {
      if (isStreaming) return;
      const conv = conversations.find((c) => c.id === activeConversationId);
      if (!conv) return;
      const index = conv.messages.findIndex((m) => m.id === messageId);
      if (index < 0 || conv.messages[index].role !== 'user') return;
      const text = content.trim();
      if (!text) return;

      const edited: Message = { ...conv.messages[index], content: text };
      const history = [...conv.messages.slice(0, index), edited];

      abortRef.current?.abort();
      // 删掉被编辑消息之后的旧回复（含后续多轮），再写入新内容，最后重新生成
      const next = conv.messages[index + 1];
      if (next) {
        try {
          await apiFetch(
            `/api/conversations/${encodeURIComponent(conv.id)}/messages/${encodeURIComponent(next.id)}`,
            { method: 'DELETE' }
          );
        } catch {
          // 删库失败不阻止本地重新生成
        }
      }
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conv.id ? { ...c, messages: history, updatedAt: new Date() } : c
        )
      );
      persistMessage(conv.id, { id: edited.id, role: 'user', content: text });
      await runStream(
        conv.id,
        history,
        selectedModel,
        deepThinking && Boolean(models.find((m) => m.id === selectedModel)?.reasoning)
      );
    },
    [activeConversationId, conversations, deepThinking, isStreaming, models, runStream, selectedModel]
  );

  const handleStopGeneration = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setIsStreaming(false);
  }, []);

  /** 删除单条消息（只删这一条，其他消息保持不变） */
  const handleDeleteMessage = useCallback(
    async (messageId: string) => {
      if (isStreaming) return;
      const conv = conversations.find((c) => c.id === activeConversationId);
      if (!conv || !conv.messages.some((m) => m.id === messageId)) return;
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conv.id
            ? { ...c, messages: c.messages.filter((m) => m.id !== messageId) }
            : c
        )
      );
      try {
        await apiFetch(
          `/api/conversations/${encodeURIComponent(conv.id)}/messages/${encodeURIComponent(messageId)}?single=1`,
          { method: 'DELETE' }
        );
      } catch {
        // 删除失败时不回滚本地状态，下次刷新以服务端为准
      }
    },
    [activeConversationId, conversations, isStreaming]
  );

  /** 分流：把当前会话按指定方式复制/总结到新会话，并切过去（新会话用 GLM）；失败返回错误文案 */
  const handleForkConversation = useCallback(
    async (sourceId: string, mode: 'prompts' | 'summary'): Promise<string | null> => {
      try {
        const res = await apiFetch(
          `/api/conversations/${encodeURIComponent(sourceId)}/fork`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode }),
          }
        );
        const data = (await res.json().catch(() => null)) as
          | (ServerConversationDetail & {
              createdAt?: string;
              updatedAt?: string;
              detail?: string;
            })
          | null;
        if (!res.ok || !data || !Array.isArray(data.messages)) {
          return data?.detail || '分流失败，请稍后再试';
        }
        const forked: Conversation = {
          id: data.id,
          title: data.title,
          model: data.model || undefined,
          messages: data.messages.map((m) => ({
            id: m.id,
            role: m.role,
            content: m.content,
            reasoning: m.reasoning || '',
            hidden: Boolean(m.hidden),
            timestamp: new Date(m.timestamp),
          })),
          createdAt: data.createdAt ? new Date(data.createdAt) : new Date(),
          updatedAt: data.updatedAt ? new Date(data.updatedAt) : new Date(),
          pinned: false,
        };
        abortRef.current?.abort();
        abortRef.current = null;
        setIsStreaming(false);
        loadedIdsRef.current.add(forked.id);
        renamedIdsRef.current.add(forked.id);
        setConversations((prev) => [forked, ...prev]);
        setActiveConversationId(forked.id);
        // 分流后的新会话统一用 GLM
        if (data.model && models.some((m) => m.id === data.model)) {
          setSelectedModel(data.model);
        }
        return null;
      } catch {
        return '网络异常，请稍后再试';
      }
    },
    [models]
  );

  /** 深度思考开关（记住偏好；切换到不支持推理的模型时自动不生效） */
  const handleToggleDeepThinking = useCallback(() => {
    setDeepThinking((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(DEEP_THINKING_KEY, next ? '1' : '0');
      } catch {
        // 隐私模式等不可写场景忽略
      }
      return next;
    });
  }, []);

  if (!authChecked) {
    return <div className="h-full w-full bg-app-bg" />;
  }

  if (!user) {
    return <LoginPage onLogin={handleLogin} notice={loginNotice} />;
  }

  return (
    <div className="flex h-full w-full bg-app-bg">
      {sidebarOpen && (
        <Sidebar
          conversations={conversations}
          activeConversationId={activeConversationId}
          onNewConversation={handleNewConversation}
          onSelectConversation={handleSelectConversation}
          onTogglePinConversation={handleTogglePinConversation}
          onRenameConversation={handleRenameConversation}
          onDeleteConversation={handleDeleteConversation}
          onForkConversation={handleForkConversation}
          user={user}
          onChangePassword={handleChangePassword}
          onUpdateProfile={handleUpdateProfile}
          onLogout={handleLogout}
        />
      )}
      <ChatArea
        messages={currentMessages}
        isStreaming={isStreaming}
        onSendMessage={handleSendMessage}
        onRegenerate={handleRegenerate}
        onEditMessage={handleEditMessage}
        onDeleteMessage={handleDeleteMessage}
        onStopGeneration={handleStopGeneration}
        onToggleSidebar={handleToggleSidebar}
        models={models}
        selectedModel={selectedModel}
        onSelectModel={handleSelectModel}
        deepThinking={deepThinking}
        onToggleDeepThinking={handleToggleDeepThinking}
        showReasoning={
          deepThinking && Boolean(models.find((m) => m.id === selectedModel)?.reasoning)
        }
      />
    </div>
  );
}

export default App;
