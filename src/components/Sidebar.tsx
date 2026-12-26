import { Search, SquarePen, X, MoreHorizontal, Pin, PinOff, Pencil, Trash2, KeyRound, LogOut, Camera, Info, Download, FileText, Loader2, GitBranch, List, Sparkles, ChevronRight, ChevronDown, RefreshCw, Maximize2, Minimize2, MessageSquare } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, MouseEvent as ReactMouseEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { apiFetch } from '../lib/api';
import type { Conversation, User } from '../types';

interface SidebarProps {
  conversations: Conversation[];
  activeConversationId: string | null;
  onNewConversation: () => void;
  onSelectConversation: (id: string) => void;
  onTogglePinConversation: (id: string, pinned: boolean) => void;
  onRenameConversation: (id: string, title: string) => void;
  onDeleteConversation: (id: string) => void;
  /** 分流到新会话：prompts=摘出用户全部消息+最后两轮原对话；summary=总结全文+最后五轮 */
  onForkConversation: (id: string, mode: ForkMode) => Promise<string | null>;
  user: User;
  onChangePassword: (oldPassword: string, newPassword: string) => Promise<string | null>;
  onUpdateProfile: (profile: { displayName?: string; avatar?: string }) => Promise<string | null>;
  onLogout: () => void;
}

const maskPhone = (phone: string) => phone.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');

/** 把用户选的图片居中裁成正方形并压缩，返回 data URL（头像只存小图，不占空间） */
function fileToAvatarDataUrl(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) {
    return Promise.reject(new Error('请选择图片文件'));
  }
  if (file.size > 8 * 1024 * 1024) {
    return Promise.reject(new Error('图片太大了，请选择 8MB 以内的图片'));
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const image = new Image();
      image.onerror = () => reject(new Error('这张图片无法解析，请换一张'));
      image.onload = () => {
        try {
          const SIZE = 256;
          const canvas = document.createElement('canvas');
          canvas.width = SIZE;
          canvas.height = SIZE;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            reject(new Error('当前浏览器不支持处理图片'));
            return;
          }
          const side = Math.min(image.naturalWidth, image.naturalHeight);
          const sx = (image.naturalWidth - side) / 2;
          const sy = (image.naturalHeight - side) / 2;
          ctx.drawImage(image, sx, sy, side, side, 0, 0, SIZE, SIZE);
          const webp = canvas.toDataURL('image/webp', 0.86);
          resolve(webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/jpeg', 0.86));
        } catch {
          reject(new Error('图片处理失败，请换一张'));
        }
      };
      image.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

/** 默认头像显示的字符：已设置昵称用昵称首字，否则用手机号后两位 */
const avatarLetter = (user: User) => {
  const name = (user.displayName || '').trim();
  return name ? Array.from(name)[0] : user.phone.slice(-2);
};

function Avatar({ user, className, textClass }: { user: User; className: string; textClass: string }) {
  if (user.avatar) {
    return (
      <img
        src={user.avatar}
        alt="头像"
        className={`${className} flex-shrink-0 rounded-full object-cover`}
      />
    );
  }
  return (
    <div
      className={`${className} flex flex-shrink-0 items-center justify-center rounded-full bg-[#10a37f] text-white ${textClass}`}
    >
      {avatarLetter(user)}
    </div>
  );
}

const startOfDay = (date: Date) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/** 按「最后一次更新」距今天数分组：今天 / 昨天 / 7 天（2~7 天内）/ 超过 7 天 */
const getGroup = (value: Date): string => {
  const diffDays = Math.round((startOfDay(new Date()) - startOfDay(new Date(value))) / 86400000);
  if (diffDays <= 0) return '今天';
  if (diffDays === 1) return '昨天';
  if (diffDays <= 7) return '7 天';
  return '超过 7 天';
};

const MENU_WIDTH = 148;
const MENU_HEIGHT = 210;

type ForkMode = 'prompts' | 'summary';

interface MenuState {
  id: string;
  left: number;
  top: number;
}

interface ConvStats {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  rounds: number;
  userMessages: number;
  assistantMessages: number;
  userChars: number;
  assistantChars: number;
  totalChars: number;
}

interface DetailState {
  conv: Conversation;
  loading: boolean;
  error: string;
  stats: ConvStats | null;
  memory: MemoryInfo | null;
}

/** 方式二分流的「前文记忆」：只含 AI 总结正文，不含后 5 轮原文 */
interface MemoryInfo {
  mode: string | null;
  hasSummary: boolean;
  summary: string;
  canResummarize: boolean;
  sourceTitle?: string | null;
}

/** 把 ISO 时间格式化为本地时间 YYYY-MM-DD HH:mm */
const formatDateTime = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const formatCount = (n: number) => n.toLocaleString('zh-CN');

/** 从 Content-Disposition 里取推荐文件名（优先 UTF-8 的 filename*） */
const filenameFromDisposition = (header: string | null): string | null => {
  if (!header) return null;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    } catch {
      /* 解码失败时退回普通 filename */
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain ? plain[1].trim() : null;
};

interface SaveFileHandle {
  createWritable: () => Promise<{ write: (data: Blob) => Promise<void>; close: () => Promise<void> }>;
}

type SaveFilePicker = (options: {
  suggestedName?: string;
  types?: { description?: string; accept: Record<string, string[]> }[];
}) => Promise<SaveFileHandle>;

type ExportKind = 'prompts' | 'full';

function DetailRow({
  label,
  value,
  strong = false,
}: {
  label: string;
  value: string;
  strong?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-black/[0.06] px-3.5 py-2.5 text-[14px] last:border-b-0">
      <span className="text-text-secondary">{label}</span>
      <span className={strong ? 'font-semibold text-text-primary' : 'text-text-primary'}>{value}</span>
    </div>
  );
}

export default function Sidebar({
  conversations,
  activeConversationId,
  onNewConversation,
  onSelectConversation,
  onTogglePinConversation,
  onRenameConversation,
  onDeleteConversation,
  onForkConversation,
  user,
  onChangePassword,
  onUpdateProfile,
  onLogout,
}: SidebarProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // 每个会话右侧「⋯」弹出的菜单
  const [menu, setMenu] = useState<MenuState | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // 内联重命名
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  // 删除确认
  const [deleteTarget, setDeleteTarget] = useState<Conversation | null>(null);
  // 修改密码弹窗
  const [pwdOpen, setPwdOpen] = useState(false);
  const [oldPwd, setOldPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [pwdError, setPwdError] = useState('');
  const [pwdSubmitting, setPwdSubmitting] = useState(false);
  // 个人资料弹窗（昵称 / 头像）
  const [profileOpen, setProfileOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [avatarDraft, setAvatarDraft] = useState('');
  const [profileError, setProfileError] = useState('');
  const [profileSaving, setProfileSaving] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const avatarInputRef = useRef<HTMLInputElement>(null);
  // 对话详情弹窗（更新时间、轮数、字数、导出 docx）
  const [detail, setDetail] = useState<DetailState | null>(null);
  const [exporting, setExporting] = useState<ExportKind | null>(null);
  const [exportError, setExportError] = useState('');
  const [exportNotice, setExportNotice] = useState('');
  // 前文记忆修改：菜单（直接编辑 / 告诉 GLM 怎么改）、未确认草稿与确认保存
  const [memoryMenuOpen, setMemoryMenuOpen] = useState(false);
  const [memoryEditing, setMemoryEditing] = useState(false);
  const [memoryDraft, setMemoryDraft] = useState<string | null>(null);
  const [memoryInstructionOpen, setMemoryInstructionOpen] = useState(false);
  const [memoryInstruction, setMemoryInstruction] = useState('');
  const [memoryRevising, setMemoryRevising] = useState(false);
  const [memoryReviseError, setMemoryReviseError] = useState('');
  const [memorySaving, setMemorySaving] = useState(false);
  const [memorySaveError, setMemorySaveError] = useState('');
  const [memoryNotice, setMemoryNotice] = useState('');
  // 前文记忆全屏查看
  const [memoryFullscreen, setMemoryFullscreen] = useState(false);
  // 分流弹窗（两种分流方式）
  const [forkTarget, setForkTarget] = useState<Conversation | null>(null);
  const [forkMode, setForkMode] = useState<ForkMode | null>(null);
  const [forkError, setForkError] = useState('');

  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  // 点菜单外部 / 滚动 / 改变窗口大小 / 按 Esc 时关闭菜单
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [menu]);

  // 删除确认弹窗：Esc 关闭
  useEffect(() => {
    if (!deleteTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDeleteTarget(null);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [deleteTarget]);

  // 修改密码弹窗：Esc 关闭
  useEffect(() => {
    if (!pwdOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPwdOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [pwdOpen]);

  // 个人资料弹窗：Esc 关闭
  useEffect(() => {
    if (!profileOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setProfileOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [profileOpen]);

  // 对话详情弹窗：Esc 关闭（全屏查看前文记忆时先退出全屏）
  useEffect(() => {
    if (!detail) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (memoryFullscreen) setMemoryFullscreen(false);
      else setDetail(null);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [detail, memoryFullscreen]);

  // 分流弹窗：Esc 关闭（正在分流时不关）
  useEffect(() => {
    if (!forkTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !forkMode) setForkTarget(null);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [forkTarget, forkMode]);

  const openForkModal = (conv: Conversation) => {
    setMenu(null);
    setForkMode(null);
    setForkError('');
    setForkTarget(conv);
  };

  const runFork = async (mode: ForkMode) => {
    if (!forkTarget || forkMode) return;
    setForkError('');
    setForkMode(mode);
    const error = await onForkConversation(forkTarget.id, mode);
    if (error) {
      setForkError(error);
      setForkMode(null);
      return;
    }
    setForkMode(null);
    setForkTarget(null);
  };

  const openConversationDetail = async (conv: Conversation) => {
    setMenu(null);
    setExporting(null);
    setExportError('');
    setExportNotice('');
    setMemoryMenuOpen(false);
    setMemoryEditing(false);
    setMemoryDraft(null);
    setMemoryInstructionOpen(false);
    setMemoryInstruction('');
    setMemoryRevising(false);
    setMemoryReviseError('');
    setMemorySaving(false);
    setMemorySaveError('');
    setMemoryNotice('');
    setMemoryFullscreen(false);
    setDetail({ conv, loading: true, error: '', stats: null, memory: null });
    try {
      const [statsRes, memoryRes] = await Promise.all([
        apiFetch(`/api/conversations/${encodeURIComponent(conv.id)}/stats`),
        apiFetch(`/api/conversations/${encodeURIComponent(conv.id)}/memory`),
      ]);
      const data = (await statsRes.json().catch(() => null)) as (ConvStats & { detail?: string }) | null;
      if (!statsRes.ok || !data || typeof data.rounds !== 'number') {
        setDetail((cur) =>
          cur && cur.conv.id === conv.id
            ? { ...cur, loading: false, error: data?.detail || '加载详情失败' }
            : cur
        );
        return;
      }
      const memoryData = (await memoryRes.json().catch(() => null)) as MemoryInfo | null;
      const memory =
        memoryRes.ok && memoryData && memoryData.hasSummary && typeof memoryData.summary === 'string'
          ? memoryData
          : null;
      setDetail((cur) =>
        cur && cur.conv.id === conv.id ? { ...cur, loading: false, stats: data, memory } : cur
      );
    } catch {
      setDetail((cur) =>
        cur && cur.conv.id === conv.id
          ? { ...cur, loading: false, error: '网络异常，请稍后再试' }
          : cur
      );
    }
  };

  // 前文记忆：直接编辑 / 让 GLM 按要求修改 / 确认保存
  const startMemoryEditing = () => {
    if (!detail?.memory) return;
    setMemoryMenuOpen(false);
    setMemoryInstructionOpen(false);
    setMemoryReviseError('');
    setMemorySaveError('');
    setMemoryNotice('');
    setMemoryDraft(memoryDraft ?? detail.memory.summary);
    setMemoryEditing(true);
  };

  const cancelMemoryEditing = () => {
    setMemoryEditing(false);
    setMemoryDraft(null);
    setMemorySaveError('');
  };

  const startMemoryInstruction = () => {
    setMemoryMenuOpen(false);
    setMemoryEditing(false);
    setMemoryReviseError('');
    setMemorySaveError('');
    setMemoryNotice('');
    setMemoryInstructionOpen(true);
  };

  const handleReviseMemory = async () => {
    if (!detail?.memory || memoryRevising) return;
    const instruction = memoryInstruction.trim();
    if (!instruction) {
      setMemoryReviseError('请先写下你希望怎么修改前文记忆');
      return;
    }
    const convId = detail.conv.id;
    setMemoryReviseError('');
    setMemorySaveError('');
    setMemoryNotice('');
    setMemoryRevising(true);
    try {
      const res = await apiFetch(
        `/api/conversations/${encodeURIComponent(convId)}/memory/revise`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            instruction,
            current: memoryDraft ?? detail.memory.summary,
          }),
        }
      );
      const data = (await res.json().catch(() => null)) as
        | { summary?: string; detail?: string; error?: string }
        | null;
      if (!res.ok || !data || typeof data.summary !== 'string') {
        throw new Error(data?.detail || data?.error || '让 GLM 修改失败，请稍后再试');
      }
      setMemoryDraft(data.summary);
      setMemoryEditing(false);
      setMemoryInstruction('');
      setMemoryInstructionOpen(false);
    } catch (error) {
      setMemoryReviseError(error instanceof Error ? error.message : '网络异常，请稍后再试');
    } finally {
      setMemoryRevising(false);
    }
  };

  const handleConfirmMemory = async () => {
    if (!detail?.memory || memoryDraft === null || memorySaving) return;
    const summary = memoryDraft.trim();
    if (!summary) {
      setMemorySaveError('前文记忆不能为空');
      return;
    }
    const convId = detail.conv.id;
    setMemorySaving(true);
    setMemorySaveError('');
    setMemoryNotice('');
    try {
      const res = await apiFetch(`/api/conversations/${encodeURIComponent(convId)}/memory`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ summary }),
      });
      const data = (await res.json().catch(() => null)) as
        | { summary?: string; detail?: string; error?: string }
        | null;
      if (!res.ok || !data || typeof data.summary !== 'string') {
        throw new Error(data?.detail || data?.error || '保存前文记忆失败，请稍后再试');
      }
      setDetail((cur) =>
        cur && cur.conv.id === convId && cur.memory
          ? { ...cur, memory: { ...cur.memory, summary: data.summary as string } }
          : cur
      );
      setMemoryDraft(null);
      setMemoryEditing(false);
      setMemoryNotice('已确认修改前文记忆，后续对话会自动使用新记忆');
    } catch (error) {
      setMemorySaveError(error instanceof Error ? error.message : '网络异常，请稍后再试');
    } finally {
      setMemorySaving(false);
    }
  };

  // 导出会话为 docx：优先弹系统「另存为」让用户选位置，不支持时退回浏览器下载
  const handleExportConversation = async (kind: ExportKind) => {
    if (!detail) return;
    const convId = detail.conv.id;
    const title = detail.conv.title || '对话';
    setExportError('');
    setExportNotice('');
    setExporting(kind);
    try {
      const res = await apiFetch(
        `/api/conversations/${encodeURIComponent(convId)}/export?kind=${kind}`
      );
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as
          | { detail?: string; error?: string }
          | null;
        throw new Error(data?.detail || data?.error || '导出失败，请稍后再试');
      }
      const blob = await res.blob();
      const fallbackName = `${title}-${kind === 'prompts' ? '提示词' : '完整对话'}.docx`;
      const filename =
        filenameFromDisposition(res.headers.get('Content-Disposition')) || fallbackName;

      let savedWithPicker = false;
      const picker = (window as unknown as { showSaveFilePicker?: SaveFilePicker })
        .showSaveFilePicker;
      if (typeof picker === 'function' && window.isSecureContext) {
        try {
          const handle = await picker.call(window, {
            suggestedName: filename,
            types: [
              {
                description: 'Word 文档',
                accept: {
                  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': [
                    '.docx',
                  ],
                },
              },
            ],
          });
          const writable = await handle.createWritable();
          await writable.write(blob);
          await writable.close();
          savedWithPicker = true;
        } catch (err) {
          if ((err as { name?: string })?.name === 'AbortError') {
            return; // 用户取消了保存
          }
          // 其他情况退回普通下载
        }
      }

      if (!savedWithPicker) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 3000);
      }
      setExportNotice(
        savedWithPicker ? `已保存到指定位置：${filename}` : `已开始下载：${filename}`
      );
    } catch (err) {
      setExportError(err instanceof Error ? err.message : '导出失败，请稍后再试');
    } finally {
      setExporting(null);
    }
  };

  const openProfileModal = () => {
    setNameDraft(user.displayName || '');
    setAvatarDraft(user.avatar || '');
    setProfileError('');
    setProfileSaving(false);
    setAvatarBusy(false);
    setProfileOpen(true);
  };

  const handleAvatarPick = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setProfileError('');
    setAvatarBusy(true);
    try {
      const dataUrl = await fileToAvatarDataUrl(file);
      setAvatarDraft(dataUrl);
    } catch (err) {
      setProfileError((err as Error).message || '头像处理失败，请换一张');
    } finally {
      setAvatarBusy(false);
    }
  };

  const submitProfile = async () => {
    if (profileSaving || avatarBusy) return;
    const name = nameDraft.trim();
    if (Array.from(name).length > 20) {
      setProfileError('昵称最多 20 个字');
      return;
    }
    setProfileError('');
    setProfileSaving(true);
    const error = await onUpdateProfile({ displayName: name, avatar: avatarDraft });
    setProfileSaving(false);
    if (error) {
      setProfileError(error);
      return;
    }
    setProfileOpen(false);
  };

  const openPasswordModal = () => {
    setOldPwd('');
    setNewPwd('');
    setConfirmPwd('');
    setPwdError('');
    setPwdSubmitting(false);
    setPwdOpen(true);
  };

  const submitPasswordChange = async () => {
    if (pwdSubmitting) return;
    if (!oldPwd) {
      setPwdError('请输入当前密码');
      return;
    }
    if (newPwd.length < 6) {
      setPwdError('新密码至少 6 位');
      return;
    }
    if (newPwd !== confirmPwd) {
      setPwdError('两次输入的新密码不一致');
      return;
    }
    if (newPwd === oldPwd) {
      setPwdError('新密码不能和当前密码一样');
      return;
    }
    setPwdError('');
    setPwdSubmitting(true);
    const error = await onChangePassword(oldPwd, newPwd);
    setPwdSubmitting(false);
    if (error) {
      setPwdError(error);
    }
    // 成功时父组件会切到登录页，这个组件随之卸载
  };

  const filtered = conversations.filter((c) =>
    c.title.toLowerCase().includes(searchQuery.toLowerCase())
  );
  const pinnedList = filtered.filter((c) => c.pinned);
  // 分组内也按最后一次更新时间倒序（刚聊过的旧对话会回到前面）
  const byUpdatedDesc = (a: Conversation, b: Conversation) =>
    new Date(b.updatedAt || b.createdAt).getTime() - new Date(a.updatedAt || a.createdAt).getTime();
  const normalList = filtered.filter((c) => !c.pinned).sort(byUpdatedDesc);
  const groups = ['今天', '昨天', '7 天', '超过 7 天'];

  const openMenu = (e: ReactMouseEvent<HTMLButtonElement>, conv: Conversation) => {
    e.stopPropagation();
    if (menu?.id === conv.id) {
      setMenu(null);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const asideRect = e.currentTarget.closest('aside')?.getBoundingClientRect();
    // 默认弹在侧栏右侧外面，右边实在放不下时才翻回侧栏左侧
    let left = (asideRect ? asideRect.right : rect.right) + 8;
    if (left + MENU_WIDTH > window.innerWidth - 8) {
      left = Math.max(8, (asideRect ? asideRect.left : rect.left) - MENU_WIDTH - 8);
    }
    let top = rect.top;
    if (top + MENU_HEIGHT > window.innerHeight - 8) {
      top = Math.max(8, window.innerHeight - MENU_HEIGHT - 8);
    }
    setMenu({ id: conv.id, left, top });
  };

  const startRename = (conv: Conversation) => {
    setMenu(null);
    setRenamingId(conv.id);
    setRenameDraft(conv.title);
  };

  const finishRename = (save: boolean) => {
    const id = renamingId;
    if (!id) return;
    const value = renameDraft.trim();
    const target = conversations.find((c) => c.id === id);
    setRenamingId(null);
    setRenameDraft('');
    if (save && value && target && value !== target.title) {
      onRenameConversation(id, value);
    }
  };

  const handleRenameKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      finishRename(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finishRename(false);
    }
  };

  const menuConv = menu ? conversations.find((c) => c.id === menu.id) : undefined;

  const renderRow = (conv: Conversation) => {
    const active = activeConversationId === conv.id;
    const isRenaming = renamingId === conv.id;
    const dotsVisible = active || isRenaming || menu?.id === conv.id;

    return (
      <div
        key={conv.id}
        className={`group relative mb-0.5 flex items-center rounded-lg transition-colors ${
          active ? 'bg-sidebar-active' : 'hover:bg-sidebar-hover'
        }`}
      >
        {isRenaming ? (
          <input
            autoFocus
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            onFocus={(e) => e.target.select()}
            onBlur={() => finishRename(true)}
            onKeyDown={handleRenameKeyDown}
            maxLength={60}
            aria-label="重命名对话"
            className="mx-1 min-w-0 flex-1 rounded-md bg-white px-1.5 py-2 text-[15px] leading-6 text-text-primary outline-none ring-1 ring-black/15"
          />
        ) : (
          <button
            type="button"
            onClick={() => onSelectConversation(conv.id)}
            onDoubleClick={() => startRename(conv)}
            title={conv.title}
            className="min-w-0 flex-1 truncate rounded-lg px-2.5 py-2 text-left text-[15px] leading-6 text-text-primary"
          >
            {conv.title}
          </button>
        )}

        {!isRenaming && (
          <button
            type="button"
            onClick={(e) => openMenu(e, conv)}
            aria-label="更多操作"
            aria-haspopup="menu"
            aria-expanded={menu?.id === conv.id}
            title="更多"
            className={`mr-1 flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-lg text-text-secondary transition-all hover:bg-black/[0.06] hover:text-text-primary focus-visible:opacity-100 ${
              dotsVisible ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
            }`}
          >
            <MoreHorizontal size={17} strokeWidth={1.8} />
          </button>
        )}
      </div>
    );
  };

  // 前文记忆：未确认草稿与已保存总结的差异（决定右下角是否出现「确认」）
  const savedMemorySummary = detail?.memory?.summary ?? '';
  const memoryDisplayText = memoryDraft ?? savedMemorySummary;
  const memoryDirty =
    detail?.memory != null &&
    memoryDraft !== null &&
    memoryDisplayText.trim() !== savedMemorySummary.trim();

  const renderMemoryMenuButton = () => (
    <button
      type="button"
      aria-haspopup="menu"
      aria-expanded={memoryMenuOpen}
      onClick={() => {
        setMemoryMenuOpen((v) => !v);
        setMemoryReviseError('');
      }}
      className="inline-flex flex-shrink-0 items-center gap-1.5 rounded-full border border-black/[0.08] px-3 py-1.5 text-[12px] font-medium text-text-primary transition-colors hover:bg-[#f7f7f7]"
    >
      <RefreshCw size={12} />
      让 GLM 重新总结
      <ChevronDown
        size={12}
        className={`transition-transform ${memoryMenuOpen ? 'rotate-180' : ''}`}
      />
    </button>
  );

  const renderMemoryMenu = () =>
    memoryMenuOpen ? (
      <div className="mt-2.5 grid gap-1.5 rounded-xl border border-black/[0.08] bg-[#fafafa] p-1.5">
        <button
          type="button"
          onClick={startMemoryEditing}
          className="flex items-start gap-2.5 rounded-lg bg-white px-2.5 py-2 text-left transition-colors hover:bg-[#f1f1f1]"
        >
          <span className="mt-0.5 flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md bg-[#eef7f2] text-[#0f6b5c]">
            <Pencil size={13} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[13px] font-medium text-text-primary">直接编辑</span>
            <span className="block text-[12px] leading-5 text-text-tertiary">
              自己手动修改前文记忆的正文
            </span>
          </span>
        </button>
        <button
          type="button"
          onClick={startMemoryInstruction}
          className="flex items-start gap-2.5 rounded-lg bg-white px-2.5 py-2 text-left transition-colors hover:bg-[#f1f1f1]"
        >
          <span className="mt-0.5 flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md bg-[#eef2ff] text-[#3b5bdb]">
            <MessageSquare size={13} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[13px] font-medium text-text-primary">告诉 GLM 怎么改</span>
            <span className="block text-[12px] leading-5 text-text-tertiary">
              写下修改要求，由 GLM 按要求改写
            </span>
          </span>
        </button>
      </div>
    ) : null;

  const renderMemoryInstruction = () =>
    memoryInstructionOpen ? (
      <div className="mt-2.5 rounded-xl border border-black/[0.08] p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12px] font-medium text-text-secondary">
            告诉 GLM 该如何修改前文记忆
          </span>
          <button
            type="button"
            disabled={memoryRevising}
            onClick={() => {
              setMemoryInstructionOpen(false);
              setMemoryReviseError('');
            }}
            className="text-[12px] text-text-tertiary transition-colors hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
          >
            收起
          </button>
        </div>
        <textarea
          value={memoryInstruction}
          onChange={(e) => setMemoryInstruction(e.target.value)}
          rows={3}
          disabled={memoryRevising}
          placeholder="例如：保留人物关系和关键剧情，删掉与当前话题无关的细节，语气更简洁……"
          className="mt-1.5 w-full resize-y rounded-lg border border-black/[0.08] bg-[#fafafa] p-2.5 text-[13px] leading-5 text-text-primary outline-none placeholder:text-text-tertiary focus:border-black/20 disabled:opacity-60"
        />
        {memoryReviseError && (
          <p className="mt-1.5 text-[12px] leading-5 text-[#e5484d]">{memoryReviseError}</p>
        )}
        <div className="mt-2 flex justify-end">
          <button
            type="button"
            disabled={memoryRevising || !memoryInstruction.trim()}
            onClick={() => void handleReviseMemory()}
            className="inline-flex items-center gap-1.5 rounded-full bg-[#0d0d0d] px-3.5 py-1.5 text-[12px] font-medium text-white transition-colors hover:bg-[#2f2f2f] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {memoryRevising ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Sparkles size={12} />
            )}
            {memoryRevising ? 'GLM 正在修改…' : '让 GLM 修改'}
          </button>
        </div>
      </div>
    ) : null;

  const memoryEditHint = (
    <div className="mt-1.5 flex items-center justify-between gap-2">
      <span className="text-[11px] text-text-tertiary">修改后点击右下角「确认」生效</span>
      <button
        type="button"
        disabled={memorySaving}
        onClick={cancelMemoryEditing}
        className="text-[12px] text-text-tertiary transition-colors hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
      >
        取消编辑
      </button>
    </div>
  );

  const renderMemoryBox = (fullscreen: boolean) => {
    if (!detail?.memory) return null;
    if (memoryEditing) {
      return fullscreen ? (
        <div className="mt-3 flex min-h-0 flex-1 flex-col">
          <textarea
            value={memoryDraft ?? ''}
            onChange={(e) => setMemoryDraft(e.target.value)}
            aria-label="编辑前文记忆"
            className="min-h-0 flex-1 resize-none rounded-xl border border-black/15 bg-[#fafafa] p-4 text-[14px] leading-7 text-text-primary outline-none focus:border-black/30"
          />
          {memoryEditHint}
        </div>
      ) : (
        <div className="mt-2">
          <textarea
            value={memoryDraft ?? ''}
            onChange={(e) => setMemoryDraft(e.target.value)}
            aria-label="编辑前文记忆"
            className="h-[220px] w-full resize-y rounded-lg border border-black/15 bg-[#fafafa] p-3 text-[13px] leading-6 text-text-primary outline-none focus:border-black/30"
          />
          {memoryEditHint}
        </div>
      );
    }
    return fullscreen ? (
      <div className="mt-3 min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words rounded-xl bg-[#f7f7f7] p-4 text-[14px] leading-7 text-text-primary">
        {memoryDisplayText}
      </div>
    ) : (
      <div
        role="button"
        tabIndex={0}
        title="点击全屏查看前文记忆"
        onClick={() => {
          setMemoryMenuOpen(false);
          setMemoryFullscreen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setMemoryMenuOpen(false);
            setMemoryFullscreen(true);
          }
        }}
        className="mt-2 cursor-pointer rounded-lg bg-[#f7f7f7] p-3 transition-colors hover:bg-[#efefef] focus:outline-none focus-visible:ring-2 focus-visible:ring-black/20"
      >
        <div className="max-h-[156px] overflow-y-auto whitespace-pre-wrap break-words text-[13px] leading-6 text-text-primary">
          {memoryDisplayText}
        </div>
        <div className="mt-1.5 flex items-center justify-end gap-1 text-[11px] text-text-tertiary">
          <Maximize2 size={11} />
          点击全屏查看
        </div>
      </div>
    );
  };

  const renderMemoryNotices = () => (
    <>
      {memoryDirty && (
        <p className="mt-2 text-[12px] leading-5 text-[#b45309]">
          前文记忆已改动，点击右下角「确认」后才会保存并生效。
        </p>
      )}
      {memoryNotice && <p className="mt-2 text-[12px] leading-5 text-[#0f6b5c]">{memoryNotice}</p>}
      {memorySaveError && (
        <p className="mt-2 text-[12px] leading-5 text-[#e5484d]">{memorySaveError}</p>
      )}
    </>
  );

  const renderMemoryConfirmButton = () =>
    memoryDirty ? (
      <button
        type="button"
        title="确认修改前文记忆"
        disabled={memorySaving || memoryRevising}
        onClick={() => void handleConfirmMemory()}
        className="inline-flex items-center gap-1.5 rounded-full bg-[#0f6b5c] px-4 py-2 text-[14px] font-medium text-white transition-colors hover:bg-[#0b594d] disabled:cursor-not-allowed disabled:opacity-60"
      >
        {memorySaving && <Loader2 size={14} className="animate-spin" />}
        {memorySaving ? '正在确认…' : '确认'}
      </button>
    ) : null;

  return (
    <aside className="flex h-full w-[288px] flex-shrink-0 flex-col border-r border-black/5 bg-sidebar-bg">
      <div className="px-2 pb-1 pt-3">
        {searchOpen ? (
          <div className="flex items-center gap-2 rounded-lg border border-black/10 bg-white px-2.5 py-2">
            <Search size={15} className="flex-shrink-0 text-text-tertiary" />
            <input
              ref={searchInputRef}
              type="text"
              placeholder="搜索对话"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onBlur={() => {
                if (!searchQuery) setSearchOpen(false);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setSearchQuery('');
                  setSearchOpen(false);
                }
              }}
              className="min-w-0 flex-1 bg-transparent text-[15px] text-text-primary outline-none placeholder-text-tertiary"
            />
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setSearchQuery('');
                setSearchOpen(false);
              }}
              className="flex-shrink-0 rounded p-0.5 text-text-tertiary transition-colors hover:text-text-primary"
              title="关闭搜索"
            >
              <X size={14} />
            </button>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-1">
            <button
              type="button"
              onClick={onNewConversation}
              className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[15px] text-text-primary transition-colors hover:bg-sidebar-hover"
            >
              <SquarePen size={19} strokeWidth={1.7} />
              <span>新对话</span>
            </button>
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              className="rounded-lg p-2 text-text-secondary transition-colors hover:bg-sidebar-hover hover:text-text-primary"
              title="搜索对话"
            >
              <Search size={19} strokeWidth={1.7} />
            </button>
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto px-2 pb-2 pt-1">
        {pinnedList.length > 0 && (
          <div className="mb-1">
            <div className="px-2.5 pb-1 pt-4 text-[13px] font-medium text-text-tertiary">置顶</div>
            {pinnedList.map(renderRow)}
          </div>
        )}

        {groups.map((group) => {
          const items = normalList.filter((c) => getGroup(c.updatedAt || c.createdAt) === group);
          if (items.length === 0) return null;

          return (
            <div key={group} className="mb-1">
              <div className="px-2.5 pb-1 pt-4 text-[13px] font-medium text-text-tertiary">
                {group}
              </div>
              {items.map(renderRow)}
            </div>
          );
        })}

        {filtered.length === 0 && (
          <div className="px-3 py-8 text-center text-[14px] text-text-tertiary">
            {searchQuery ? '没有找到匹配的对话' : '还没有对话记录'}
          </div>
        )}
      </div>

      <div className="p-2">
        <div className="flex items-center gap-1 rounded-lg px-2 py-1.5 transition-colors hover:bg-sidebar-hover">
          <button
            type="button"
            onClick={openProfileModal}
            title="编辑个人资料"
            aria-label="编辑个人资料"
            className="flex min-w-0 flex-1 items-center gap-2 rounded-lg py-0.5 pl-0.5 pr-1 text-left transition-colors hover:bg-black/[0.04]"
          >
            <Avatar user={user} className="h-8 w-8" textClass="text-[13px] font-medium" />
            <span
              className="min-w-0 flex-1 truncate px-0.5 text-[15px] text-text-primary"
              title={user.displayName ? `${user.displayName}（${maskPhone(user.phone)}）` : user.phone}
            >
              {user.displayName || maskPhone(user.phone)}
            </span>
          </button>
          <button
            type="button"
            onClick={openPasswordModal}
            title="修改密码"
            aria-label="修改密码"
            className="rounded-lg p-1.5 text-text-secondary transition-colors hover:bg-black/[0.06] hover:text-text-primary"
          >
            <KeyRound size={16} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            onClick={onLogout}
            title="退出登录"
            aria-label="退出登录"
            className="rounded-lg p-1.5 text-text-secondary transition-colors hover:bg-black/[0.06] hover:text-text-primary"
          >
            <LogOut size={16} strokeWidth={1.8} />
          </button>
        </div>
      </div>

      {/* 更多操作菜单（挂在 body 上，避免被侧栏滚动容器裁掉） */}
      {menu &&
        menuConv &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            style={{ left: menu.left, top: menu.top, width: MENU_WIDTH }}
            className="fixed z-50 rounded-2xl border border-black/[0.07] bg-white p-1.5 shadow-[0_8px_28px_rgba(0,0,0,0.16)]"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenu(null);
                onTogglePinConversation(menuConv.id, !menuConv.pinned);
              }}
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[14px] text-text-primary transition-colors hover:bg-sidebar-hover"
            >
              {menuConv.pinned ? (
                <PinOff size={16} strokeWidth={1.8} />
              ) : (
                <Pin size={16} strokeWidth={1.8} />
              )}
              <span>{menuConv.pinned ? '取消置顶' : '置顶'}</span>
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => startRename(menuConv)}
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[14px] text-text-primary transition-colors hover:bg-sidebar-hover"
            >
              <Pencil size={16} strokeWidth={1.8} />
              <span>重命名</span>
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => void openConversationDetail(menuConv)}
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[14px] text-text-primary transition-colors hover:bg-sidebar-hover"
            >
              <Info size={16} strokeWidth={1.8} />
              <span>对话详情</span>
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => openForkModal(menuConv)}
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[14px] text-text-primary transition-colors hover:bg-sidebar-hover"
            >
              <GitBranch size={16} strokeWidth={1.8} />
              <span>分流</span>
            </button>

            <div className="mx-2 my-1 h-px bg-black/[0.06]" />

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenu(null);
                setDeleteTarget(menuConv);
              }}
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[14px] text-[#e5484d] transition-colors hover:bg-[#fdecec]"
            >
              <Trash2 size={16} strokeWidth={1.8} />
              <span>删除</span>
            </button>
          </div>,
          document.body
        )}

      {/* 删除确认弹窗 */}
      {deleteTarget &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/30 p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setDeleteTarget(null);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label="删除对话"
              className="w-full max-w-[340px] rounded-2xl bg-white p-5 shadow-[0_16px_48px_rgba(0,0,0,0.22)]"
            >
              <h3 className="text-[16px] font-semibold text-text-primary">删除对话？</h3>
              <p className="mt-2 break-words text-[14px] leading-6 text-text-secondary">
                「{deleteTarget.title}」及其中的全部消息将被永久删除，无法恢复。
              </p>
              <div className="mt-4 flex justify-end gap-2">
                <button
                  type="button"
                  autoFocus
                  onClick={() => setDeleteTarget(null)}
                  className="rounded-full px-4 py-2 text-[14px] text-text-primary transition-colors hover:bg-sidebar-hover"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onDeleteConversation(deleteTarget.id);
                    setDeleteTarget(null);
                  }}
                  className="rounded-full bg-[#e5484d] px-4 py-2 text-[14px] text-white transition-colors hover:bg-[#cf3a3f]"
                >
                  删除
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* 修改密码弹窗 */}
      {pwdOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/30 p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setPwdOpen(false);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label="修改密码"
              className="w-full max-w-[360px] rounded-2xl bg-white p-5 shadow-[0_16px_48px_rgba(0,0,0,0.22)]"
            >
              <h3 className="text-[16px] font-semibold text-text-primary">修改密码</h3>
              <p className="mt-1 text-[13px] leading-5 text-text-tertiary">
                修改成功后需要退出重新登录，其他设备上的登录也会失效。
              </p>

              <label className="mb-1.5 mt-4 block text-[13px] font-medium text-text-secondary" htmlFor="pwd-old">
                当前密码
              </label>
              <input
                id="pwd-old"
                type="password"
                autoComplete="current-password"
                autoFocus
                value={oldPwd}
                onChange={(e) => {
                  setOldPwd(e.target.value);
                  if (pwdError) setPwdError('');
                }}
                className="block h-10 w-full rounded-xl border border-black/10 bg-white px-3.5 text-[15px] text-text-primary outline-none focus:border-black/30"
              />

              <label className="mb-1.5 mt-3 block text-[13px] font-medium text-text-secondary" htmlFor="pwd-new">
                新密码
              </label>
              <input
                id="pwd-new"
                type="password"
                autoComplete="new-password"
                placeholder="至少 6 位"
                value={newPwd}
                onChange={(e) => {
                  setNewPwd(e.target.value);
                  if (pwdError) setPwdError('');
                }}
                className="block h-10 w-full rounded-xl border border-black/10 bg-white px-3.5 text-[15px] text-text-primary outline-none placeholder-text-tertiary focus:border-black/30"
              />

              <label className="mb-1.5 mt-3 block text-[13px] font-medium text-text-secondary" htmlFor="pwd-confirm">
                确认新密码
              </label>
              <input
                id="pwd-confirm"
                type="password"
                autoComplete="new-password"
                value={confirmPwd}
                onChange={(e) => {
                  setConfirmPwd(e.target.value);
                  if (pwdError) setPwdError('');
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void submitPasswordChange();
                  }
                }}
                className="block h-10 w-full rounded-xl border border-black/10 bg-white px-3.5 text-[15px] text-text-primary outline-none focus:border-black/30"
              />

              <div className="mt-2 min-h-[20px] text-[13px] text-[#e5484d]">{pwdError}</div>

              <div className="mt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPwdOpen(false)}
                  className="rounded-full px-4 py-2 text-[14px] text-text-primary transition-colors hover:bg-sidebar-hover"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void submitPasswordChange()}
                  disabled={pwdSubmitting}
                  className="rounded-full bg-[#0d0d0d] px-4 py-2 text-[14px] text-white transition-colors hover:bg-[#2f2f2f] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {pwdSubmitting ? '提交中…' : '确认修改'}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* 个人资料弹窗：昵称 + 头像 */}
      {profileOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/30 p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setProfileOpen(false);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label="个人资料"
              className="w-full max-w-[360px] rounded-2xl bg-white p-5 shadow-[0_16px_48px_rgba(0,0,0,0.22)]"
            >
              <h3 className="text-[16px] font-semibold text-text-primary">个人资料</h3>

              <div className="mt-4 flex flex-col items-center">
                <div className="relative">
                  <Avatar
                    user={{ ...user, displayName: nameDraft.trim(), avatar: avatarDraft }}
                    className="h-20 w-20"
                    textClass="text-[26px] font-medium"
                  />
                  <button
                    type="button"
                    onClick={() => avatarInputRef.current?.click()}
                    disabled={avatarBusy}
                    title="更换头像"
                    aria-label="更换头像"
                    className="absolute -bottom-0.5 -right-0.5 flex h-7 w-7 items-center justify-center rounded-full border border-black/10 bg-white text-text-primary shadow-[0_2px_8px_rgba(0,0,0,0.12)] transition-colors hover:bg-[#f5f5f5] disabled:opacity-60"
                  >
                    <Camera size={14} strokeWidth={1.9} />
                  </button>
                </div>
                <input
                  ref={avatarInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  className="hidden"
                  onChange={(e) => void handleAvatarPick(e)}
                />
                <div className="mt-2 flex items-center gap-3 text-[13px]">
                  <button
                    type="button"
                    onClick={() => avatarInputRef.current?.click()}
                    disabled={avatarBusy}
                    className="rounded-md px-1.5 py-0.5 text-[#0d7a5f] transition-colors hover:bg-[#eef7f2] disabled:opacity-60"
                  >
                    {avatarBusy ? '处理中…' : '更换头像'}
                  </button>
                  {avatarDraft && (
                    <button
                      type="button"
                      onClick={() => {
                        setAvatarDraft('');
                        setProfileError('');
                      }}
                      className="rounded-md px-1.5 py-0.5 text-text-secondary transition-colors hover:bg-sidebar-hover hover:text-text-primary"
                    >
                      恢复默认
                    </button>
                  )}
                </div>
                <p className="mt-1 text-[12px] text-text-tertiary">支持 PNG / JPG / WebP / GIF，会自动裁成圆形</p>
              </div>

              <label className="mb-1.5 mt-4 block text-[13px] font-medium text-text-secondary" htmlFor="profile-name">
                昵称
              </label>
              <input
                id="profile-name"
                type="text"
                autoFocus
                maxLength={20}
                placeholder={maskPhone(user.phone)}
                value={nameDraft}
                onChange={(e) => {
                  setNameDraft(e.target.value);
                  if (profileError) setProfileError('');
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void submitProfile();
                  }
                }}
                className="block h-10 w-full rounded-xl border border-black/10 bg-white px-3.5 text-[15px] text-text-primary outline-none placeholder-text-tertiary focus:border-black/30"
              />
              <p className="mt-1 text-[12px] text-text-tertiary">最多 20 个字，留空则显示手机号</p>

              <div className="mt-3 flex items-center justify-between rounded-xl bg-[#f7f7f7] px-3.5 py-2.5 text-[13px]">
                <span className="text-text-secondary">登录手机号</span>
                <span className="text-text-primary">{maskPhone(user.phone)}</span>
              </div>

              <div className="mt-2 min-h-[20px] text-[13px] text-[#e5484d]">{profileError}</div>

              <div className="mt-1 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setProfileOpen(false)}
                  className="rounded-full px-4 py-2 text-[14px] text-text-primary transition-colors hover:bg-sidebar-hover"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void submitProfile()}
                  disabled={profileSaving || avatarBusy}
                  className="rounded-full bg-[#0d0d0d] px-4 py-2 text-[14px] text-white transition-colors hover:bg-[#2f2f2f] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {profileSaving ? '保存中…' : '保存'}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* 对话详情弹窗 */}
      {detail &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/30 p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setDetail(null);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label="对话详情"
              className="max-h-[90vh] w-full max-w-[360px] overflow-y-auto rounded-2xl bg-white p-5 shadow-[0_16px_48px_rgba(0,0,0,0.22)]"
            >
              <h3 className="text-[16px] font-semibold text-text-primary">对话详情</h3>
              <p className="mt-1 truncate text-[13px] text-text-tertiary" title={detail.conv.title}>
                {detail.conv.title}
              </p>

              {detail.loading ? (
                <div className="py-10 text-center text-[14px] text-text-tertiary">正在加载…</div>
              ) : detail.error ? (
                <div className="py-10 text-center text-[14px] text-[#e5484d]">{detail.error}</div>
              ) : detail.stats ? (
                <>
                  <div className="mt-4 overflow-hidden rounded-xl border border-black/[0.07]">
                    <DetailRow label="最近更新" value={formatDateTime(detail.stats.updatedAt)} />
                    <DetailRow label="对话轮数" value={`${formatCount(detail.stats.rounds)} 轮`} />
                    <DetailRow
                      label="你发送的字数"
                      value={`${formatCount(detail.stats.userChars)} 字`}
                    />
                    <DetailRow
                      label="AI 回复的字数"
                      value={`${formatCount(detail.stats.assistantChars)} 字`}
                    />
                    <DetailRow
                      label="总字数"
                      value={`${formatCount(detail.stats.totalChars)} 字`}
                      strong
                    />
                  </div>
                  <p className="mt-2 text-[12px] leading-5 text-text-tertiary">
                    字数按字符统计，不含空格和换行；完整的一问一答记为 1 轮。
                  </p>

                  {detail.memory && (
                    <div className="mt-4 rounded-xl border border-black/[0.07] p-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 text-[13px] font-medium text-text-primary">
                          <Sparkles size={14} className="text-[#0f6b5c]" />
                          前文记忆
                        </div>
                        {renderMemoryMenuButton()}
                      </div>
                      <p className="mt-1 text-[12px] leading-5 text-text-tertiary">
                        {detail.memory.sourceTitle
                          ? `来自原对话「${detail.memory.sourceTitle}」的 AI 总结，`
                          : '分流时的 AI 总结，'}
                        只把这段总结作为前文记忆发给模型，不含后 5 轮原文。
                      </p>
                      {renderMemoryMenu()}
                      {renderMemoryInstruction()}
                      {renderMemoryBox(false)}
                      {renderMemoryNotices()}
                    </div>
                  )}

                  <div className="mt-4">
                    <div className="mb-2 flex items-center gap-1.5 text-[12px] font-medium text-text-secondary">
                      <Download size={13} />
                      导出为 Word 文档
                    </div>
                    <div className="space-y-2">
                      <button
                        type="button"
                        disabled={exporting !== null}
                        onClick={() => void handleExportConversation('prompts')}
                        className="flex w-full items-center gap-2.5 rounded-xl border border-black/[0.08] px-3 py-2.5 text-left transition-colors hover:bg-[#f7f7f7] disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg bg-[#eef7f2] text-[#0f6b5c]">
                          <FileText size={16} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block text-[14px] text-text-primary">
                            {exporting === 'prompts' ? '正在生成…' : '导出用户提示词'}
                          </span>
                          <span className="block truncate text-[12px] text-text-tertiary">
                            仅你发送的内容，1. 2. 3. 编号小标题
                          </span>
                        </span>
                        {exporting === 'prompts' ? (
                          <Loader2 size={15} className="flex-shrink-0 animate-spin text-text-tertiary" />
                        ) : (
                          <Download size={15} className="flex-shrink-0 text-text-tertiary" />
                        )}
                      </button>

                      <button
                        type="button"
                        disabled={exporting !== null}
                        onClick={() => void handleExportConversation('full')}
                        className="flex w-full items-center gap-2.5 rounded-xl border border-black/[0.08] px-3 py-2.5 text-left transition-colors hover:bg-[#f7f7f7] disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg bg-[#eef2ff] text-[#3b5bdb]">
                          <FileText size={16} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block text-[14px] text-text-primary">
                            {exporting === 'full' ? '正在生成…' : '导出完整对话'}
                          </span>
                          <span className="block truncate text-[12px] text-text-tertiary">
                            含 AI 回答，编号标题可在目录点击跳转
                          </span>
                        </span>
                        {exporting === 'full' ? (
                          <Loader2 size={15} className="flex-shrink-0 animate-spin text-text-tertiary" />
                        ) : (
                          <Download size={15} className="flex-shrink-0 text-text-tertiary" />
                        )}
                      </button>
                    </div>
                    {exportNotice && (
                      <p className="mt-2 break-all text-[12px] leading-5 text-[#0f6b5c]">
                        {exportNotice}
                      </p>
                    )}
                    {exportError && (
                      <p className="mt-2 text-[12px] leading-5 text-[#e5484d]">{exportError}</p>
                    )}
                  </div>
                </>
              ) : null}

              <div className="mt-4 flex items-center justify-end gap-2">
                {renderMemoryConfirmButton()}
                <button
                  type="button"
                  autoFocus
                  onClick={() => setDetail(null)}
                  className="rounded-full bg-[#0d0d0d] px-4 py-2 text-[14px] text-white transition-colors hover:bg-[#2f2f2f]"
                >
                  关闭
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* 前文记忆全屏查看 */}
      {detail?.memory &&
        memoryFullscreen &&
        createPortal(
          <div
            className="fixed inset-0 z-[70] flex items-center justify-center bg-black/40 p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setMemoryFullscreen(false);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label="前文记忆全屏查看"
              className="flex h-[90vh] w-full max-w-[860px] flex-col rounded-2xl bg-white p-5 shadow-[0_16px_48px_rgba(0,0,0,0.22)]"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5 text-[16px] font-semibold text-text-primary">
                  <Sparkles size={16} className="flex-shrink-0 text-[#0f6b5c]" />
                  前文记忆
                  <span className="min-w-0 truncate text-[12px] font-normal text-text-tertiary">
                    · {detail.conv.title}
                  </span>
                </div>
                <div className="flex flex-shrink-0 items-center gap-2">
                  {renderMemoryMenuButton()}
                  <button
                    type="button"
                    onClick={() => setMemoryFullscreen(false)}
                    className="inline-flex items-center gap-1.5 rounded-full border border-black/[0.08] px-3 py-1.5 text-[12px] font-medium text-text-primary transition-colors hover:bg-[#f7f7f7]"
                  >
                    <Minimize2 size={12} />
                    退出全屏
                  </button>
                </div>
              </div>
              <p className="mt-1.5 text-[12px] leading-5 text-text-tertiary">
                {detail.memory.sourceTitle
                  ? `来自原对话「${detail.memory.sourceTitle}」的 AI 总结，`
                  : '分流时的 AI 总结，'}
                只把这段总结作为前文记忆发给模型，不含后 5 轮原文。
              </p>
              {renderMemoryMenu()}
              {renderMemoryInstruction()}
              {renderMemoryBox(true)}
              {renderMemoryNotices()}
              <div className="mt-3 flex items-center justify-between gap-2">
                <span className="text-[12px] text-text-tertiary">按 Esc 退出全屏</span>
                <div className="flex items-center gap-2">
                  {renderMemoryConfirmButton()}
                  <button
                    type="button"
                    onClick={() => setMemoryFullscreen(false)}
                    className="rounded-full bg-[#0d0d0d] px-4 py-2 text-[14px] text-white transition-colors hover:bg-[#2f2f2f]"
                  >
                    关闭
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* 分流弹窗：选择把当前对话怎么带到新会话 */}
      {forkTarget &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/30 p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget && !forkMode) setForkTarget(null);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label="分流到新会话"
              className="max-h-[90vh] w-full max-w-[390px] overflow-y-auto rounded-2xl bg-white p-5 shadow-[0_16px_48px_rgba(0,0,0,0.22)]"
            >
              <div className="flex items-center gap-2">
                <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg bg-[#eef7f2] text-[#0f6b5c]">
                  <GitBranch size={16} strokeWidth={1.9} />
                </span>
                <h3 className="text-[16px] font-semibold text-text-primary">分流到新会话</h3>
              </div>
              <p className="mt-2 break-words text-[13px] leading-5 text-text-secondary">
                当前对话上下文太长时，可以挑一种方式把有用信息带到新会话，减轻下一轮的上下文压力。
              </p>
              <p className="mt-1 break-words text-[12px] leading-5 text-text-tertiary">
                新会话名称：「{forkTarget.title}（2）」，使用 <span className="font-medium text-text-secondary">GLM</span> 模型。
              </p>

              <div className="mt-3.5 space-y-2">
                <button
                  type="button"
                  disabled={forkMode !== null}
                  onClick={() => void runFork('prompts')}
                  className="flex w-full items-start gap-3 rounded-xl border border-black/[0.08] px-3 py-3 text-left transition-colors hover:border-black/15 hover:bg-[#f7f7f7] disabled:cursor-not-allowed disabled:opacity-70"
                >
                  <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg bg-[#eef7f2] text-[#0f6b5c]">
                    <List size={16} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[14px] font-medium text-text-primary">
                      {forkMode === 'prompts' ? '正在分流…' : '方式一：摘出你发出的所有消息 + 最后两轮'}
                    </span>
                    <span className="mt-0.5 block text-[12px] leading-5 text-text-tertiary">
                      保留你发过的全部消息，并带上最后两轮原对话（含 AI 回复）作为初始信息，保持此前的回复格式与风格。
                    </span>
                  </span>
                  {forkMode === 'prompts' ? (
                    <Loader2 size={15} className="mt-1.5 flex-shrink-0 animate-spin text-text-tertiary" />
                  ) : (
                    <ChevronRight size={15} className="mt-1.5 flex-shrink-0 text-text-tertiary" />
                  )}
                </button>

                <button
                  type="button"
                  disabled={forkMode !== null}
                  onClick={() => void runFork('summary')}
                  className="flex w-full items-start gap-3 rounded-xl border border-black/[0.08] px-3 py-3 text-left transition-colors hover:border-black/15 hover:bg-[#f7f7f7] disabled:cursor-not-allowed disabled:opacity-70"
                >
                  <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg bg-[#eef2ff] text-[#3b5bdb]">
                    <Sparkles size={16} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[14px] font-medium text-text-primary">
                      {forkMode === 'summary' ? '正在总结全文，请稍候…' : '方式二：总结全文 + 最后五轮'}
                    </span>
                    <span className="mt-0.5 block text-[12px] leading-5 text-text-tertiary">
                      用 GLM 总结整段对话，并把最后五轮原对话一起留作新会话的初始记忆。
                    </span>
                  </span>
                  {forkMode === 'summary' ? (
                    <Loader2 size={15} className="mt-1.5 flex-shrink-0 animate-spin text-text-tertiary" />
                  ) : (
                    <ChevronRight size={15} className="mt-1.5 flex-shrink-0 text-text-tertiary" />
                  )}
                </button>
              </div>

              {forkError && (
                <p className="mt-2.5 break-words text-[12px] leading-5 text-[#e5484d]">{forkError}</p>
              )}

              <div className="mt-4 flex justify-end">
                <button
                  type="button"
                  disabled={forkMode !== null}
                  onClick={() => setForkTarget(null)}
                  className="rounded-full px-4 py-2 text-[14px] text-text-primary transition-colors hover:bg-sidebar-hover disabled:cursor-not-allowed disabled:opacity-50"
                >
                  取消
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </aside>
  );
}
