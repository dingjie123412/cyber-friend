import { Check, ChevronDown } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Model } from '../types';

interface ModelPickerProps {
  models: Model[];
  selectedModel: string;
  onSelect: (id: string) => void;
  variant?: 'header' | 'composer';
}

const fmt = (n: number) => (n < 1 ? n.toFixed(2) : String(n));

/** 下拉框固定显示 6 个模型的长度，超出的用滚轮滑动 */
const VISIBLE_COUNT = 6;

export default function ModelPicker({
  models,
  selectedModel,
  onSelect,
  variant = 'composer',
}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const isHeader = variant === 'header';
  // 顶部保留官方价格小字；输入框下方的选择器不展示价格，避免每一项过高、下拉太长
  const showPrice = isHeader;
  const itemHeight = showPrice ? 52 : 36;

  const current = models.find((m) => m.id === selectedModel) ?? models[0];
  // 下拉框里按官方价格从高到低排（先比输入价、再比输出价）；没有价格信息的排在最后
  const sortedModels = [...models].sort((a, b) => {
    const pa = a.price;
    const pb = b.price;
    if (!pa && !pb) return 0;
    if (!pa) return 1;
    if (!pb) return -1;
    return pb.input - pa.input || pb.output - pa.output;
  });

  useEffect(() => {
    if (!open) return;
    const handleMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  // 打开时把当前选中的模型滚到可见范围内（固定 6 行，超出部分靠滚动）
  useEffect(() => {
    const list = listRef.current;
    if (!open || !list) return;
    const idx = sortedModels.findIndex((m) => m.id === selectedModel);
    if (idx < 0) return;
    const maxScroll = Math.max(0, sortedModels.length * itemHeight - itemHeight * VISIBLE_COUNT);
    const target =
      idx < VISIBLE_COUNT ? 0 : Math.min(maxScroll, (idx - VISIBLE_COUNT + 1) * itemHeight);
    list.scrollTop = target;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, selectedModel, itemHeight]);

  if (!current) return null;

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        title="模型配置"
        className={
          isHeader
            ? 'flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[16px] font-medium text-text-primary hover:bg-sidebar-hover transition-colors'
            : 'flex items-center gap-1 rounded-lg px-2 py-1.5 text-[14px] text-text-secondary hover:bg-sidebar-hover hover:text-text-primary transition-colors'
        }
      >
        <span>{current.name}</span>
        <ChevronDown size={isHeader ? 17 : 15} className="text-text-tertiary" />
      </button>

      {open && (
        <div
          className={`absolute left-0 z-50 w-64 rounded-2xl border border-black/5 bg-white p-1.5 shadow-[0_8px_30px_rgba(0,0,0,0.12)] ${
            isHeader ? 'top-full mt-1' : 'bottom-full mb-2'
          }`}
        >
          <div className="px-2.5 py-1.5 text-[13px] text-text-tertiary">选择模型</div>
          <div
            ref={listRef}
            style={{ maxHeight: itemHeight * VISIBLE_COUNT }}
            className="overflow-y-auto overscroll-contain [scrollbar-width:thin] [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-black/15 [&::-webkit-scrollbar-track]:bg-transparent"
          >
            {sortedModels.map((model) => {
              const active = model.id === selectedModel;
              return (
                <button
                  key={model.id}
                  type="button"
                  style={{ height: itemHeight }}
                  onClick={() => {
                    onSelect(model.id);
                    setOpen(false);
                  }}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 text-left transition-colors hover:bg-sidebar-hover"
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate text-[15px] leading-6 text-text-primary">
                      {model.name}
                    </span>
                    {showPrice && model.price && (
                      <span className="truncate text-[12px] leading-4 text-text-tertiary">
                        ${fmt(model.price.input)}/${fmt(model.price.output)} 每百万
                        {model.price.note ? ` · ${model.price.note}` : ''}
                      </span>
                    )}
                  </span>
                  {active && <Check size={16} className="flex-shrink-0 text-text-primary" />}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
