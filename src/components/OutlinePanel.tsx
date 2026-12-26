import { useEffect, useRef, useState } from 'react';
import type { Message } from '../types';

interface OutlinePanelProps {
  messages: Message[];
  activeId: string | null;
  onJump: (messageId: string) => void;
}

const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();

/** 收起时刻度线最多显示的条数，超过后不再变长，悬停展开仍可看到全部 */
const MAX_TICKS = 20;

/**
 * 右侧对话目录：
 * - 收起态：在右侧边中间竖排小横线（当前轮为较长的深色横线），随轮次向上下两侧延展，
 *   最多 20 条；超过 20 轮后按比例归并刻度，当前轮仍高亮在对应位置
 * - 悬停展开：右侧居中浮层卡片，最高约 10 条的高度（再长就用滚轮在卡片内滚动），
 *   以浮层形式盖在内容上方，不挤压页面宽度
 */
export default function OutlinePanel({ messages, activeId, onJump }: OutlinePanelProps) {
  const [open, setOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const items = messages
    .filter((m) => m.role === 'user')
    .map((m) => ({ id: m.id, text: normalize(m.content) }));

  // 展开时，当前项不在可视区就自动滚进目录的可见范围（只滚目录）
  useEffect(() => {
    if (!open || !activeId || !listRef.current) return;
    const list = listRef.current;
    const el = list.querySelector<HTMLElement>(`[data-outline-id="${activeId}"]`);
    if (!el) return;
    const top = el.offsetTop;
    const bottom = top + el.offsetHeight;
    if (top < list.scrollTop) {
      list.scrollTo({ top: top - 6, behavior: 'smooth' });
    } else if (bottom > list.scrollTop + list.clientHeight) {
      list.scrollTo({ top: bottom - list.clientHeight + 6, behavior: 'smooth' });
    }
  }, [open, activeId]);

  if (items.length === 0) return null;

  // 收起态刻度：不超过 20 条时一轮一条；超过时归并成 20 条，高亮落在当前轮所在的那条
  const activeIndex = items.findIndex((item) => item.id === activeId);
  const tickCount = Math.min(items.length, MAX_TICKS);
  const activeTick =
    items.length <= MAX_TICKS
      ? activeIndex
      : activeIndex < 0
        ? -1
        : Math.min(MAX_TICKS - 1, Math.floor((activeIndex * MAX_TICKS) / items.length));
  const ticks = Array.from({ length: tickCount }, (_, index) => ({
    key: items.length <= MAX_TICKS ? items[index].id : `bucket-${index}`,
    active: index === activeTick,
  }));

  return (
    <aside
      className="absolute bottom-0 right-[10px] top-0 z-20 w-10"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      {/* 收起态：右侧边中间的一列刻度线，随轮次向两边延展 */}
      <div
        aria-hidden
        className="flex h-full cursor-default flex-col items-end justify-center gap-[9px] overflow-hidden pr-2"
      >
        {ticks.map((tick) => (
          <span
            key={tick.key}
            className={`flex-shrink-0 rounded-full transition-colors ${
              tick.active ? 'h-[2.5px] w-5 bg-text-primary' : 'h-[2px] w-3 bg-black/25'
            }`}
          />
        ))}
      </div>

      {/* 展开态：浮层卡片，不占页面布局 */}
      <nav
        aria-label="对话历史导航"
        className={`absolute right-2 top-1/2 flex max-h-[312px] w-[228px] -translate-y-1/2 flex-col overflow-hidden rounded-[20px] border border-black/[0.06] bg-white shadow-[0_4px_24px_rgba(0,0,0,0.12)] transition-all duration-150 ${
          open ? 'visible translate-x-0 opacity-100' : 'invisible translate-x-2 opacity-0'
        }`}
      >
        <div
          ref={listRef}
          className="outline-scroll relative min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5"
        >
          {items.map((item) => {
            const active = item.id === activeId;
            return (
              <button
                key={item.id}
                type="button"
                data-outline-id={item.id}
                onClick={() => onJump(item.id)}
                title={item.text}
                className={`flex w-full items-center justify-end gap-2 rounded-lg px-2 py-[5px] text-[13px] leading-5 transition-colors ${
                  active
                    ? 'text-text-primary'
                    : 'text-[#a3a3a3] hover:bg-black/[0.03] hover:text-text-secondary'
                }`}
              >
                <span className={`min-w-0 truncate text-left ${active ? 'font-semibold' : ''}`}>
                  {item.text}
                </span>
                <span
                  className={`flex-shrink-0 rounded-full ${
                    active ? 'h-[2px] w-4 bg-text-primary' : 'h-[1.5px] w-2 bg-black/20'
                  }`}
                />
              </button>
            );
          })}
        </div>
      </nav>
    </aside>
  );
}
