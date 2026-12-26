import { ArrowUp, Brain, Plus, Square } from 'lucide-react';
import { useState, useRef, useEffect } from 'react';
import type { KeyboardEvent } from 'react';
import type { Model } from '../types';
import ModelPicker from './ModelPicker';

interface InputAreaProps {
  onSend: (message: string) => void;
  isStreaming?: boolean;
  onStopGeneration?: () => void;
  models: Model[];
  selectedModel: string;
  onSelectModel: (id: string) => void;
  deepThinking: boolean;
  onToggleDeepThinking: () => void;
  /** 对话进行中时铺满主区；新对话空态沿用较短的宽度 */
  wide?: boolean;
}

export default function InputArea({
  onSend,
  isStreaming,
  onStopGeneration,
  models,
  selectedModel,
  onSelectModel,
  deepThinking,
  onToggleDeepThinking,
  wide = true,
}: InputAreaProps) {
  const [input, setInput] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (el) {
      el.style.height = 'auto';
      el.style.height = Math.min(el.scrollHeight, 200) + 'px';
    }
  }, [input]);

  const handleSend = () => {
    if (input.trim() && !isStreaming) {
      onSend(input.trim());
      setInput('');
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      handleSend();
    }
  };

  const canSend = input.trim().length > 0;
  const supportsReasoning = Boolean(models.find((m) => m.id === selectedModel)?.reasoning);
  const thinkingActive = supportsReasoning && deepThinking;

  return (
    <div
      className={`mx-auto w-full pb-3 pt-1 ${
        wide ? 'max-w-[1100px] px-8' : 'max-w-3xl px-4'
      }`}
    >
      <div className="rounded-[26px] border border-black/10 bg-white shadow-[0_2px_12px_rgba(0,0,0,0.05)] transition-shadow focus-within:shadow-[0_4px_20px_rgba(0,0,0,0.09)]">
        <textarea
          ref={textareaRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="询问任何问题"
          rows={1}
          className="block w-full resize-none bg-transparent px-5 pt-3.5 text-[16px] leading-7 text-text-primary placeholder-text-tertiary focus:outline-none"
          style={{ minHeight: '54px' }}
        />

        <div className="flex items-center justify-between gap-2 px-3 pb-2.5 pt-1">
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              className="rounded-full p-2 text-text-secondary transition-colors hover:bg-sidebar-hover hover:text-text-primary"
              title="添加附件"
            >
              <Plus size={19} strokeWidth={1.8} />
            </button>

            <ModelPicker
              models={models}
              selectedModel={selectedModel}
              onSelect={onSelectModel}
              variant="composer"
            />

            <button
              type="button"
              onClick={onToggleDeepThinking}
              disabled={!supportsReasoning}
              aria-pressed={thinkingActive}
              aria-label="深度思考"
              title={
                supportsReasoning
                  ? thinkingActive
                    ? '深度思考已开启，点击关闭（不再显示推理过程）'
                    : '开启深度思考，查看模型的推理过程'
                  : '当前模型不支持深度思考'
              }
              className={`ml-0.5 flex items-center gap-1 rounded-full border px-2.5 py-1.5 text-[14px] transition-colors ${
                !supportsReasoning
                  ? 'cursor-not-allowed border-transparent text-text-tertiary/45'
                  : thinkingActive
                    ? 'border-[#10a37f]/25 bg-[#eaf6f2] text-[#0e8a6b] hover:bg-[#e0f1ec]'
                    : 'border-transparent text-text-secondary hover:bg-sidebar-hover hover:text-text-primary'
              }`}
            >
              <Brain size={16} strokeWidth={1.8} />
              <span>深度思考</span>
            </button>
          </div>

          {isStreaming ? (
            <button
              type="button"
              onClick={onStopGeneration}
              className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-[#0d0d0d] text-white transition-colors hover:bg-[#2f2f2f]"
              title="停止"
            >
              <Square size={11} fill="currentColor" />
            </button>
          ) : (
            <button
              type="button"
              onClick={handleSend}
              disabled={!canSend}
              className={`flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full transition-colors ${
                canSend
                  ? 'bg-[#0d0d0d] text-white hover:bg-[#2f2f2f]'
                  : 'cursor-not-allowed bg-[#e5e5e5] text-white'
              }`}
              title="发送"
            >
              <ArrowUp size={18} strokeWidth={2.2} />
            </button>
          )}
        </div>
      </div>

      <p className="mt-2 text-center text-[13px] leading-5 text-text-tertiary">
        AI 也可能会犯错，请核查重要信息。
      </p>
    </div>
  );
}
