import React, { useCallback, useEffect, useRef, useState } from "react";
import type { MvBlindItem, MvDashboard } from "@acp/contract/video";
import { Alert, Button, EmptyState, Loading, Page, PageHeader } from "../../design-system/index.ts";
import { fetchRuntimePage } from "../../runtime-page-fetch.ts";
import { RUNTIME_API_BASE } from "../../runtime-api.ts";
import { Review, Pair, type Submit } from "./Blind.tsx";
import "../../home-surface.css";
import "./mv-eval.css";

const Dashboard = React.lazy(() => import("./Dashboard.tsx").then(m => ({ default: m.Dashboard })));

async function request<T>(path: string, payload?: object): Promise<T> {
  const response = await fetchRuntimePage(RUNTIME_API_BASE + "/mv-eval/" + path, {
    method: payload ? "POST" : "GET", cache: "no-store", signal: AbortSignal.timeout(30000),
    ...(payload && { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }),
  });
  if (response.status === 403) throw Error("页面凭证未生效，请从本机网页进入。");
  if (response.status === 409) throw Error("当前修订或封卷状态已变，请刷新后核对。");
  if (!response.ok) throw Error("无法完成请求，请核对时间码、素材和本地服务后重试。");
  return response.json();
}

export default function MvEval() {
  const [item, setItem] = useState<MvBlindItem>();
  const [data, setData] = useState<MvDashboard>();
  const [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const pending = useRef(false), counter = useRef(0);
  const refresh = useCallback(async (selected?: string) => {
    const current = ++counter.current;
    setError(""); setData(undefined);
    try {
      const next = await request<MvBlindItem>("get_blind_item");
      if (current !== counter.current) return;
      setItem(next);
      if (next.stage === "revealed") {
        const result = await request<MvDashboard>("snapshot/" + encodeURIComponent(selected ?? next.snapshot_id));
        if (current === counter.current) setData(result);
      }
    } catch (e) {
      if (current === counter.current) setError((e as Error).message);
    }
  }, []);
  useEffect(() => { void refresh(); return () => { counter.current++; }; }, [refresh]);
  useEffect(() => {
    if (item?.stage !== "revealed") return;
    const hide = () => { counter.current++; setData(undefined); };
    const sync = () => { if (document.hidden) hide(); else void refresh(); };
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", sync);
    // A newly admitted blind batch invalidates a previously opened report.
    const timer = window.setInterval(async () => {
      if (document.hidden || pending.current) return;
      const version = counter.current;
      try {
        const next = await request<MvBlindItem>("get_blind_item");
        if (version === counter.current && next.stage !== "revealed") {
          hide(); setItem(next);
        }
      } catch {
        if (version === counter.current) { hide(); setError("无法确认封卷状态，看板已隐藏。请刷新。"); }
      }
    }, 5000);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("pageshow", sync);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("pagehide", hide);
    };
  }, [item?.stage, refresh]);
  const submit: Submit = async (op, payload) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true); setError("");
    try {
      await request(op, { event_id: crypto.randomUUID(), payload });
      setItem(undefined); setData(undefined);
      await refresh(op === "record_owner_decision" ? data?.snapshot.snapshot_id : undefined);
      window.scrollTo(0, 0);
    } catch (e) {
      setError((e as Error).message + " 如提交后连接中断，请先刷新核对。");
    } finally { pending.current = false; setBusy(false); }
  };
  return <main><Page className="mv-eval">
    <PageHeader title="MV 审片台" subtitle={item?.stage === "pair" ? "成对盲测" : item?.stage === "review" ? "匿名首评" :
      item?.stage === "revealed" && data ? "已解盲" : "本机离线"}
      actions={<><a className="ds-btn is-sm" href="/evaluations">返回评测</a>
        <Button size="sm" disabled={busy} onClick={() => refresh()}>刷新</Button></>} />
    {error && <Alert tone="danger" title="操作未确认">{error}</Alert>}
    {(!item || (item.stage === "revealed" && !data)) && !error && <Loading block label="正在读取封卷进度…" />}
    {item?.stage === "waiting" && <EmptyState title="暂无可评批次" hint="等待本批样片注册并提交离线回执后刷新。" />}
    {item?.stage === "review" && <Review key={item.blind_id} id={item.blind_id} submit={submit} busy={busy} />}
    {item?.stage === "pair" && <Pair key={item.pair_id} item={item} submit={submit} busy={busy} />}
    {item?.stage === "sealed" && <EmptyState title="本批已无待评项目" hint="确认后解盲，生成不可修改的本批快照。"
      action={<Button variant="primary" busy={busy} onClick={() => submit("materialize_snapshot", {
        session_id: item.session_id, calibration_version: "cal.1.0.0",
      })}>解盲并生成快照</Button>} />}
    {item?.stage === "revealed" && data && <React.Suspense fallback={<Loading label="正在打开看板…" />}>
      <Dashboard key={data.snapshot.snapshot_id} data={data} submit={submit} busy={busy} choose={refresh} />
    </React.Suspense>}
  </Page></main>;
}
