"use client";

// 저장소: 서버(Neon Postgres)에 있는 상태 중 내 역할에 맞는 부분을 받아 쓴다.
// 변경은 작업(action) 단위로 서버에 보내고, 서버가 권한을 확인한 뒤 저장한다.
// 화면에는 같은 작업을 먼저 반영해 두고, 서버 결과로 다시 맞춘다.
// 다른 기기에서 바꾼 내용과 웹훅으로 들어온 DB는 몇 초마다 다시 받아온다.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { SignupInput } from "./accounts";
import { runAction, type Action } from "./actions";
import type { Advertiser, Assignment, DefectReason, Lead, MemberStatus, Partner, Session, Settings, State } from "./types";

// 예전 버전이 브라우저 저장소에 두던 로그인 정보 (이제는 HttpOnly 쿠키만 쓰므로 지운다)
const LEGACY_SESSION_KEY = "dbeottae:session";
const POLL_MS = 4000;

type Result = string | null;

/** 관리자 화면 알림 (서버 alerts 표 한 줄) */
export interface AdminAlert {
  id: number;
  at: string;
  level: "error" | "warn" | "info";
  source: string;
  message: string;
  read_at: string | null;
}

interface Store {
  state: State;
  /** 서버에서 상태를 한 번이라도 받았는지 (받기 전에는 빈 상태로 그린다) */
  ready: boolean;
  session: Session | null;
  now: Date;
  /** 관리자에게만: 읽지 않은 알림 */
  alerts: AdminAlert[];
  /** 로그인 토큰을 붙여 관리자 API를 부른다 */
  api: <T>(path: string, body?: unknown) => Promise<{ ok: boolean; data: T }>;
  markAlertsRead: (ids: number[] | "all") => Promise<void>;
  /** 아이디 하나로 로그인하고, 계정 종류(광고주·영업자·관리자)에 맞는 화면으로 보낸다. */
  login: (loginId: string, password: string) => Promise<{ error: string } | { role: Session["role"] }>;
  logout: () => void;
  /** 세금계산서면 사업자등록증 파일(bizFile)을 같이 보낸다. */
  signupAdvertiser: (a: SignupInput, bizFile?: File) => Promise<Result>;
  changeMyPassword: (current: string, next: string) => Promise<Result>;
  setPassword: (kind: "advertiser" | "partner" | "admin", id: string, password: string) => Result;
  createPartner: (p: Pick<Partner, "loginId" | "password" | "name" | "phone">) => Result;
  setReceiving: (advertiserId: string, on: boolean) => Result;
  requestDeposit: (advertiserId: string, amount: number, depositor: string) => Result;
  updateAssignment: (id: string, patch: Partial<Pick<Assignment, "consult" | "memo">>) => void;
  addMemo: (id: string, text: string) => void;
  reportDefect: (assignmentId: string, reason: DefectReason, fileName?: string) => Result;
  approveMember: (kind: "advertiser" | "partner", id: string, ok: boolean) => void;
  setMemberStatus: (kind: "advertiser" | "partner", id: string, status: MemberStatus) => void;
  handleDeposit: (id: string, ok: boolean) => void;
  /** 입금 건의 세금계산서·현금영수증 발행 상태 (대기 ↔ 발행완료) */
  setReceiptStatus: (depositId: string, issued: boolean) => void;
  /** 발행 파일(PDF·PNG·JPG) 첨부 / 삭제. 실패하면 안내 문구를 돌려준다. */
  attachReceiptFile: (depositId: string, file: File) => Promise<Result>;
  removeReceiptFile: (depositId: string) => Promise<Result>;
  /** 불량 신청 통화 녹음을 올린다 (광고주). */
  attachDefectFile: (assignmentId: string, file: File) => Promise<Result>;
  /** 광고주 사업자등록증을 관리자가 올리거나 바꾼다. */
  attachBizFile: (advertiserId: string, file: File) => Promise<Result>;
  handleDefect: (id: string, ok: boolean, rejectReason?: string) => void;
  assignWaiting: (leadId: string, advertiserId: string) => Result;
  assignWaitingToGroup: (leadId: string, groupId: string) => Result;
  simulateLead: (lead?: Partial<Lead>) => void;
  deleteLead: (id: string) => Result;
  updateAdvertiser: (id: string, patch: Partial<Advertiser>) => void;
  adjustWallet: (advertiserId: string, amount: number, note: string) => void;
  createAdmin: (loginId: string, password: string, name: string) => Result;
  deleteAdmin: (id: string) => void;
  updateSettings: (patch: Partial<Settings>) => void;
  addGroup: () => void;
  removeGroup: (id: string) => void;
  setGroupAdvertiser: (groupId: string, advertiserId?: string) => void;
  moveGroup: (groupId: string, dir: -1 | 1) => void;
  resetDemo: () => void;
}

const Ctx = createContext<Store | null>(null);

/** 서버에서 상태를 받기 전의 빈 상태. 이 상태로도 화면을 먼저 그려서 검색 로봇이 내용을 읽을 수 있게 한다. */
const EMPTY: State = {
  version: 0,
  advertisers: [],
  partners: [],
  admins: [],
  leads: [],
  assignments: [],
  wallet: [],
  deposits: [],
  defects: [],
  groups: [],
  settings: {
    price: 44000,
    minCharge: 440000,
    dailyLimit: 3,
    offLockHours: 24,
    weekendStop: true,
    paused: false,
    bankAccount: { bank: "", number: "", holder: "" },
    solapi: { channel: "", pfId: "", sender: "", templateInquiry: "", templateStats: "", statsPhone: "", enabled: false, statsEnabled: false },
    connections: [],
  },
};


const json = { "content-type": "application/json" };
const OFFLINE = "서버에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.";

export function StoreProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<State>(EMPTY);
  const [ready, setReady] = useState(false);
  const readyRef = useRef(false);
  const [session, setSession] = useState<Session | null>(null);
  const [now, setNow] = useState(() => new Date());
  const [alerts, setAlerts] = useState<AdminAlert[]>([]);
  const stateRef = useRef<State>(EMPTY);
  const sessionRef = useRef<Session | null>(null);
  // 작업은 한 번에 하나씩 보낸다. 보내는 중에는 받아온 상태로 화면을 덮지 않는다.
  const queue = useRef<Promise<void>>(Promise.resolve());
  const pending = useRef(0);

  // 로그인 토큰은 HttpOnly 쿠키로 자동으로 붙는다. 화면 코드는 토큰을 볼 수 없다.
  const headers = useCallback(() => ({ ...json }), []);

  const saveSession = useCallback((s: Session | null) => {
    sessionRef.current = s;
    setSession(s);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/state", { headers: headers(), cache: "no-store" });
      if (!res.ok) return;
      const body = (await res.json()) as { data: State; alerts?: AdminAlert[]; me: Session | null };
      if (body.me?.role !== sessionRef.current?.role || body.me?.id !== sessionRef.current?.id) saveSession(body.me);
      setAlerts(body.alerts ?? []);
      if (pending.current > 0) return;
      stateRef.current = body.data;
      setState(body.data);
      readyRef.current = true;
      setReady(true);
    } catch {}
  }, [headers, saveSession]);

  useEffect(() => {
    try {
      localStorage.removeItem(LEGACY_SESSION_KEY);
    } catch {}
    refresh();
    const poll = setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, POLL_MS);
    const onFocus = () => refresh();
    window.addEventListener("focus", onFocus);
    const t = setInterval(() => setNow(new Date()), 15_000);
    // 아직 서버로 보내지 못한 작업(메모 저장 등)이 있으면 새로고침·창 닫기 전에 브라우저가 한 번 묻는다.
    const onLeave = (e: BeforeUnloadEvent) => {
      if (pending.current > 0) {
        e.preventDefault();
        e.returnValue = ""; // 예전 브라우저용
      }
    };
    window.addEventListener("beforeunload", onLeave);
    return () => {
      clearInterval(poll);
      clearInterval(t);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("beforeunload", onLeave);
    };
  }, [refresh]);

  /** 작업 1건: 화면에 먼저 반영하고 서버로 보낸다. 규칙에 걸리면 바로 오류 문구를 돌려준다. */
  const act = useCallback(
    (action: Action): Result => {
      const who = sessionRef.current;
      if (!who || !readyRef.current) return "다시 로그인해 주세요.";
      const local = runAction(stateRef.current, who, action);
      if ("error" in local) return local.error;
      stateRef.current = local.state;
      setState(local.state);
      pending.current++;
      queue.current = queue.current.then(async () => {
        try {
          const res = await fetch("/api/action", { method: "POST", headers: headers(), body: JSON.stringify(action) });
          if (res.status === 401) saveSession(null);
          else if (!res.ok) window.alert(((await res.json()) as { error?: string }).error ?? "저장하지 못했습니다.");
        } catch {
          window.alert(OFFLINE);
        } finally {
          pending.current--;
        }
        // 서버에 저장된 결과로 다시 맞춘다 (실패했으면 되돌아간다).
        await refresh();
      });
      return null;
    },
    [headers, refresh, saveSession],
  );

  const store = useMemo<Store>(() => {
    const run = (a: Action) => {
      act(a);
    };
    const api = async <T,>(path: string, body?: unknown) => {
      try {
        const res = await fetch(path, body === undefined ? { headers: headers(), cache: "no-store" } : { method: "POST", headers: headers(), body: JSON.stringify(body) });
        return { ok: res.ok, data: (await res.json()) as T };
      } catch {
        return { ok: false, data: { error: OFFLINE } as T };
      }
    };
    return {
      state,
      ready,
      session,
      now,
      alerts,
      api,
      async markAlertsRead(ids) {
        await api("/api/admin/alerts", { ids });
        await refresh();
      },
      async login(loginId, password) {
        try {
          const res = await fetch("/api/login", { method: "POST", headers: json, body: JSON.stringify({ loginId, password }) });
          const body = (await res.json()) as { error?: string; role: Session["role"]; id: string };
          if (!res.ok || body.error) return { error: body.error ?? "로그인하지 못했습니다." };
          saveSession({ role: body.role, id: body.id });
          await refresh();
          return { role: body.role };
        } catch {
          return { error: OFFLINE };
        }
      },
      logout() {
        saveSession(null);
        fetch("/api/logout", { method: "POST" }).finally(() => refresh());
      },
      async signupAdvertiser(a, bizFile) {
        try {
          const form = new FormData();
          form.append("data", JSON.stringify(a));
          if (bizFile) form.append("file", bizFile);
          const res = await fetch("/api/signup", { method: "POST", body: form });
          if (res.status === 413) return "파일이 너무 큽니다. 4MB 이하로 올려 주세요.";
          if (res.ok) return null;
          return ((await res.json()) as { error?: string }).error ?? "가입 신청을 보내지 못했습니다.";
        } catch {
          return OFFLINE;
        }
      },
      async changeMyPassword(current, next) {
        try {
          const res = await fetch("/api/password", { method: "POST", headers: headers(), body: JSON.stringify({ current, next }) });
          const body = (await res.json()) as { error?: string };
          if (!res.ok) return body.error ?? "비밀번호를 바꾸지 못했습니다.";
          // 다른 기기의 로그인은 끊기고, 지금 기기는 서버가 새로 준 쿠키로 이어간다.
          return null;
        } catch {
          return OFFLINE;
        }
      },
      setPassword: (kind, id, password) => act({ type: "setPassword", kind, id, password }),
      createPartner: (p) => act({ type: "createPartner", ...p }),
      setReceiving: (advertiserId, on) => act({ type: "setReceiving", advertiserId, on }),
      requestDeposit: (advertiserId, amount, depositor) => act({ type: "requestDeposit", advertiserId, amount, depositor }),
      updateAssignment: (id, patch) => run({ type: "updateAssignment", id, patch }),
      addMemo: (id, text) => run({ type: "addMemo", id, text }),
      reportDefect: (assignmentId, reason, fileName) => act({ type: "reportDefect", assignmentId, reason, fileName }),
      approveMember: (kind, id, ok) => run({ type: "approveMember", kind, id, ok }),
      setMemberStatus: (kind, id, status) => run({ type: "setMemberStatus", kind, id, status }),
      handleDeposit: (id, ok) => run({ type: "handleDeposit", id, ok }),
      setReceiptStatus: (depositId, issued) => run({ type: "setReceiptStatus", depositId, issued }),
      async attachReceiptFile(depositId, file) {
        try {
          const form = new FormData();
          form.append("deposit", depositId);
          form.append("file", file);
          // multipart는 브라우저가 content-type(경계값 포함)을 직접 정하게 둔다.
          const res = await fetch("/api/receipt-file", { method: "POST", body: form });
          if (!res.ok) return ((await res.json().catch(() => ({}))) as { error?: string }).error ?? "파일을 올리지 못했습니다.";
          await refresh();
          return null;
        } catch {
          return OFFLINE;
        }
      },
      async attachDefectFile(assignmentId, file) {
        try {
          const form = new FormData();
          form.append("assignment", assignmentId);
          form.append("file", file);
          const res = await fetch("/api/defect-file", { method: "POST", body: form });
          if (!res.ok) return ((await res.json().catch(() => ({}))) as { error?: string }).error ?? "녹음 파일을 올리지 못했습니다.";
          return null;
        } catch {
          return OFFLINE;
        }
      },
      async attachBizFile(advertiserId, file) {
        try {
          const form = new FormData();
          form.append("advertiser", advertiserId);
          form.append("file", file);
          const res = await fetch("/api/biz-file", { method: "POST", body: form });
          if (!res.ok) return ((await res.json().catch(() => ({}))) as { error?: string }).error ?? "파일을 올리지 못했습니다.";
          await refresh();
          return null;
        } catch {
          return OFFLINE;
        }
      },
      async removeReceiptFile(depositId) {
        try {
          const res = await fetch(`/api/receipt-file?deposit=${encodeURIComponent(depositId)}`, { method: "DELETE" });
          if (!res.ok) return ((await res.json().catch(() => ({}))) as { error?: string }).error ?? "파일을 지우지 못했습니다.";
          await refresh();
          return null;
        } catch {
          return OFFLINE;
        }
      },
      handleDefect: (id, ok, rejectReason) => run({ type: "handleDefect", id, ok, rejectReason }),
      assignWaiting: (leadId, advertiserId) => act({ type: "assignWaiting", leadId, advertiserId }),
      assignWaitingToGroup: (leadId, groupId) => act({ type: "assignWaitingToGroup", leadId, groupId }),
      deleteLead: (id) => act({ type: "deleteLead", id }),
      simulateLead(partial) {
        const names = ["김도현", "이수아", "박시우", "최예린", "정우진", "강하린", "조민재", "윤채원"];
        const cars = ["현대 그랜저", "기아 K8", "제네시스 G80", "기아 스포티지", "현대 팰리세이드", "기아 EV9", "BMW X3"];
        const pick = <T,>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)];
        const n = () => String(Math.floor(1000 + Math.random() * 9000));
        const car = partial?.car ?? pick(cars);
        run({
          type: "simulateLead",
          lead: {
            id: "",
            name: pick(names),
            phone: `010-${n()}-${n()}`,
            car,
            brand: car.split(" ")[0],
            memo: pick(["", "48개월 무보증 희망", "법인 명의 문의", "빠른 출고 원함"]) || undefined,
            site: pick(["메타", "인스타그램", "페이스북"]),
            pageName: pick(["장기렌트 특가", "신차 즉시출고", "전기차 장기렌트"]),
            term: pick(["그랜저_특가_01", "즉시출고_영상_02", "EV_혜택_03"]),
            createdAt: "",
            status: "waiting",
            ...partial,
          },
        });
      },
      updateAdvertiser: (id, patch) => run({ type: "updateAdvertiser", id, patch }),
      adjustWallet: (advertiserId, amount, note) => run({ type: "adjustWallet", advertiserId, amount, note }),
      createAdmin: (loginId, password, name) => act({ type: "createAdmin", loginId, password, name }),
      deleteAdmin: (id) => run({ type: "deleteAdmin", id }),
      updateSettings: (patch) => run({ type: "updateSettings", patch }),
      addGroup: () => run({ type: "addGroup" }),
      removeGroup: (id) => run({ type: "removeGroup", id }),
      setGroupAdvertiser: (groupId, advertiserId) => run({ type: "setGroupAdvertiser", groupId, advertiserId }),
      moveGroup: (groupId, dir) => run({ type: "moveGroup", groupId, dir }),
      resetDemo() {
        fetch("/api/reset", { method: "POST", headers: headers() })
          .then(async (res) => {
            if (!res.ok) window.alert(((await res.json()) as { error?: string }).error ?? "초기화하지 못했습니다.");
          })
          .finally(() => refresh());
      },
    };
  }, [state, ready, session, now, alerts, act, headers, refresh, saveSession]);

  return <Ctx.Provider value={store}>{children}</Ctx.Provider>;
}

export function useStore() {
  const s = useContext(Ctx);
  if (!s) throw new Error("StoreProvider 밖에서 useStore를 썼습니다.");
  return s;
}
