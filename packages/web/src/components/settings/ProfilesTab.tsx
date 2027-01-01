import { useEffect, useMemo, useState } from "react";
import type { AgentEngine, ProfileSummary } from "@claudedock/shared";
import type { HubClient } from "../../lib/hub-client";
import { newReqId } from "../../lib/hub-client";
import { confirmDialog } from "../../lib/dialog";
import { engineMeta } from "../../lib/engine";
import { shortHost } from "../../lib/format";
import { useStore } from "../../state/store";

type ProfileFilter = "all" | "claude" | "agy" | "codex" | "shared";

interface ProfileDraft {
  prevName?: string;
  prevKeyHint?: string;
  name: string;
  url: string;
  key: string;
  model: string;
  engine: "" | AgentEngine;
}

function nextEngineCycle(cur?: AgentEngine): AgentEngine | null {
  if (!cur) return "claude";
  if (cur === "claude") return "agy";
  if (cur === "agy") return "codex";
  return null;
}

export default function ProfilesTab({
  client,
  onEditingChange,
}: {
  client: HubClient;
  onEditingChange?: (editing: boolean) => void;
}) {
  const state = useStore();
  const [profFilter, setProfFilter] = useState<ProfileFilter>("all");
  const [profQuery, setProfQuery] = useState("");
  const [profDraft, setProfDraft] = useState<ProfileDraft | null>(null);
  const [profBusy, setProfBusy] = useState(false);
  const [profErr, setProfErr] = useState("");
  const [cyclingName, setCyclingName] = useState<string | null>(null);

  useEffect(() => {
    onEditingChange?.(Boolean(profDraft));
  }, [profDraft, onEditingChange]);

  useEffect(() => {
    if (!profDraft) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setProfDraft(null);
        setProfErr("");
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [profDraft]);

  const profCounts = useMemo(() => {
    let claude = 0;
    let agy = 0;
    let codex = 0;
    let shared = 0;
    for (const p of state.profiles) {
      if (p.engine === "claude") claude++;
      else if (p.engine === "agy") agy++;
      else if (p.engine === "codex") codex++;
      else shared++;
    }
    return { all: state.profiles.length, claude, agy, codex, shared };
  }, [state.profiles]);

  const visibleProfiles = useMemo(() => {
    const q = profQuery.trim().toLowerCase();
    return state.profiles.filter((p) => {
      if (profFilter === "claude" && p.engine !== "claude") return false;
      if (profFilter === "agy" && p.engine !== "agy") return false;
      if (profFilter === "codex" && p.engine !== "codex") return false;
      if (profFilter === "shared" && p.engine !== undefined) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q)
        || p.model.toLowerCase().includes(q)
        || p.url.toLowerCase().includes(q)
      );
    });
  }, [state.profiles, profFilter, profQuery]);

  function startNewProfile() {
    setProfErr("");
    setProfDraft({
      name: "",
      url: "",
      key: "",
      model: "",
      engine: profFilter === "claude" ? "claude" : profFilter === "agy" ? "agy" : profFilter === "codex" ? "codex" : "",
    });
  }

  function startEditProfile(p: ProfileSummary) {
    setProfErr("");
    setProfDraft({
      prevName: p.name,
      prevKeyHint: p.keyHint,
      name: p.name,
      url: p.url,
      key: "",
      model: p.model,
      engine: p.engine ?? "",
    });
  }

  async function cycleProfileEngine(p: ProfileSummary) {
    if (!state.deviceOnline || !p.valid || cyclingName) return;
    setCyclingName(p.name);
    await client.request({
      type: "profile.save",
      v: 1,
      reqId: newReqId(),
      name: p.name,
      prevName: p.name,
      url: p.url,
      model: p.model,
      engine: nextEngineCycle(p.engine),
    });
    setCyclingName(null);
  }

  async function saveProfileDraft(e: React.FormEvent) {
    e.preventDefault();
    if (!profDraft || profBusy) return;
    if (!profDraft.name.trim() || !profDraft.url.trim() || !profDraft.model.trim()) {
      setProfErr("渠道名、API 地址与模型名均不能为空");
      return;
    }
    if (!profDraft.prevName && !profDraft.key.trim()) {
      setProfErr("新建渠道请填写 API Key");
      return;
    }
    setProfBusy(true);
    setProfErr("");
    const r = await client.request({
      type: "profile.save",
      v: 1,
      reqId: newReqId(),
      name: profDraft.name.trim(),
      ...(profDraft.prevName ? { prevName: profDraft.prevName } : {}),
      url: profDraft.url.trim(),
      ...(profDraft.key.trim() ? { key: profDraft.key.trim() } : {}),
      model: profDraft.model.trim(),
      engine: profDraft.engine ? profDraft.engine : null,
    });
    setProfBusy(false);
    if (!r.ok) {
      setProfErr(r.message ?? "保存失败");
      return;
    }
    setProfDraft(null);
  }

  async function handleDeleteProfile(p: ProfileSummary) {
    const ok = await confirmDialog({
      title: "删除 API 渠道",
      message: `确定删除渠道「${p.name}」？正在运行的会话不受影响。`,
      confirmText: "删除",
      danger: true,
    });
    if (!ok) return;
    await client.request({ type: "profile.delete", v: 1, reqId: newReqId(), name: p.name });
  }

  if (profDraft) {
    return (
      <form className="prof-form-view" onSubmit={(e) => void saveProfileDraft(e)}>
        <div className="prof-form-head">
          <button
            type="button"
            className="btn mini-action"
            onClick={() => { setProfDraft(null); setProfErr(""); }}
          >
            ← 返回列表
          </button>
          <span className="prof-form-title">
            {profDraft.prevName ? `编辑渠道 · ${profDraft.prevName}` : "新增 API 渠道"}
          </span>
        </div>

        <div className="prof-field">
          <label className="prof-label">渠道名称</label>
          <input
            className="text-input"
            placeholder="如 AnyRouter-opus-5.5"
            value={profDraft.name}
            onChange={(e) => setProfDraft({ ...profDraft, name: e.target.value })}
          />
        </div>

        <div className="prof-field">
          <label className="prof-label">适用引擎</label>
          <div className="seg-row">
            {([
              { id: "", label: "通用（全部显示）" },
              { id: "claude", label: "仅 Claude Code" },
              { id: "agy", label: "仅 Antigravity (agy)" },
              { id: "codex", label: "仅 Codex CLI" },
            ] as Array<{ id: "" | AgentEngine; label: string }>).map((opt) => (
              <button
                key={opt.id || "all"}
                type="button"
                className={profDraft.engine === opt.id ? "btn btn-primary seg-btn" : "btn seg-btn"}
                onClick={() => setProfDraft({ ...profDraft, engine: opt.id })}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="prof-field">
          <label className="prof-label">API 地址（url）</label>
          <input
            className="text-input"
            placeholder="https://api.example.com"
            value={profDraft.url}
            onChange={(e) => setProfDraft({ ...profDraft, url: e.target.value })}
          />
        </div>

        <div className="prof-field-grid">
          <div className="prof-field">
            <label className="prof-label">默认模型（model）</label>
            <input
              className="text-input"
              placeholder="如 claude-opus-4-6、gemini-4-neon 或 gpt-5.4"
              value={profDraft.model}
              onChange={(e) => setProfDraft({ ...profDraft, model: e.target.value })}
            />
          </div>
          <div className="prof-field">
            <label className="prof-label">API 密钥（key）</label>
            <input
              className="text-input"
              type="password"
              autoComplete="off"
              placeholder={profDraft.prevName ? `留空保持原密钥（${profDraft.prevKeyHint ?? "已设置"}）` : "sk-..."}
              value={profDraft.key}
              onChange={(e) => setProfDraft({ ...profDraft, key: e.target.value })}
            />
          </div>
        </div>

        {profErr && <div className="err-text">{profErr}</div>}

        <div className="prof-form-foot">
          <button type="button" className="btn" onClick={() => { setProfDraft(null); setProfErr(""); }}>
            取消
          </button>
          <button type="submit" className="btn btn-primary" disabled={profBusy}>
            {profBusy ? "保存中…" : "保存渠道"}
          </button>
        </div>
      </form>
    );
  }

  return (
    <div className="prof-manager">
      <div className="prof-toolbar">
        <div className="prof-filter-pills" role="tablist" aria-label="按适用引擎筛选">
          {([
            { id: "all", label: `全部 ${profCounts.all}` },
            { id: "claude", label: `Claude ${profCounts.claude}` },
            { id: "agy", label: `agy ${profCounts.agy}` },
            { id: "codex", label: `Codex ${profCounts.codex}` },
            { id: "shared", label: `通用 ${profCounts.shared}` },
          ] as Array<{ id: ProfileFilter; label: string }>).map((f) => (
            <button
              key={f.id}
              type="button"
              role="tab"
              aria-selected={profFilter === f.id}
              className={profFilter === f.id ? "prof-pill active" : "prof-pill"}
              onClick={() => setProfFilter(f.id)}
            >
              {f.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="btn btn-primary mini-action"
          disabled={!state.deviceOnline}
          onClick={startNewProfile}
        >
          ＋ 新增渠道
        </button>
      </div>

      <div className="prof-search-bar">
        <input
          className="text-input prof-search-box"
          placeholder="搜索渠道名称、模型或域名…"
          value={profQuery}
          onChange={(e) => setProfQuery(e.target.value)}
        />
      </div>

      {visibleProfiles.length === 0 ? (
        <div className="prof-empty">
          {state.profiles.length === 0
            ? "暂未配置 API 渠道，点击右上角「＋ 新增渠道」添加。"
            : "当前筛选条件下没有匹配的渠道。"}
        </div>
      ) : (
        <div className="prof-grid">
          {visibleProfiles.map((p) => {
            const engLabel = p.engine ? `仅 ${engineMeta(p.engine).shortName}` : "通用";
            const engClass = p.engine ? engineMeta(p.engine).badgeClass : "badge-shared";
            return (
              <div key={p.name} className={p.valid ? "prof-card" : "prof-card invalid"}>
                <div className="prof-card-top">
                  <span className="prof-card-name" title={p.name}>{p.name}</span>
                  <button
                    type="button"
                    className={`badge prof-eng-btn ${engClass}`}
                    title="点击快速切换适用引擎（通用 → 仅 Claude → 仅 agy → 仅 Codex）"
                    disabled={!state.deviceOnline || !p.valid || cyclingName === p.name}
                    onClick={() => void cycleProfileEngine(p)}
                  >
                    {cyclingName === p.name ? "…" : engLabel}
                  </button>
                </div>

                <div className="prof-card-model-row">
                  <code className="prof-model-chip" title={p.model}>{p.model || "未填模型"}</code>
                  {!p.valid && <span className="badge badge-decision">{p.error ?? "配置无效"}</span>}
                </div>

                <div className="prof-card-foot">
                  <div className="prof-card-meta">
                    <span className="prof-host" title={p.url}>{shortHost(p.url) || "—"}</span>
                    <span className="meta-dot">·</span>
                    <span className="prof-key-hint" title="已脱敏密钥尾号">{p.keyHint}</span>
                  </div>
                  <div className="prof-card-actions">
                    <button
                      type="button"
                      className="prof-act-btn"
                      title="编辑渠道"
                      disabled={!state.deviceOnline}
                      onClick={() => startEditProfile(p)}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className="prof-act-btn danger"
                      title="删除渠道"
                      disabled={!state.deviceOnline}
                      onClick={() => void handleDeleteProfile(p)}
                    >
                      删除
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
