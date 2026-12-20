import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { SaasError } from '@nopear/core';
import { engine, saasClient, useEngine } from '../engine';
import { getDesktopBridge, isDesktopApp } from '../lib/desktop';
import { isChromeExtension, onExtensionEvent, syncExtensionAuthFromWebTab } from '../lib/extension';
import { issueLoginNonce } from '../lib/loginNonce';

const RETURN_KEY = 'nopear.loginReturn';
/** Shown when SaaS refuses a login because the email is not on the login allowlist. */
export const NOT_ALLOWED_MESSAGE = '该账号不在白名单，请联系管理员';
/** Signed in from outside the allowlist: an access request was filed for an admin to approve. */
export const ACCESS_PENDING_MESSAGE = '已提交加入申请，等管理员批准后重新登录即可';

function loginError(e: unknown): string {
  if (e instanceof SaasError && e.status === 403 && e.code === 'forbidden') return NOT_ALLOWED_MESSAGE;
  return e instanceof Error ? e.message : String(e);
}

export function LoginPage() {
  const search = useSearch({ from: '/login' });
  const navigate = useNavigate();
  const saasUrl = useEngine((s) => s.saasUrl);
  const config = useQuery({ queryKey: ['saas-config', saasUrl], queryFn: () => saasClient().config() });
  const desktop = isDesktopApp();
  const extension = isChromeExtension();
  const [urlDraft, setUrlDraft] = useState(saasUrl);
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [extHint, setExtHint] = useState<string | null>(null);

  useEffect(() => {
    setUrlDraft(saasUrl);
  }, [saasUrl]);

  const after = () => {
    // href (not `to`) so the query string of e.g. /claim?w=..&t=.. survives login.
    void navigate({ href: safeReturnPath(search.redirect) });
  };

  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    return bridge.onCommand((cmd) => {
      if (cmd.type !== 'deep-link') return;
      const p = cmd.parsed;
      if (p.kind === 'auth') {
        setBusy(true);
        setErr(null);
        engine
          .completeLogin(p.token)
          .then(() => after(), (e) => setErr(loginError(e)))
          .finally(() => setBusy(false));
      } else if (p.kind === 'auth-error') {
        setErr(p.error === 'access_pending' ? ACCESS_PENDING_MESSAGE : NOT_ALLOWED_MESSAGE);
      }
    });
  }, []);

  useEffect(() => {
    if (!extension) return;
    let cancelled = false;
    const finishToken = (token: string) => {
      if (cancelled || !token) return;
      setBusy(true);
      setErr(null);
      setExtHint(null);
      engine
        .completeLogin(token)
        .then(() => {
          if (!cancelled) after();
        }, (e) => {
          if (!cancelled) setErr(loginError(e));
        })
        .finally(() => {
          if (!cancelled) setBusy(false);
        });
    };
    void syncExtensionAuthFromWebTab(saasUrl, false).then((res) => {
      if (res.token) finishToken(res.token);
    });
    const off = onExtensionEvent((ev) => {
      if (ev.kind === 'auth-token' && ev.token) {
        finishToken(ev.token);
      }
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [extension, saasUrl]);

  const applyCustomSaasUrl = async () => {
    const cleaned = urlDraft.trim().replace(/\/+$/, '');
    if (!cleaned || cleaned === saasUrl) return;
    await engine.setSaasUrl(cleaned);
  };

  const google = () => {
    if (desktop) {
      const target = saasClient().googleStartUrl('nopear://auth');
      void getDesktopBridge()?.openExternal(target);
      return;
    }
    if (extension) {
      setErr(null);
      setExtHint('正在检查已登录的网页会话…');
      void syncExtensionAuthFromWebTab(saasUrl, true).then((res) => {
        if (res.token) {
          setBusy(true);
          setExtHint(null);
          engine
            .completeLogin(res.token)
            .then(() => after(), (e) => setErr(loginError(e)))
            .finally(() => setBusy(false));
        } else if (res.openedTab) {
          setExtHint('已在新标签页打开登录页，完成登录后侧栏会自动同步上线。');
        } else {
          setExtHint(null);
        }
      });
      return;
    }
    const back = safeReturnPath(search.redirect);
    if (back !== '/') sessionStorage.setItem(RETURN_KEY, back);
    const n = issueLoginNonce(); // CSRF guard: callback only accepts a token for a login this tab started
    location.href = saasClient().googleStartUrl(`${location.origin}/auth/callback?n=${encodeURIComponent(n)}`);
  };
  const dev = async () => {
    setBusy(true); setErr(null);
    try { await engine.loginDev(email.trim()); after(); } catch (e) { setErr(loginError(e)); } finally { setBusy(false); }
  };

  return (
    <div className="relative flex h-full items-center justify-center bg-zinc-50 p-6 dark:bg-zinc-950">
      {desktop && <div className="app-drag fixed inset-x-0 top-0 h-[33px]" />}
      <div className="w-full max-w-sm">
        <div className="mb-8 flex items-center gap-2.5">
          <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" className="h-9 w-9 shrink-0" />
          <div>
            <div className="text-[15px] font-semibold">NoPear</div>
            <div className="muted text-xs">远程派活给你的每一台机器</div>
          </div>
        </div>
        <div className="card space-y-4 p-6 shadow-sm">
          <h1 className="text-base font-semibold">登录</h1>
          {(desktop || extension) && (
            <div className="space-y-1.5">
              <label className="muted block text-xs">SaaS 服务地址</label>
              <div className="flex gap-1.5">
                <input
                  className="input font-mono text-xs"
                  value={urlDraft}
                  onChange={(e) => setUrlDraft(e.target.value)}
                  onBlur={() => void applyCustomSaasUrl()}
                  onKeyDown={(e) => { if (e.key === 'Enter') void applyCustomSaasUrl(); }}
                  placeholder="https://nopear.dev"
                />
              </div>
            </div>
          )}
          {config.isError && <p className="text-sm text-red-600">无法连接 SaaS：{String(config.error)}</p>}
          {config.data?.googleEnabled && (
            <button className="btn-primary w-full justify-center py-2" onClick={google}>使用 Google 登录</button>
          )}
          {config.data?.devLogin && (
            <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); void dev(); }}>
              <label className="muted block text-xs">开发登录（SAAS_DEV_LOGIN）</label>
              <input className="input" type="email" required placeholder="you@example.com" value={email} onChange={(e) => setEmail(e.target.value)} />
              <button className="btn-ghost w-full justify-center border panel" disabled={busy || !email}>{busy ? '登录中…' : '开发登录'}</button>
            </form>
          )}
          {config.data && !config.data.googleEnabled && !config.data.devLogin && <p className="muted text-sm">SaaS 未启用任何登录方式。</p>}
          {extHint && <p className="text-xs text-emerald-600 dark:text-emerald-400">{extHint}</p>}
          {err && <p className="text-sm text-red-600">{err}</p>}
        </div>
        <p className="muted mt-4 text-center text-xs">SaaS：{saasUrl}</p>
      </div>
    </div>
  );
}

/** Only same-origin relative paths ("/x", not "//host" or "/\\host"), never back to /login. Fallback "/". */
export function safeReturnPath(back: string | null | undefined): string {
  if (!back || !back.startsWith('/') || back.startsWith('//') || back.startsWith('/\\')) return '/';
  try {
    const u = new URL(back, location.origin);
    if (u.origin !== location.origin || u.pathname.startsWith('/login')) return '/';
    return u.pathname + u.search + u.hash;
  } catch {
    return '/';
  }
}

export function takeLoginReturn(): string {
  const v = sessionStorage.getItem(RETURN_KEY);
  sessionStorage.removeItem(RETURN_KEY);
  return safeReturnPath(v);
}
