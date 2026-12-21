import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/router';
import { api, get, post, refresh, session } from './api';

export interface User {
  id: number;
  username: string;
  displayName: string;
  employeeId: number | null;
  roles: string[];
  permissions: string[];
  mustChangePassword: boolean;
  mfaEnabled?: boolean;
}
export interface Org { id: number; code: string; name: string; currency: string; timezone: string }
export interface Notice { id: number; category: string; title: string; body?: string; link?: string; readAt?: string | null; createdAt?: string }

interface AuthState {
  ready: boolean;
  user: User | null;
  orgs: Org[];
  org: Org | null;
  setOrg: (id: number) => void;
  can: (...perms: string[]) => boolean;
  /** Resolves to a token for the code step when two-step sign-in is on, otherwise null. */
  login: (username: string, password: string) => Promise<{ mfaToken: string } | null>;
  verifyMfa: (mfaToken: string, code: string) => Promise<{ recoveryCodesLeft: number }>;
  logout: () => Promise<void>;
  reload: () => Promise<void>;
  notices: Notice[];
  unread: number;
  markAllRead: () => Promise<void>;
}

const Ctx = createContext<AuthState | null>(null);
export const useAuth = () => useContext(Ctx)!;

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const [ready, setReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [orgs, setOrgs] = useState<Org[]>([]);
  const [orgId, setOrgId] = useState<number | null>(null);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [unread, setUnread] = useState(0);
  const ws = useRef<WebSocket | null>(null);

  const loadMe = useCallback(async () => {
    const me = await get('/auth/me');
    setUser({ ...me.user });
    setOrgs(me.organizations);
    const saved = session.savedOrg();
    const pick = me.organizations.find((o: Org) => o.id === saved) || me.organizations[0] || null;
    session.setOrg(pick ? pick.id : null);
    setOrgId(pick ? pick.id : null);
  }, []);

  const loadNotices = useCallback(async () => {
    try {
      const n = await get('/notifications');
      setNotices(n.data);
      setUnread(n.unread);
    } catch { /* not critical */ }
  }, []);

  const connect = useCallback(() => {
    if (typeof window === 'undefined' || !session.getToken()) return;
    if (ws.current) ws.current.close();
    const sock = new WebSocket(`${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws`);
    sock.onopen = () => sock.send(JSON.stringify({ type: 'auth', token: session.getToken() }));
    sock.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.type === 'notification') {
        setNotices((prev) => [{ ...msg, readAt: null }, ...prev].slice(0, 100));
        setUnread((u) => u + 1);
      }
    };
    sock.onclose = (e) => {
      // Reconnect after drops; 4001 means the token was rejected, so refresh first.
      if (ws.current === sock) setTimeout(() => { if (ws.current === sock) (e.code === 4001 ? refresh().then(connect) : connect()); }, 5000);
    };
    ws.current = sock;
  }, []);

  useEffect(() => {
    session.onLost(() => {
      setUser(null);
      router.replace('/login');
    });
    (async () => {
      const r = await refresh().catch(() => null);
      if (r) {
        await loadMe();
        await loadNotices();
        connect();
      }
      setReady(true);
    })();
    return () => { if (ws.current) { const s = ws.current; ws.current = null; s.close(); } };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const begin = async (accessToken: string) => {
    session.setToken(accessToken);
    await loadMe();
    await loadNotices();
    connect();
  };
  const login = async (username: string, password: string) => {
    const r = await api('POST', '/auth/login', { username, password });
    if (r.mfaRequired) return { mfaToken: r.mfaToken as string };
    await begin(r.accessToken);
    return null;
  };
  const verifyMfa = async (mfaToken: string, code: string) => {
    const r = await api('POST', '/auth/mfa/verify', { mfaToken, code });
    await begin(r.accessToken);
    return { recoveryCodesLeft: r.recoveryCodesLeft as number };
  };
  const logout = async () => {
    await post('/auth/logout').catch(() => null);
    session.setToken(null);
    if (ws.current) { const s = ws.current; ws.current = null; s.close(); }
    setUser(null);
    router.replace('/login');
  };
  const setOrg = (id: number) => {
    session.setOrg(id);
    setOrgId(id);
  };
  const markAllRead = async () => {
    await post('/notifications/read', {});
    setUnread(0);
    setNotices((n) => n.map((x) => ({ ...x, readAt: x.readAt || new Date().toISOString() })));
  };
  const can = (...perms: string[]) => !!user && perms.some((p) => user.permissions.includes(p));

  return (
    <Ctx.Provider value={{ ready, user, orgs, org: orgs.find((o) => o.id === orgId) || null, setOrg, can, login, verifyMfa, logout, reload: loadMe,
      notices, unread, markAllRead }}>
      {children}
    </Ctx.Provider>
  );
}
