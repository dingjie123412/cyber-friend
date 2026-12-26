import { Brain, ChevronDown, Copy, Check, ThumbsUp, ThumbsDown, RefreshCw, Sparkles, PenLine, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import type { ReactNode, KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { Message } from '../types';

const markdownPlugins = [remarkGfm, remarkBreaks];

const markdownComponents = {
  table: ({ children }: { children?: ReactNode }) => (
    <div className="md-table-wrap">
      <table>{children}</table>
    </div>
  ),
};

interface MessageBubbleProps {
  message: Message;
  onRegenerate?: (id: string) => void;
  onEditMessage?: (id: string, content: string) => void;
  onDeleteMessage?: (id: string) => void;
  disabled?: boolean;
  isRegenerating?: boolean;
  /** 是否展示深度思考过程（由全局开关 + 当前模型能力决定） */
  showReasoning?: boolean;
  /** 是否正在流式生成中 */
  isLive?: boolean;
}

export default function MessageBubble({
  message,
  onRegenerate,
  onEditMessage,
  onDeleteMessage,
  disabled = false,
  isRegenerating = false,
  showReasoning = false,
  isLive = false,
}: MessageBubbleProps) {
  const [copied, setCopied] = useState(false);
  const [liked, setLiked] = useState<'up' | 'down' | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [reasoningOpen, setReasoningOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const wasReasoningOnly = useRef(false);
  const editRef = useRef<HTMLTextAreaElement>(null);

  const isUser = message.role === 'user';
  const hasReasoning = Boolean(message.reasoning?.trim());

  // 推理流式输出时自动展开；等正文开始出现时再自动收起，之后由用户手动控制
  useEffect(() => {
    if (!hasReasoning) {
      setReasoningOpen(false);
      return;
    }
    if (isLive && !message.content) {
      wasReasoningOnly.current = true;
      setReasoningOpen(true);
    } else if (wasReasoningOnly.current && message.content) {
      wasReasoningOnly.current = false;
      setReasoningOpen(false);
    }
  }, [hasReasoning, isLive, message.content]);

  // 进入编辑：聚焦并把光标放到末尾
  useEffect(() => {
    if (!isEditing) return;
    const ta = editRef.current;
    if (!ta) return;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }, [isEditing]);

  // 编辑框随内容自动撑高
  useEffect(() => {
    if (!isEditing) return;
    const ta = editRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight}px`;
  }, [isEditing, draft]);

  const handleCopy = async () => {
    const text = message.content;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        throw new Error('clipboard unavailable');
      }
    } catch {
      // 非安全上下文或权限被拒时降级到 execCommand
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      } catch {
        return;
      }
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const startEdit = () => {
    if (disabled || !onEditMessage) return;
    setDraft(message.content);
    setIsEditing(true);
  };

  const cancelEdit = () => {
    setIsEditing(false);
    setDraft('');
  };

  const submitEdit = () => {
    const next = draft.trim();
    if (!next) return;
    setIsEditing(false);
    if (next !== message.content.trim()) {
      onEditMessage?.(message.id, next);
    }
  };

  // 生成中自动收起“删除确认”，避免状态残留
  useEffect(() => {
    if (disabled) setConfirmDelete(false);
  }, [disabled]);

  const handleEditKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submitEdit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancelEdit();
    }
  };

  const deleteConfirmRow = (
    <div className="flex items-center gap-1.5 py-0.5 text-[13px] text-text-secondary">
      <span className="whitespace-nowrap">删除这条消息？</span>
      <button
        type="button"
        onClick={() => {
          setConfirmDelete(false);
          onDeleteMessage?.(message.id);
        }}
        className="rounded-md bg-[#e5484d] px-2 py-0.5 text-[12.5px] text-white transition-colors hover:bg-[#d43b40]"
      >
        删除
      </button>
      <button
        type="button"
        onClick={() => setConfirmDelete(false)}
        className="rounded-md px-2 py-0.5 text-[12.5px] text-text-secondary transition-colors hover:bg-sidebar-hover hover:text-text-primary"
      >
        取消
      </button>
    </div>
  );

  if (isUser) {
    if (isEditing) {
      const canSubmit = draft.trim().length > 0;
      return (
        <div className="flex justify-end px-2 py-3">
          <div className="w-full max-w-[75%]">
            <textarea
              ref={editRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleEditKeyDown}
              rows={1}
              aria-label="编辑消息"
              className="block max-h-[45vh] w-full resize-none overflow-y-auto rounded-3xl bg-input-bg px-4 py-2.5 text-[16px] leading-[1.7] text-text-primary outline-none ring-1 ring-black/10 focus:ring-black/20"
            />
            <div className="mt-1.5 flex justify-end gap-2 pr-1">
              <button
                type="button"
                onClick={cancelEdit}
                className="rounded-full px-4 py-1.5 text-[14px] text-text-secondary transition-colors hover:bg-sidebar-hover hover:text-text-primary"
              >
                取消
              </button>
              <button
                type="button"
                onClick={submitEdit}
                disabled={!canSubmit}
                className={`rounded-full px-4 py-1.5 text-[14px] transition-colors ${
                  canSubmit
                    ? 'bg-[#0d0d0d] text-white hover:bg-[#2f2f2f]'
                    : 'cursor-not-allowed bg-[#ececec] text-text-tertiary'
                }`}
              >
                发送
              </button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="group flex flex-col items-end px-2 py-3">
        <div className="message-content max-w-[75%] whitespace-pre-wrap rounded-3xl bg-input-bg px-4 py-2.5 text-[16px] leading-[1.7] text-text-primary">
          {message.content}
        </div>

        {/* 气泡右下方的操作：复制 / 编辑 / 删除（悬停或聚焦时显示） */}
        <div
          className={`mt-1 flex items-center gap-0.5 pr-1 transition-opacity ${
            confirmDelete
              ? 'opacity-100'
              : 'opacity-0 focus-within:opacity-100 group-hover:opacity-100'
          }`}
        >
          {confirmDelete ? (
            deleteConfirmRow
          ) : (
            <>
              <button
                type="button"
                onClick={handleCopy}
                className={`rounded-lg p-1.5 transition-colors hover:bg-sidebar-hover ${
                  copied ? 'text-brand-green' : 'text-text-tertiary hover:text-text-secondary'
                }`}
                title={copied ? '已复制' : '复制'}
                aria-label="复制"
              >
                {copied ? <Check size={16} /> : <Copy size={16} />}
              </button>
              {onEditMessage && (
                <button
                  type="button"
                  onClick={startEdit}
                  disabled={disabled}
                  className={`rounded-lg p-1.5 transition-colors ${
                    disabled
                      ? 'cursor-not-allowed text-text-tertiary/40'
                      : 'text-text-tertiary hover:bg-sidebar-hover hover:text-text-secondary'
                  }`}
                  title={disabled ? '回复生成中，稍后再编辑' : '编辑'}
                  aria-label="编辑"
                >
                  <PenLine size={16} />
                </button>
              )}
              {onDeleteMessage && (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  disabled={disabled}
                  className={`rounded-lg p-1.5 transition-colors ${
                    disabled
                      ? 'cursor-not-allowed text-text-tertiary/40'
                      : 'text-text-tertiary hover:bg-sidebar-hover hover:text-[#e5484d]'
                  }`}
                  title={disabled ? '回复生成中，稍后再删除' : '删除'}
                  aria-label="删除消息"
                >
                  <Trash2 size={16} />
                </button>
              )}
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex gap-3 px-2 py-3">
      <div className="mt-0.5 flex h-5 w-5 flex-shrink-0 items-center justify-center">
        <Sparkles size={18} strokeWidth={2} className="text-text-primary" />
      </div>

      <div className="min-w-0 flex-1">
        {showReasoning && hasReasoning && (
          <div className="mb-2">
            <button
              type="button"
              onClick={() => setReasoningOpen((o) => !o)}
              aria-expanded={reasoningOpen}
              className="flex items-center gap-1.5 rounded-lg py-0.5 pr-1.5 text-[13px] text-text-tertiary transition-colors hover:text-text-secondary"
            >
              <Brain size={14} strokeWidth={1.8} />
              <span>{isLive && !message.content ? '正在深度思考…' : '深度思考'}</span>
              <ChevronDown
                size={14}
                className={`transition-transform ${reasoningOpen ? 'rotate-180' : ''}`}
              />
            </button>
            {reasoningOpen && (
              <div className="chat-scroll mt-1.5 max-h-[260px] overflow-y-auto whitespace-pre-wrap border-l-2 border-black/[0.08] pl-3 text-[13.5px] leading-[1.7] text-text-secondary">
                {message.reasoning}
              </div>
            )}
          </div>
        )}

        <div className="message-content text-[16px] leading-[1.75] text-text-primary">
          <ReactMarkdown remarkPlugins={markdownPlugins} components={markdownComponents}>
            {message.content}
          </ReactMarkdown>
        </div>

        {message.content.trim().length > 0 && (
        <div className="-ml-2 mt-1.5 flex items-center gap-0.5">
          {confirmDelete ? (
            deleteConfirmRow
          ) : (
            <>
          <button
            type="button"
            onClick={handleCopy}
            className={`rounded-lg p-1.5 transition-colors hover:bg-sidebar-hover ${
              copied ? 'text-brand-green' : 'text-text-tertiary hover:text-text-secondary'
            }`}
            title={copied ? '已复制' : '复制'}
          >
            {copied ? <Check size={16} /> : <Copy size={16} />}
          </button>
          <button
            type="button"
            onClick={() => setLiked(liked === 'up' ? null : 'up')}
            className={`rounded-lg p-1.5 transition-colors hover:bg-sidebar-hover ${
              liked === 'up' ? 'text-brand-green' : 'text-text-tertiary hover:text-text-secondary'
            }`}
            title="好"
          >
            <ThumbsUp size={16} />
          </button>
          <button
            type="button"
            onClick={() => setLiked(liked === 'down' ? null : 'down')}
            className={`rounded-lg p-1.5 transition-colors hover:bg-sidebar-hover ${
              liked === 'down' ? 'text-brand-green' : 'text-text-tertiary hover:text-text-secondary'
            }`}
            title="不好"
          >
            <ThumbsDown size={16} />
          </button>
          <button
            type="button"
            onClick={() => onRegenerate?.(message.id)}
            disabled={disabled || !onRegenerate}
            className={`rounded-lg p-1.5 transition-colors hover:bg-sidebar-hover ${
              disabled
                ? 'cursor-not-allowed text-text-tertiary/40'
                : 'text-text-tertiary hover:text-text-secondary'
            }`}
            title="重新生成"
          >
            <RefreshCw size={16} className={isRegenerating ? 'animate-spin' : ''} />
          </button>
          {onDeleteMessage && (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              disabled={disabled}
              className={`rounded-lg p-1.5 transition-colors ${
                disabled
                  ? 'cursor-not-allowed text-text-tertiary/40'
                  : 'text-text-tertiary hover:bg-sidebar-hover hover:text-[#e5484d]'
              }`}
              title={disabled ? '回复生成中，稍后再删除' : '删除'}
              aria-label="删除消息"
            >
              <Trash2 size={16} />
            </button>
          )}
            </>
          )}
        </div>
        )}
      </div>
    </div>
  );
}
