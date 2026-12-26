import { useState } from 'react';
import type { FormEvent } from 'react';
import { Sparkles } from 'lucide-react';
import type { User } from '../types';

interface LoginPageProps {
  onLogin: (user: User) => void;
  /** 顶部提示（比如改完密码后回到登录页时的说明） */
  notice?: string;
}

const PHONE_RE = /^1[3-9]\d{9}$/;

export default function LoginPage({ onLogin, notice }: LoginPageProps) {
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const cleanPhone = phone.replace(/\D/g, '');
    if (!PHONE_RE.test(cleanPhone)) {
      setError('请输入正确的 11 位手机号');
      return;
    }
    if (!password) {
      setError('请输入密码');
      return;
    }
    setError('');
    setSubmitting(true);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: cleanPhone, password }),
      });
      const data = (await res.json().catch(() => null)) as
        | { user?: User; detail?: string }
        | null;
      if (!res.ok || !data?.user) {
        setError(data?.detail || '登录失败，请稍后再试');
        return;
      }
      onLogin(data.user);
    } catch {
      setError('网络异常，请检查服务是否已启动');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex h-full w-full items-center justify-center bg-app-bg px-4">
      <div className="w-full max-w-[360px]">
        <div className="mb-7 flex flex-col items-center">
          <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-[#0d0d0d] text-white">
            <Sparkles size={22} strokeWidth={1.8} />
          </div>
          <h1 className="text-[22px] font-semibold text-text-primary">登录</h1>
          <p className="mt-1 text-[14px] text-text-tertiary">输入手机号和密码继续聊天</p>
        </div>

        {notice && (
          <div className="mb-4 rounded-xl bg-[#eef7f2] px-3.5 py-2.5 text-[13px] leading-5 text-[#1c7a55]">
            {notice}
          </div>
        )}

        <form onSubmit={handleSubmit} noValidate>
          <label className="mb-1.5 block text-[13px] font-medium text-text-secondary" htmlFor="login-phone">
            手机号
          </label>
          <input
            id="login-phone"
            name="phone"
            type="tel"
            inputMode="numeric"
            autoComplete="username"
            maxLength={11}
            placeholder="11 位手机号"
            value={phone}
            autoFocus
            onChange={(e) => {
              setPhone(e.target.value.replace(/\D/g, ''));
              if (error) setError('');
            }}
            className="mb-4 block h-11 w-full rounded-2xl border border-black/10 bg-white px-4 text-[15px] text-text-primary outline-none transition-colors placeholder-text-tertiary focus:border-black/30"
          />

          <label className="mb-1.5 block text-[13px] font-medium text-text-secondary" htmlFor="login-password">
            密码
          </label>
          <input
            id="login-password"
            name="password"
            type="password"
            autoComplete="current-password"
            placeholder="登录密码"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              if (error) setError('');
            }}
            className="mb-2 block h-11 w-full rounded-2xl border border-black/10 bg-white px-4 text-[15px] text-text-primary outline-none transition-colors placeholder-text-tertiary focus:border-black/30"
          />

          <div className="mb-4 min-h-[20px] text-[13px] text-[#e5484d]">{error}</div>

          <button
            type="submit"
            disabled={submitting}
            className="h-11 w-full rounded-full bg-[#0d0d0d] text-[15px] font-medium text-white transition-colors hover:bg-[#2f2f2f] disabled:cursor-not-allowed disabled:opacity-60"
          >
            {submitting ? '登录中…' : '登录'}
          </button>
        </form>

        <p className="mt-6 text-center text-[13px] leading-5 text-text-tertiary">
          账号由管理员创建，忘记密码请联系管理员重置
        </p>
      </div>
    </div>
  );
}
