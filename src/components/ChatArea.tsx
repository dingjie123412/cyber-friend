import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Message, Model } from '../types';
import MessageBubble from './MessageBubble';
import InputArea from './InputArea';
import ModelPicker from './ModelPicker';
import OutlinePanel from './OutlinePanel';
import { PanelLeft, Sparkles } from 'lucide-react';

interface ChatAreaProps {
  messages: Message[];
  isStreaming: boolean;
  onSendMessage: (text: string) => void;
  onRegenerate: (messageId: string) => void;
  onEditMessage: (messageId: string, content: string) => void;
  onDeleteMessage: (messageId: string) => void;
  onStopGeneration: () => void;
  onToggleSidebar: () => void;
  models: Model[];
  selectedModel: string;
  onSelectModel: (id: string) => void;
  deepThinking: boolean;
  onToggleDeepThinking: () => void;
  showReasoning: boolean;
}

/** 滚动定位时判定"当前轮"的参考线（距滚动容器顶部多少 px） */
const SPY_OFFSET = 120;

function SidebarToggle({ onClick }: { onClick: () => void }) {
  return (
    <div className="relative group">
      <button
        type="button"
        onClick={onClick}
        aria-label="显示/隐藏侧边栏"
        className="rounded-lg p-2 text-text-secondary transition-colors hover:bg-sidebar-hover hover:text-text-primary"
      >
        <PanelLeft size={18} strokeWidth={1.8} />
      </button>
      <div className="pointer-events-none absolute left-0 top-full z-30 mt-1 hidden whitespace-nowrap rounded-full bg-[#1f1f1f] px-3 py-1.5 text-[13px] text-white shadow-lg group-hover:flex items-center gap-2">
        显示/隐藏侧边栏
        <kbd className="rounded bg-white/20 px-1.5 py-0.5 font-sans text-[11px]">Ctrl+Shift+S</kbd>
      </div>
    </div>
  );
}

export default function ChatArea({
  messages,
  isStreaming,
  onSendMessage,
  onRegenerate,
  onEditMessage,
  onDeleteMessage,
  onStopGeneration,
  onToggleSidebar,
  models,
  selectedModel,
  onSelectModel,
  deepThinking,
  onToggleDeepThinking,
  showReasoning,
}: ChatAreaProps) {
  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const msgRefs = useRef(new Map<string, HTMLDivElement>());
  /** 点击目录后短暂锁定滚动监听，避免平滑滚动途中高亮乱跳 */
  const spyLockUntilRef = useRef(0);
  const [activeOutlineId, setActiveOutlineId] = useState<string | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isStreaming]);

  // 分流带入的前文记忆只发给模型，界面上不显示
  const visibleMessages = useMemo(() => messages.filter((m) => !m.hidden), [messages]);
  const memoryCount = messages.length - visibleMessages.length;
  const userMessages = useMemo(
    () => visibleMessages.filter((m) => m.role === 'user'),
    [visibleMessages]
  );
  const outlineKey = userMessages.map((m) => m.id).join('|');
  const showOutline = userMessages.length >= 2;

  // 滚动监听：高亮当前看到的那一轮提问
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const ids = outlineKey ? outlineKey.split('|') : [];

    const update = () => {
      if (Date.now() < spyLockUntilRef.current) return;
      if (ids.length === 0) {
        setActiveOutlineId(null);
        return;
      }
      const scrollerTop = scroller.getBoundingClientRect().top;
      let current = ids[0];
      for (const id of ids) {
        const node = msgRefs.current.get(id);
        if (!node) continue;
        if (node.getBoundingClientRect().top - scrollerTop <= SPY_OFFSET) {
          current = id;
        } else {
          break;
        }
      }
      if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 24) {
        current = ids[ids.length - 1];
      }
      setActiveOutlineId((prev) => (prev === current ? prev : current));
    };

    update();
    scroller.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      scroller.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [outlineKey, isStreaming]);

  const handleJumpToMessage = useCallback((messageId: string) => {
    const scroller = scrollRef.current;
    const node = msgRefs.current.get(messageId);
    if (!scroller || !node) return;
    spyLockUntilRef.current = Date.now() + 800;
    setActiveOutlineId(messageId);
    const top =
      node.getBoundingClientRect().top -
      scroller.getBoundingClientRect().top +
      scroller.scrollTop -
      16;
    scroller.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  }, []);

  const isEmpty = visibleMessages.length === 0;

  const inputArea = (
    <InputArea
      onSend={onSendMessage}
      isStreaming={isStreaming}
      onStopGeneration={onStopGeneration}
      models={models}
      selectedModel={selectedModel}
      onSelectModel={onSelectModel}
      deepThinking={deepThinking}
      onToggleDeepThinking={onToggleDeepThinking}
      wide={!isEmpty}
    />
  );

  return (
    <main className="flex h-full min-w-0 flex-1 flex-col bg-app-bg">
      <header className="flex h-14 flex-shrink-0 items-center gap-0.5 px-3">
        <SidebarToggle onClick={onToggleSidebar} />
        <ModelPicker
          models={models}
          selectedModel={selectedModel}
          onSelect={onSelectModel}
          variant="header"
        />
      </header>

      {isEmpty ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center pb-14">
          <h1 className="mb-7 select-none text-center text-[32px] font-normal leading-tight tracking-normal text-text-primary">
            赛博朋友
          </h1>
          {memoryCount > 0 && (
            <div className="mb-3 flex items-center gap-1.5 rounded-full bg-[#eef7f2] px-3 py-1.5 text-[13px] text-[#0f6b5c]">
              <Sparkles size={14} />
              已带入前文记忆（界面上不显示），直接继续提问即可
            </div>
          )}
          <div className="w-full">{inputArea}</div>
        </div>
      ) : (
        <>
          <div className="relative flex min-h-0 flex-1">
            <div
              ref={scrollRef}
              className="chat-scroll min-w-0 flex-1 overflow-y-auto pr-8"
            >
              <div className="mx-auto w-full max-w-[1100px] px-8 pb-8 pt-1">
                {visibleMessages.map((msg, index) => (
                  <div
                    key={msg.id}
                    ref={(node) => {
                      if (node) msgRefs.current.set(msg.id, node);
                      else msgRefs.current.delete(msg.id);
                    }}
                  >
                    <MessageBubble
                      message={msg}
                      onRegenerate={onRegenerate}
                      onEditMessage={onEditMessage}
                      onDeleteMessage={onDeleteMessage}
                      disabled={isStreaming}
                      isRegenerating={
                        isStreaming &&
                        index === visibleMessages.length - 1 &&
                        msg.role === 'assistant'
                      }
                      showReasoning={showReasoning}
                      isLive={isStreaming && index === visibleMessages.length - 1}
                    />
                  </div>
                ))}
                {isStreaming &&
                  visibleMessages[visibleMessages.length - 1]?.role !== 'assistant' && (
                  <div className="flex gap-3 px-2 py-3">
                    <div className="mt-0.5 h-5 w-5 flex-shrink-0" />
                    <div className="flex items-center gap-1 pt-1.5">
                      <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-text-tertiary" style={{ animationDelay: '0ms' }} />
                      <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-text-tertiary" style={{ animationDelay: '150ms' }} />
                      <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-text-tertiary" style={{ animationDelay: '300ms' }} />
                    </div>
                  </div>
                )}
                <div ref={bottomRef} />
              </div>
            </div>

            {showOutline && (
              <OutlinePanel
                messages={visibleMessages}
                activeId={activeOutlineId}
                onJump={handleJumpToMessage}
              />
            )}
          </div>

          <div className="flex flex-shrink-0">
            <div className="min-w-0 flex-1">{inputArea}</div>
            {/* 与右侧目录收起态等宽的占位，让输入框和消息列左右对齐 */}
            {showOutline && <div aria-hidden className="w-10 flex-shrink-0" />}
          </div>
        </>
      )}
    </main>
  );
}
