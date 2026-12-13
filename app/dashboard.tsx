"use client";
import Link from "next/link";
import AuctionCountdown from "./auction-countdown";
import PurchasesPanel from "./purchases-panel";
import OperationHealthPanel from "./operation-health";
import CompletedAuctionsDeleteDialog from "./completed-auctions-delete-dialog";
import DashboardFreshness from "./dashboard-freshness";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { Session } from "@supabase/supabase-js";
import { createPublicSupabaseClient } from "@/lib/supabase";
import type { Command } from "@/lib/commands";
import {mergeLiveAuction,type LiveAuctionState} from "@/lib/dashboard-state";
import type { Row, Snapshot } from "@/lib/backend";
import { money } from "@/lib/domain";
import { brasiliaInputToIso, formatBrasiliaTime, toBrasiliaInput } from "@/lib/brasilia-time";
import { isAuctionDeleteConfirm, isPurgeFinalPhrase, isPurgeStep1 } from "@/lib/purge";

type Editor = { kind: "CARD" | "PARTICIPANT" | "AUCTION"; row?: Row };
type DispatchStats = { successRate: number | null; sent: number; failed: number; pending: number; windowDays: number } | null;
type Operations = { bot: { workerId:string; status:string; online:boolean; connected:boolean; version:string|null } | null; group: { id:string; name:string } | null; dispatches?: DispatchStats };
const labelStatus: Record<string, string> = { active: "Ativo", suspended: "Suspenso", banned: "Bloqueado", available: "Disponível", archived: "Arquivada", in_auction: "Em leilão", draft: "Rascunho", open: "Aberto", sold: "Vendido", closed: "Sem vencedor", cancelled: "Cancelado" };
const str = (row: Row | undefined, key: string) => String(row?.[key] ?? "");
const price = (value: unknown) => money(value == null ? null : Number(value));
const saleType = (value: unknown) => value === "buyout" ? "Arremate" : value === "highest_bid" ? "Maior lance" : "—";

export default function Dashboard() {
  const [db] = useState(createPublicSupabaseClient);
  const [session, setSession] = useState<Session | null>(null);
  const [ready, setReady] = useState(false);
  const [data, setData] = useState<Snapshot | null>(null);
  const [operations, setOperations] = useState<Operations>({ bot:null, group:null });
  const [role, setRole] = useState("viewer");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [streamConnected, setStreamConnected] = useState(false);
  const [online,setOnline] = useState(true);
  const [refreshing,setRefreshing] = useState(false);
  const [lastUpdatedAt,setLastUpdatedAt] = useState<number|null>(null);
  const [syncFailure,setSyncFailure] = useState("");
  const failedFullRefresh=useRef(false);
  const [selected, setSelected] = useState("");
  const [cardSearch, setCardSearch] = useState("");
  const [participantSearch, setParticipantSearch] = useState("");
  useEffect(() => { setSelected(new URLSearchParams(window.location.search).get("auction") ?? ""); }, []);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [retry, setRetry] = useState<Command | null>(null);
  const [liveAuction, setLiveAuction] = useState<LiveAuctionState|null>(null);
  const [purgeOpen, setPurgeOpen] = useState(false);
  const [deleteCompletedOpen, setDeleteCompletedOpen] = useState(false);
  const [purgeStep1, setPurgeStep1] = useState("");
  const [deleteAuctionOpen, setDeleteAuctionOpen] = useState(false);
  const [deleteAuctionConfirm, setDeleteAuctionConfirm] = useState("");
  const deleteAuctionDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (deleteAuctionOpen && deleteAuctionDialog.current && !deleteAuctionDialog.current.open) deleteAuctionDialog.current.showModal(); }, [deleteAuctionOpen]);
  const [purgeStep2, setPurgeStep2] = useState("");
  const [suspendOpen, setSuspendOpen] = useState(false);
  const [suspendTarget, setSuspendTarget] = useState<Row | null>(null);
  const [suspendChoice, setSuspendChoice] = useState("48h");
  const [suspendCustom, setSuspendCustom] = useState("");
  const suspendDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (suspendOpen && suspendDialog.current && !suspendDialog.current.open) suspendDialog.current.showModal(); }, [suspendOpen]);
  const revision = useRef(0);
  const fullLoadedAt = useRef(0);
  const loadedSelection=useRef<string|null>(null);
  const refreshPending = useRef<Promise<void> | null>(null);
  const identity = useRef<string | null>(null);
  const accessToken = useRef<string | null>(null);
  const mutationLock = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const purgeDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (editor && dialog.current && !dialog.current.open) dialog.current.showModal(); }, [editor]);
  useEffect(() => { if (purgeOpen && purgeDialog.current && !purgeDialog.current.open) purgeDialog.current.showModal(); }, [purgeOpen]);
  useEffect(() => {
    let active = true;
    const syncInitialSession = async () => {
      try {
        const { data } = await db.auth.getSession();
        if (!active) return;
        accessToken.current = data.session?.access_token ?? null;
        setSession(data.session);
        setReady(true);
      } catch {
        if (!active) return;
        setSession(null);
        setReady(true);
      }
    };
    void syncInitialSession();

    const { data: subscription } = db.auth.onAuthStateChange((_event, next) => {
      accessToken.current = next?.access_token ?? null;
      setSession(next); setReady(true);
      if (identity.current !== (next?.user.id ?? null) || !next) {
        revision.current++;
        fullLoadedAt.current=0;
        setData(null);setLiveAuction(null);loadedSelection.current=null;
        setLastUpdatedAt(null);setSyncFailure("");failedFullRefresh.current=false;setStreamConnected(false);setRefreshing(false);
        setRole("viewer");
        setOperations({bot:null,group:null});
        setRetry(null);
        setEditor(null);
      }
      identity.current = next?.user.id ?? null;
    });
    return () => { active = false; subscription.subscription.unsubscribe(); };
  }, [db]);
  const request = useCallback(async (url: string, init?: RequestInit) => {
    const { data: auth } = await db.auth.getSession();
    if (!auth.session) throw new Error("Entre novamente para continuar.");
    return fetch(url, { ...init, headers: { ...init?.headers, Authorization: `Bearer ${auth.session.access_token}` }, cache: "no-store" });
  }, [db]);
  const refresh = useCallback(async (force = true, operationsOnly = false) => {
    if (refreshPending.current) {
      const pendingIdentity = identity.current;
      await refreshPending.current;
      if (identity.current !== pendingIdentity) return;
      if (!force) return;
    }
    if (!force && !operationsOnly && Date.now()-fullLoadedAt.current < 2000 && loadedSelection.current===selected) return;
    if(navigator.onLine===false)return;
    const version = ++revision.current;
    setRefreshing(true);
    const work = (async () => {
      try {
        const response = await request(operationsOnly ? "/api/dashboard?scope=operations" : `/api/dashboard${selected ? `?auction=${encodeURIComponent(selected)}` : ""}`,{signal:AbortSignal.timeout(20_000)});
        const body = await response.json();
        if (version !== revision.current || !accessToken.current) return;
        if (!response.ok) { if ([401, 403].includes(response.status)) { setData(null);setLiveAuction(null);setRole("viewer");setOperations({bot:null,group:null});setLastUpdatedAt(null); fullLoadedAt.current=0; } throw new Error(body.error); }
        if(!operationsOnly&&!body.data)throw new Error("A leitura completa do painel não foi confirmada.");
        if (body.data&&!operationsOnly) {
          const live=body.liveAuction ?? null;
          const next=mergeLiveAuction(body.data as Snapshot,live);
          loadedSelection.current=selected; setLiveAuction(live ?? null); setData(next); fullLoadedAt.current=Date.now();
          setLastUpdatedAt(fullLoadedAt.current);failedFullRefresh.current=false;
        }
        if(!failedFullRefresh.current)setSyncFailure("");
        setRole(body.role); setOperations(body.operations ?? {bot:null,group:null});
      } catch { if (version === revision.current) {if(!operationsOnly)failedFullRefresh.current=true;setSyncFailure("Não foi possível confirmar a atualização. Os dados exibidos podem estar desatualizados.");} }
      finally {if(version===revision.current)setRefreshing(false);}
    })();
    refreshPending.current=work;
    try { await work; } finally { if(refreshPending.current===work)refreshPending.current=null; }
  }, [request, selected]);
  useEffect(() => {
    if (!session) return;
    setOnline(navigator.onLine!==false);
    let timer: ReturnType<typeof setTimeout>;
    const reload = () => { clearTimeout(timer); timer = setTimeout(() => {if(!document.hidden)void refresh();}, 5_000); };
    void refresh(false);
    const channel = db.channel("admin-auctions").on("postgres_changes", { event: "*", schema: "public", table: "auction_events" }, reload).subscribe(status => {
      setStreamConnected(status === "SUBSCRIBED");
      if (status === "SUBSCRIBED") void refresh(false);
    });
    const focusReload = () => { if(!document.hidden)void refresh(false); };
    const offline=()=>setOnline(false);
    const online=()=>{setOnline(true);if(!document.hidden)void refresh(false);};
    window.addEventListener("focus", focusReload);
    document.addEventListener("visibilitychange",focusReload);
    window.addEventListener("offline",offline);window.addEventListener("online",online);
    const fallback = setInterval(() => { if(!document.hidden)void refresh(false, Date.now()-fullLoadedAt.current < 60000); }, 30_000);
    return () => { clearTimeout(timer); clearInterval(fallback); window.removeEventListener("focus", focusReload);document.removeEventListener("visibilitychange",focusReload);window.removeEventListener("offline",offline);window.removeEventListener("online",online); void db.removeChannel(channel); };
  }, [db, session?.user.id, refresh]);
  async function execute(command: Command) {
    if (mutationLock.current) return;
    mutationLock.current = true; setBusy(true); setError(""); setNotice("");
    try {
      const response = await request("/api/commands", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command) });
      const body = await response.json();
      if (!response.ok) {
        if (response.status >= 500) throw new Error(body.error);
        setRetry(null); setError(body.error); await refresh(); return;
      }
      setRetry(null); setEditor(null); setNotice("Operação confirmada pelo banco."); await refresh();
    } catch (e) { setRetry(command); setError(`${e instanceof Error ? e.message : "Falha de rede."} Reenvie a mesma operação para confirmar o resultado com segurança.`); }
    finally { mutationLock.current = false; setBusy(false); }
  }
  function command(type: Command["type"], rest: Partial<Command> = {}) { void execute({ ...rest, type, eventId: crypto.randomUUID() }); }
  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = new FormData(event.currentTarget); setBusy(true); setError("");
    try {
      const { error } = await db.auth.signInWithPassword({ email: String(form.get("email")), password: String(form.get("password")) });
      if (error) setError("Não foi possível entrar. Confira e-mail e senha.");
    } catch { setError("Falha de conexão ao entrar."); } finally { setBusy(false); }
  }
  async function exportExcel() {
    setBusy(true); setError("");
    try {
      const response = await request("/api/export"); if (!response.ok) throw new Error((await response.json()).error);
      const url = URL.createObjectURL(await response.blob()); const a = document.createElement("a"); a.href = url; a.download = "leilao-pokemon.xlsx"; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) { setError(e instanceof Error ? e.message : "Falha na exportação."); } finally { setBusy(false); }
  }
  // P-09 — Baixa de pagamento: marca a compra como paga, tira a entrega de
  // waiting_payment (bot para de mandar lembretes DM) e audita. RPC
  // idempotente por estado — clicar duas vezes não duplica nada.
  async function markPurchasePaid(purchaseId: string) {
    if (mutationLock.current) return;
    mutationLock.current = true; setBusy(true); setError(""); setNotice("");
    try {
      const response = await request("/api/purchases/paid", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ purchaseId }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error);
      setNotice(body.data?.already_paid ? "Pagamento já estava marcado." : "✔ Pagamento marcado como recebido — os lembretes do bot param.");
      await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : "Falha ao marcar pagamento."); }
    finally { mutationLock.current = false; setBusy(false); }
  }
  // Backup dos dados em JSON (mesma fonte da cópia diária automática do bot):
  // o download exige Authorization, então é fetch+blob e não um <a> direto.
  async function downloadBackup() {
    setBusy(true); setError(""); setNotice("Preparando o backup. Aguarde a geração do link privado…");
    try {
      const response = await request("/api/admin/backup");
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(body?.error ?? "O serviço de backup não respondeu. Tente novamente em alguns instantes.");
      if (!body?.downloadUrl || !/^https:\/\//.test(body.downloadUrl)) throw new Error("O link do backup não foi gerado.");
      const a = document.createElement("a"); a.href = body.downloadUrl; a.download = body.filename; a.rel = "noreferrer";
      document.body.appendChild(a); a.click(); a.remove();
      setNotice("Download dos dados iniciado. O link privado expira em dois minutos. As imagens precisam do pacote de recuperação separado.");
    } catch (e) { setNotice(""); setError(e instanceof Error ? e.message : "Falha no backup."); } finally { setBusy(false); }
  }
  async function purgeEverything() {
    if (mutationLock.current) return;
    mutationLock.current = true; setBusy(true); setError(""); setNotice("");    try {
      const response = await request("/api/admin/purge", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirm: purgeStep2 }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error);
      setPurgeOpen(false);
      const deleted = body.result?.deleted ?? {};
      setNotice(`Base zerada: ${deleted.auctions ?? 0} leilão(ões), ${deleted.cards ?? 0} carta(s), ${deleted.participants ?? 0} participante(s) removidos. A sessão do WhatsApp também foi marcada para logout no PC do bot e a numeração de lotes volta ao #1.`);
      await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : "Falha ao excluir tudo."); }
    finally { mutationLock.current = false; setBusy(false); }
  }
  async function deleteAuctionForever() {
    if (mutationLock.current || !auction) return;
    mutationLock.current = true; setBusy(true); setError(""); setNotice("");
    try {
      const response = await request("/api/auctions/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ auctionId: str(auction, "id"), confirm: deleteAuctionConfirm }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error);
      const result = body.data ?? {};
      setDeleteAuctionOpen(false); setDeleteAuctionConfirm(""); setSelected("");
      setNotice(`Leilão ${result.lot_number ?? "—"} (${result.card_name ?? "Carta"}) excluído definitivamente — lances, publicações e compras dele foram removidos.${result.card_deleted ? " A carta também (não havia outro leilão dela)." : ""}`);
      await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : "Falha ao excluir o leilão."); }
    finally { mutationLock.current = false; setBusy(false); }
  }

  async function deleteCompletedAuctions(confirm1: string, confirm2: string, eventId: string) {
    if (mutationLock.current) return;
    mutationLock.current = true; setBusy(true); setError(""); setNotice("");
    try {
      const response = await request("/api/auctions/delete-completed", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirm1, confirm2, eventId }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error);
      setDeleteCompletedOpen(false); setSelected("");
      setNotice(`${body.data?.deleted_auctions ?? 0} leilão(ões) encerrado(s) excluído(s) definitivamente. ${body.data?.preserved_financial_auctions ?? 0} preservado(s) por terem compras vinculadas.`);
      await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : "Falha ao excluir os encerrados. Tente novamente para confirmar a mesma operação."); }
    finally { mutationLock.current = false; setBusy(false); }
  }

  const writable = role !== "viewer" && !busy && !retry;
  const warningStats = (id: unknown) => data?.participant_warning_stats?.find(s => s.participant_id === id);
  const auctions = data ? [...data.auctions].sort((a,b) => str(b,"created_at").localeCompare(str(a,"created_at"))) : [];
  const auction = selected ? auctions.find(a => a.id === selected) : liveAuction?.auction ?? auctions.find(a => a.status === "open") ?? auctions[0];
  const card = data?.cards.find(c => c.id === auction?.card_id);
  const participant = (id: unknown) => data?.participants.find(p => p.id === id);
  const liveReady = Boolean(auction && liveAuction?.auction?.id === auction.id);
  const bids = liveReady ? liveAuction?.bids ?? [] : [];
  const winner = auction?.status === "sold" ? liveAuction?.winner : bids[0]?.participant;
  const amount = auction?.status === "sold" ? auction.final_price : bids[0]?.amount;
  const participantCount = liveReady ? liveAuction?.participantCount ?? 0 : 0;
  const nextLot = Math.max(0,...auctions.map(a=>Number(a.lot_number)||0))+1;
  const botLabel = operations.bot?.connected ? "🟢 Conectado" : operations.bot?.online ? "🟡 Reconectando" : "🔴 Offline";
  const dispatches = operations.dispatches;
  const dispatchLabel = dispatches?.successRate == null ? "—" : `${Math.round(dispatches.successRate * 100)}% · ${dispatches.sent}/${dispatches.sent + dispatches.failed}`;
  function saveEditor(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!editor) return;
    const form = new FormData(event.currentTarget); const fields: Record<string, unknown> = Object.fromEntries(form);
    for (const key of ["starting_price", "buyout_price"]) if (key in fields) fields[key] = fields[key] === "" ? null : Number(fields[key]);
    if ("scheduled_end_at" in fields) {
      if (fields.scheduled_end_at) {
        const iso = brasiliaInputToIso(String(fields.scheduled_end_at));
        if (!iso) { setError("Prazo inválido no horário de Brasília."); return; }
        fields.scheduled_end_at = iso;
      } else fields.scheduled_end_at = null;
    }
    command(`${editor.kind}_${editor.row ? "UPDATE" : "CREATE"}`, { ...(editor.kind === "AUCTION" ? { auctionId: editor.row ? str(editor.row,"id") : undefined } : { id: editor.row ? str(editor.row,"id") : undefined }), data: fields });
  }
  function input(name: string, label: string, type = "text", required = false) {
    let value = str(editor?.row,name);
    if (type === "datetime-local" && value) value = toBrasiliaInput(value);
    return <label key={name}>{label}<input name={name} type={type} required={required} defaultValue={value} maxLength={name === "notes" ? 2000 : 200} {...(type === "number" ? { min: 0, max: 9999999999.99, step: "0.01" } : {})} /></label>;
  }
  // Suspensão de participante (PARTICIPANT_SUSPEND): com prazo o guard do
  // banco AUTO-EXPIRA quando a data passa (status fica 'active'); sem prazo é
  // indefinida e só volta reativando manualmente. Idempotente por eventId.
  function suspendParticipant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!suspendTarget) return;
    const presets: Record<string, number> = { "24h": 24, "48h": 48, "7d": 168 };
    let until: string | null = null;
    if (suspendChoice === "custom") {
      const iso = suspendCustom ? brasiliaInputToIso(suspendCustom) : null;
      if (!iso) { setError("Data e hora inválidas no horário de Brasília."); return; }
      until = iso;
    } else if (suspendChoice !== "indefinida") {
      until = new Date(Date.now() + (presets[suspendChoice] ?? 48) * 3600_000).toISOString();
    }
    setSuspendOpen(false);
    command("PARTICIPANT_SUSPEND", { id: str(suspendTarget, "id"), data: { suspension_until: until } });
  }
  return <main id="main-content" tabIndex={-1} className="shell">
    <header className="topbar"><div><p className="eyebrow">CENTRAL DE LEILÕES</p><h1>Leilão Pokémon</h1><p className="muted">Cartas, participantes e disputas em um só lugar.</p></div>{session && <div className="actions"><button className="secondary" disabled={busy || role === "viewer"} onClick={downloadBackup}>Baixar backup</button><button className="secondary" disabled={busy} onClick={exportExcel}>Exportar Excel</button><button disabled={busy} onClick={() => void db.auth.signOut()}>Sair</button></div>}</header>
    {error && <p role="alert" className="alert">{error}</p>}{notice && <p role="status" className="notice">{notice}</p>}
    {deleteCompletedOpen && session && role === "admin" && <CompletedAuctionsDeleteDialog busy={busy} error={error} onClose={() => setDeleteCompletedOpen(false)} onConfirm={deleteCompletedAuctions} />}
    {retry && <button disabled={busy} onClick={() => void execute(retry)}>Reenviar a mesma operação</button>}
    {session && <DashboardFreshness online={online} failure={syncFailure} lastUpdatedAt={lastUpdatedAt} streamConnected={streamConnected} refreshing={refreshing} onRetry={()=>void refresh()} />}
    {session && !data && <OperationHealthPanel key={session.user.id} request={request} writable={writable} onBackup={() => void downloadBackup()} backupBusy={busy} />}
    {!ready ? <p>Carregando sessão…</p> : !session ? <form className="panel login form-grid" onSubmit={login}><h2>Acesso administrativo</h2><label>E-mail<input name="email" type="email" autoComplete="username" required /></label><label>Senha<input name="password" type="password" autoComplete="current-password" required /></label><button disabled={busy}>Entrar</button></form> : !data ? <section className="panel"><p>{syncFailure?"Os dados do banco ainda não estão disponíveis. Use Tentar novamente acima.":"Carregando dados do banco…"}</p></section> : <>
      <section className="panel" style={{marginBottom:14}}><div className="panel-title"><div><p className="eyebrow">OPERAÇÃO AO VIVO</p><h2>{botLabel}</h2></div><span className="status-pill">Próximo lote #{nextLot}</span></div><div className="actions" style={{marginTop:14}}><Link className="button-link" href="/auctions/new">＋ Novo leilão</Link><a className="button-link" href="#current-auction">Ver leilão atual</a><Link className="button-link" href="/whatsapp">Central WhatsApp</Link></div><div className="stats-grid"><div className="stat-card"><span>Bot</span><strong>{botLabel}</strong></div><div className="stat-card"><span>Grupo</span><strong>{operations.group?.name??"Não selecionado"}</strong></div><div className="stat-card"><span>Leilão atual</span><strong>{auction?`#${Number(auction.lot_number)||"—"} ${str(card,"name")}`:"Nenhum"}</strong></div><div className="stat-card"><span>Maior lance</span><strong>{price(amount)}</strong></div><div className="stat-card"><span>Participantes</span><strong>{participantCount}</strong></div><div className="stat-card"><span>Envios (24h)</span><strong title={dispatchLabel === "—" ? "Sem disparos terminais na janela" : `${dispatches?.sent ?? 0} enviados · ${dispatches?.failed ?? 0} falhos · ${dispatches?.pending ?? 0} pendentes`}>{dispatchLabel}</strong></div><div className="stat-card"><span>Tempo restante</span><strong>{auction?.status === "open" ? <AuctionCountdown end={auction.scheduled_end_at} /> : labelStatus[str(auction,"status")] ?? "—"}</strong></div></div></section>
      <details className="panel diagnostics-details"><summary>Diagnóstico e recuperação da operação</summary><OperationHealthPanel key={session.user.id} request={request} writable={writable} onBackup={() => void downloadBackup()} backupBusy={busy} /></details>
      <nav className="section-nav" aria-label="Seções do painel"><a href="#operation-health">Saúde da operação</a><a href="#current-auction">Disputa</a><a href="#cards-section">Cartas</a><a href="#participants-section">Participantes</a><a href="#purchases-section">Compras</a></nav>
      <section className="stats-grid" aria-label="Resumo do cadastro">{[["Cartas",data.cards.filter(c=>c.status!=="archived").length],["Participantes",data.participants.filter(p=>p.status==="active").length],["Leilões abertos",auctions.filter(a=>a.status==="open").length],["Compras confirmadas",data.purchases.filter(p=>p.status==="confirmed").length]].map(([label,value])=><div className="stat-card" key={label}><span>{label}</span><strong>{value}</strong></div>)}</section>
      {selected && !auction && <p className="alert" role="alert">O leilão solicitado não está entre os dados carregados. Ele pode ter sido excluído ou estar fora do limite do histórico. <button className="secondary" onClick={()=>setSelected("")}>Ver leilão atual</button></p>}
      <section className="main-grid"><article className="panel" id="current-auction"><div className="panel-title"><h2>Disputa</h2><select aria-label="Selecionar leilão" value={str(auction,"id")} onChange={e=>setSelected(e.target.value)}>{auctions.map(a=><option key={str(a,"id")} value={str(a,"id")}>#{Number(a.lot_number)||"—"} {str(data.cards.find(c=>c.id===a.card_id),"name")} · {labelStatus[str(a,"status")] ?? str(a,"status")}</option>)}</select></div>
        {!auction ? <p className="muted">Crie seu primeiro leilão em “Novo leilão”.</p> : <><h2>#{Number(auction.lot_number)||"—"} {str(card,"name")}</h2><p className="muted">{str(card,"collection")} · {str(card,"card_number")}</p><div className="card-content">{str(card,"image_url").startsWith("https://") && <div className="card-image-wrap"><img className="card-image" src={str(card,"image_url")} alt={str(card,"name")} referrerPolicy="no-referrer" /></div>}<div className="bid-box"><span>{auction.status==="sold" ? "Vencedor" : "Líder elegível"}</span><strong>{str(winner ?? undefined,"display_name") || (!liveReady ? "Atualizando disputa…" : "Sem lances")}</strong><b>{price(amount)}</b><span>Inicial: {price(auction.starting_price)} · ARREMATE: {price(auction.buyout_price)}</span><p className="muted">{auction.status === "open" ? <>Tempo restante: <AuctionCountdown end={auction.scheduled_end_at} /></> : `Status: ${labelStatus[str(auction,"status")] ?? str(auction,"status")} · Tipo: ${saleType(auction.win_type)}`}</p></div></div>
          {liveReady && participantCount > 100 && <p className="muted">Mostrando os 100 maiores lances elegíveis de {participantCount} participantes.</p>}{bids.length > 0 && <div className="table-wrap" style={{marginTop:14}} tabIndex={0} role="region" aria-label="Lances elegíveis"><table><caption className="sr-only">Classificação dos lances do leilão selecionado</caption><thead><tr><th scope="col">Participante</th><th scope="col">Telefone / WhatsApp</th><th scope="col">Lance atual</th><th scope="col">Posição</th></tr></thead><tbody>{bids.map((bid,index)=>{const person=bid.participant;return <tr key={str(bid,"id")}><td>{str(person,"display_name")}</td><td>{str(person,"phone_e164") || str(person,"whatsapp_id")}</td><td>{price(bid.amount)}</td><td>{index===0?"🏆 Ganhando":`${index+1}º`}</td></tr>;})}</tbody></table></div>}
          {auction.status==="draft" && <div className="actions"><button disabled={!writable} onClick={()=>command("AUCTION_OPEN",{auctionId:str(auction,"id")})}>Abrir leilão</button><button disabled={!writable} onClick={()=>setEditor({kind:"AUCTION",row:auction})}>Editar</button><button disabled={!writable} onClick={()=>{if(confirm("Cancelar este rascunho?"))command("AUCTION_DELETE",{auctionId:str(auction,"id")});}}>Remover</button></div>}
          {auction.status!=="open" && <div className="actions" style={{marginTop:10}}><button className="danger-btn" disabled={!writable} onClick={()=>{setDeleteAuctionConfirm("");setDeleteAuctionOpen(true);}}>🗑 Excluir leilão definitivamente</button></div>}
          {auction.status==="open" && <form className="form-grid" onSubmit={e=>{e.preventDefault();const f=new FormData(e.currentTarget);const type=String(f.get("type")) as Command["type"];if(type==="BUYOUT_CONFIRMED"&&!confirm("Confirmar ARREMATE e encerrar a disputa imediatamente?"))return;command(type,{auctionId:str(auction,"id"),participantId:String(f.get("participant")),...(["BID_PLACED","BID_CHANGED"].includes(type)?{amount:Number(f.get("amount"))}:{})});}}><label>Participante<select name="participant" required>{data.participants.filter(p=>p.status==="active"&&(!p.suspension_until||Date.parse(String(p.suspension_until))<=Date.now())).map(p=><option key={str(p,"id")} value={str(p,"id")}>{str(p,"display_name")}</option>)}</select></label><label>Ação<select name="type"><option value="BID_PLACED">Registrar lance</option><option value="BID_CHANGED">Trocar lance</option><option value="BID_WITHDRAWN">Retirar lance</option><option value="BUYOUT_REQUESTED">Solicitar ARREMATE</option><option value="BUYOUT_CONFIRMED">Confirmar ARREMATE</option></select></label><label>Valor do lance<input name="amount" type="number" min="0" max="9999999999.99" step="0.01" defaultValue={Number(auction.starting_price)} /></label><div className="actions"><button disabled={!writable}>Confirmar ação</button><button type="button" disabled={!writable} onClick={()=>{if(confirm("Finalizar agora e gerar a compra do maior lance elegível?"))command("AUCTION_FINALIZE",{auctionId:str(auction,"id")});}}>Finalizar leilão</button></div></form>}
        </>}
      </article><aside className="panel timeline"><h2>Atividade recente</h2><div className="events">{[...data.auction_events].sort((a,b)=>str(b,"created_at").localeCompare(str(a,"created_at"))).slice(0,15).map(e=><div className="event" key={str(e,"id")}><time>{formatBrasiliaTime(str(e,"created_at"))}</time><div><strong>{str(e,"event_type")}</strong><p>{str(participant(e.participant_id),"display_name") || "Administração"}</p></div></div>)}</div></aside></section>
      <section className="panel"><div className="panel-title"><div><h2>Avisos de alteração de valores</h2><p className="muted">Cada redução de lance conta 1 aviso global por usuário. A pessoa NÃO recebe aviso direto; ao atingir 3, os administradores são notificados por DM. O bot registra cada troca no terminal em tempo real.</p></div></div><div className="table-wrap" tabIndex={0} role="region" aria-label="Histórico de alterações de valores"><table><caption className="sr-only">Avisos por redução de lances</caption><thead><tr><th scope="col">Participante</th><th scope="col">Lote / Enquete</th><th scope="col">Carta</th><th scope="col">Alteração</th><th scope="col">Horário</th><th scope="col">Aviso nº</th></tr></thead><tbody>{(data.participant_warnings ?? []).map(w=>{const person=participant(w.participant_id);const created=str(w,"created_at");const prior=(data.participant_warnings ?? []).filter(x=>String(x.participant_id)===String(w.participant_id)&&String(str(x,"created_at"))<created);const baseline=prior.filter(x=>x.cycle_closed).map(x=>String(str(x,"created_at"))).sort().pop();const inCycle=prior.filter(x=>String(str(x,"created_at"))>(baseline??"")&&String(str(x,"created_at"))<=created).length+1;return <tr key={str(w,"id")}><td>{str(person,"display_name")}</td><td>#{Number(w.lot_number)||"—"}</td><td>{str(w,"card_name")}</td><td>{price(w.previous_amount)} → {price(w.new_amount)}{String(w.change_kind)==="withdraw_rebid"?" · após retirar o lance":""}</td><td>{formatBrasiliaTime(str(w,"occurred_at"))}</td><td>{w.cycle_closed?`${inCycle} de 3 · admins notificados · contador reiniciado`:`${inCycle} de 3`}</td></tr>;})}</tbody></table></div>{!data.participant_warnings?.length&&<p className="muted">Nenhuma redução de lance registrada até agora.</p>}</section>
      <section className="panel" id="cards-section"><div className="panel-title"><div><h2>Cartas</h2><p className="muted">Seu catálogo e as ações de cada carta.</p></div><button disabled={!writable} onClick={()=>setEditor({kind:"CARD"})}>Nova carta</button></div><label className="table-search">Buscar carta<input type="search" placeholder="Nome, número ou coleção" value={cardSearch} onChange={event=>setCardSearch(event.target.value)} /></label><div className="table-wrap mobile-stacked" tabIndex={0} role="region" aria-label="Tabela de cartas"><table><caption className="sr-only">Cartas cadastradas e ações disponíveis</caption><thead><tr><th scope="col">Carta</th><th scope="col">Coleção</th><th scope="col">Inicial / ARREMATE</th><th scope="col">Status</th><th scope="col">Ações</th></tr></thead><tbody>{data.cards.filter(c=>c.status!=="archived" && `${str(c,"name")} ${str(c,"card_number")} ${str(c,"collection")}`.toLocaleLowerCase("pt-BR").includes(cardSearch.toLocaleLowerCase("pt-BR"))).map(c=><tr key={str(c,"id")}><td data-label="Carta">{str(c,"name")}</td><td data-label="Coleção">{str(c,"collection")} {str(c,"card_number")}</td><td data-label="Valores">{price(c.starting_price)} / {price(c.buyout_price)}</td><td data-label="Status">{labelStatus[str(c,"status")]}</td><td data-label="Ações"><div className="actions"><button aria-label={`Editar carta ${str(c,"name")}`} disabled={!writable||c.status!=="available"} onClick={()=>setEditor({kind:"CARD",row:c})}>Editar</button><button disabled={!writable||c.status!=="available"} onClick={()=>command("AUCTION_CREATE",{data:{card_id:c.id,scheduled_end_at:null}})}>Criar leilão</button><button disabled={!writable||c.status!=="available"} onClick={()=>{if(confirm("Arquivar esta carta?"))command("CARD_DELETE",{id:str(c,"id")});}}>Arquivar</button></div></td></tr>)}</tbody></table></div>{!data.cards.some(c=>c.status!=="archived" && `${str(c,"name")} ${str(c,"card_number")} ${str(c,"collection")}`.toLocaleLowerCase("pt-BR").includes(cardSearch.toLocaleLowerCase("pt-BR")))&&<p className="empty-state">Nenhuma carta encontrada. Ajuste a busca ou crie seu primeiro leilão.</p>}</section>
      <section className="panel" id="participants-section"><div className="panel-title"><div><h2>Participantes</h2><p className="muted">Cadastro automático pelo grupo e pelos votos do WhatsApp. Suspenso não dá lances e fica inelegível para vencer; com prazo, a suspensão expira sozinha.</p></div></div><label className="table-search">Buscar participante<input type="search" placeholder="Nome ou WhatsApp" value={participantSearch} onChange={event=>setParticipantSearch(event.target.value)} /></label><div className="table-wrap mobile-stacked" tabIndex={0} role="region" aria-label="Tabela de participantes"><table><caption className="sr-only">Participantes, avisos e situação no grupo</caption><thead><tr><th scope="col">Nome</th><th scope="col">Telefone / WhatsApp</th><th scope="col">Status</th><th scope="col">Avisos</th><th scope="col">Suspensão</th><th scope="col">Notas</th><th scope="col">Ações</th></tr></thead><tbody>{data.participants.filter(p=>`${str(p,"display_name")} ${str(p,"phone_e164")} ${str(p,"whatsapp_id")}`.toLocaleLowerCase("pt-BR").includes(participantSearch.toLocaleLowerCase("pt-BR"))).map(p=>{const stats=warningStats(p.id);const suspendedUntil=Date.parse(str(p,"suspension_until"))>Date.now();const suspended=p.status==="suspended"||suspendedUntil;return <tr key={str(p,"id")}><td data-label="Nome">{str(p,"display_name")}</td><td data-label="WhatsApp">{str(p,"phone_e164") || str(p,"whatsapp_id")}</td><td data-label="Status">{labelStatus[str(p,"status")]}</td><td data-label="Avisos" title={`Ciclo atual: ${Number(str(stats,"warnings_cycle"))||0} de 3`}>{Number(str(stats,"warnings_total"))||0} · {Number(str(stats,"warnings_cycle"))||0} de 3</td><td data-label="Suspensão">{p.status==="suspended"?"Indefinida":suspendedUntil?`Até ${formatBrasiliaTime(str(p,"suspension_until"),false)}`:"—"}</td><td data-label="Notas" title={str(p,"notes")}>{str(p,"notes").length>40?`${str(p,"notes").slice(0,40)}…`:str(p,"notes")}</td><td data-label="Ações"><div className="actions"><button disabled={!writable||p.status==="banned"} onClick={()=>{setSuspendTarget(p);setSuspendChoice("48h");setSuspendCustom("");setSuspendOpen(true);}}>Suspender…</button>{(suspended||p.status==="banned")&&<button disabled={!writable} onClick={()=>{if(confirm("Reativar participante (limpa suspensão/banimento)?"))command("PARTICIPANT_REACTIVATE",{id:str(p,"id")});}}>Reativar</button>}<button aria-label={`Editar participante ${str(p,"display_name")}`} disabled={!writable} onClick={()=>setEditor({kind:"PARTICIPANT",row:p})}>Editar</button><button disabled={!writable||p.status==="banned"} onClick={()=>{if(confirm("Banir participante, preservando o histórico?"))command("PARTICIPANT_DELETE",{id:str(p,"id")});}}>Banir</button></div></td></tr>;})}</tbody></table></div></section>
      <PurchasesPanel data={data} writable={writable} onPaid={markPurchasePaid} />
      {role === "admin" && <section className="panel"><div className="panel-title"><div><h2>Organizar o histórico</h2><p className="muted">Este botão remove encerrados sem compras vinculadas e exige duas confirmações escritas. A limpeza automática também inclui vendas e arremates a partir de 12 horas do encerramento, desde que cobertos pelo backup.</p></div><button className="danger-btn" disabled={!writable} onClick={() => { setError(""); setDeleteCompletedOpen(true); }}>Excluir leilões encerrados</button></div></section>}
      {role === "admin" && <section className="panel danger-zone" id="danger-zone"><details><summary>Ações administrativas avançadas</summary><div className="panel-title"><div><p className="eyebrow">ZONA DE RISCO</p><h2>Recomeçar do zero</h2><p className="muted">O botão “Excluir TUDO” apaga os dados de operação (leilões, lances, vencedores, compras, cartas, participantes, disparos e histórico do Excel) e manda o bot local apagar a sessão do WhatsApp. Sua conta administrativa, a configuração dos grupos ficam preservadas, e a numeração de lotes volta ao #1.</p></div><div className="actions"><button className="danger-btn" disabled={!writable} onClick={() => { setPurgeStep1(""); setPurgeStep2(""); setPurgeOpen(true); }}>🗑️ Excluir TUDO</button></div></div></details></section>}
    </>}
    {editor && <dialog ref={dialog} className="panel modal" aria-label="Cadastro" onCancel={e => { if (busy) e.preventDefault(); else setEditor(null); }}><h2>{editor.row?"Editar":"Novo cadastro"}</h2><form className="form-grid" onSubmit={saveEditor}>
      {editor.kind==="CARD"&&<>{input("name","Nome","text",true)}{input("collection","Coleção")}{input("card_number","Número")}{input("image_url","URL da imagem (HTTPS)","url")}{input("starting_price","Preço inicial","number",true)}{input("buyout_price","ARREMATE (opcional)","number")}{input("notes","Observações")}</>}
      {editor.kind==="PARTICIPANT"&&editor.row&&<>{input("display_name","Nome","text",true)}{input("whatsapp_id","Identificador WhatsApp","text",true)}{input("phone_e164","Telefone internacional")}{input("notes","Observações")}<label>Status<select name="status" defaultValue={str(editor.row,"status")||"active"}><option value="active">Ativo</option><option value="suspended">Suspenso</option><option value="banned">Bloqueado</option></select></label></>}
      {editor.kind==="AUCTION"&&<>{input("starting_price","Preço inicial","number",true)}{input("buyout_price","ARREMATE (opcional)","number")}{input("scheduled_end_at","Prazo (horário de Brasília)","datetime-local")}</>}
      <div className="actions"><button disabled={!writable}>Salvar</button><button type="button" disabled={busy} onClick={()=>setEditor(null)}>Cancelar</button></div></form></dialog>}
    {deleteAuctionOpen && auction && <dialog ref={deleteAuctionDialog} className="panel modal" aria-label="Excluir leilão" onCancel={event => { if (busy) event.preventDefault(); else setDeleteAuctionOpen(false); }}><h2>Excluir leilão definitivamente</h2>
      <p>Você quer mesmo excluir o leilão <strong>#{Number(auction.lot_number) || "—"}</strong> da carta <strong>{str(card, "name")}</strong>?</p>
      <p className="muted">Todos os dados dele (lances, votos, publicações, eventos, compras, pagamentos) são apagados e ele sai da exportação do Excel. {str(card, "name") && "A carta também é excluída quando não há outro leilão dela. "}Não há como desfazer.</p>
      <form className="form-grid" onSubmit={event => { event.preventDefault(); void deleteAuctionForever(); }}>
        <label>Confirmação — digite <strong>sim quero</strong><input value={deleteAuctionConfirm} onChange={event => setDeleteAuctionConfirm(event.target.value)} placeholder="sim quero" autoComplete="off" spellCheck={false} /></label>
        <div className="actions"><button className="danger-btn" type="submit" disabled={!isAuctionDeleteConfirm(deleteAuctionConfirm) || busy}>{busy ? "Excluindo…" : "Excluir definitivamente"}</button><button type="button" disabled={busy} onClick={()=>setDeleteAuctionOpen(false)}>Cancelar</button></div>
      </form></dialog>}
    {suspendOpen && suspendTarget && <dialog ref={suspendDialog} className="panel modal" aria-label="Suspender participante" onCancel={event => { if (busy) event.preventDefault(); else setSuspendOpen(false); }}><h2>Suspender {str(suspendTarget,"display_name")}</h2>
      <p className="muted">Suspenso não pode dar lances e fica inelegível para vencer (lances já dados permanecem, mas saem da liderança elegível). Com prazo, a suspensão expira sozinha no horário definido; sem prazo, só volta reativando manualmente.</p>
      <form className="form-grid" onSubmit={suspendParticipant}>
        <label>Duração<select value={suspendChoice} onChange={e=>setSuspendChoice(e.target.value)}><option value="24h">24 horas</option><option value="48h">48 horas</option><option value="7d">7 dias</option><option value="custom">Até data e hora (horário de Brasília)</option><option value="indefinida">Indefinida — só volta reativando manualmente</option></select></label>
        {suspendChoice==="custom"&&<label>Data e hora (horário de Brasília)<input type="datetime-local" value={suspendCustom} onChange={e=>setSuspendCustom(e.target.value)} required /></label>}
        <div className="actions"><button disabled={busy}>Suspender</button><button type="button" disabled={busy} onClick={()=>setSuspendOpen(false)}>Cancelar</button></div>
      </form></dialog>}
{purgeOpen && <dialog ref={purgeDialog} className="panel modal" aria-label="Excluir tudo" onCancel={event => { if (busy) event.preventDefault(); else setPurgeOpen(false); }}><h2>Excluir TUDO</h2><p className="muted">Apaga definitivamente os dados de operação e solicita o logout completo da sessão do WhatsApp no PC do bot. Não há como desfazer. A conta administrativa, os grupos são mantidos.</p>
      <form className="form-grid" onSubmit={event => { event.preventDefault(); void purgeEverything(); }}>
        <label>1ª confirmação — digite <strong>excluir tudo</strong><input value={purgeStep1} onChange={event => setPurgeStep1(event.target.value)} placeholder="excluir tudo" autoComplete="off" spellCheck={false} /></label>
        {isPurgeStep1(purgeStep1) && <label>2ª confirmação — digite <strong>quero excluir mesmo</strong><input value={purgeStep2} onChange={event => setPurgeStep2(event.target.value)} placeholder="quero excluir mesmo" autoComplete="off" spellCheck={false} /></label>}
        <div className="actions"><button className="danger-btn" type="submit" disabled={!isPurgeStep1(purgeStep1) || !isPurgeFinalPhrase(purgeStep2) || busy}>{busy ? "Excluindo…" : "Apagar tudo definitivamente"}</button><button type="button" disabled={busy} onClick={() => setPurgeOpen(false)}>Cancelar</button></div>
      </form></dialog>}
  </main>;
}
