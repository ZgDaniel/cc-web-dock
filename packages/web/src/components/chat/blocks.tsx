import { memo, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import hljs from "highlight.js/lib/common";
import { diffLines } from "diff";
import type { AgentEngine, ArtifactItem, Block } from "@claudedock/shared";
import type { HubClient } from "../../lib/hub-client";
import { newReqId } from "../../lib/hub-client";
import { engineMeta } from "../../lib/engine";
import { CATEGORY_ICON, decisionRecordLabel, dirShortName, formatClock, formatDuration } from "../../lib/format";
import { formatFileSize } from "../../lib/file-transfer";
import { parseMacroDisplay, stripPastedContentTags } from "../../lib/slash-macros";
import { assistantTurnStatusLabel, isSendFileTool, summarizeStepGroup, type AssistantTurnItem, type StepBlock } from "../../lib/timeline";
import { useSessionArtifacts, useStore } from "../../state/store";

function formatAttachmentChipLabel(entry: string): string {
  const parenIdx = entry.indexOf(" (");
  const rawPath = (parenIdx >= 0 ? entry.slice(0, parenIdx) : entry).trim();
  const meta = parenIdx >= 0 ? entry.slice(parenIdx) : "";
  const name = dirShortName(rawPath) || rawPath;
  return `${name}${meta}`;
}

export function UserBlock({ block }: { block: Extract<Block, { kind: "user" }> }) {
  const [expanded, setExpanded] = useState(false);
  const from = block.origin === "phone" ? "网页" : block.origin === "pc" ? "终端" : "";
  const cleanedText = useMemo(() => stripPastedContentTags(block.text), [block.text]);
  const macro = useMemo(() => parseMacroDisplay(cleanedText), [cleanedText]);

  return (
    <div className="blk blk-user">
      <div className="bubble">
        {macro ? (
          <div className="macro-bubble">
            {macro.attachments && macro.attachments.length > 0 && (
              <div className="macro-attachments">
                {macro.attachments.map((att, idx) => (
                  <span key={`${att}-${idx}`} className="macro-attach-chip" title={att}>
                    📎 {formatAttachmentChipLabel(att)}
                  </span>
                ))}
              </div>
            )}
            <div className="macro-bubble-head">
              <span className="macro-pill">{macro.cmd}</span>
              {macro.summary && <span className="macro-summary">{macro.summary}</span>}
            </div>
            <button
              type="button"
              className="macro-expand-btn"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
            >
              {expanded ? "收起展开指令 ▾" : "查看展开指令 ▸"}
            </button>
            {expanded && <div className="macro-expanded-body">{macro.body}</div>}
          </div>
        ) : (
          cleanedText
        )}
      </div>
      <div className="blk-meta">{from && <span>{from} · </span>}{formatClock(block.ts)}</div>
    </div>
  );
}

function isPreviewableLang(lang: string, code: string): "html" | "svg" | null {
  const l = lang.toLowerCase();
  if (l === "html" || l === "htm") return "html";
  if (l === "svg") return "svg";
  if (l === "xml" && /<svg[\s>]/i.test(code)) return "svg";
  return null;
}

function buildPreviewSrcDoc(kind: "html" | "svg", code: string): string {
  if (kind === "svg") {
    return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:12px;display:flex;align-items:center;justify-content:center;min-height:100vh;box-sizing:border-box;background:#ffffff;}svg{max-width:100%;height:auto;}</style></head><body>${code}</body></html>`;
  }
  return code;
}

export function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  const [preview, setPreview] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const previewKind = useMemo(() => isPreviewableLang(lang, code), [lang, code]);
  const highlightedHtml = useMemo(() => {
    if (!lang || code.length > 40000) return null;
    try {
      if (hljs.getLanguage(lang)) {
        return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
      }
    } catch { /* fallback plain */ }
    return null;
  }, [code, lang]);

  function copyCode() {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1600);
    }).catch(() => undefined);
  }

  return (
    <div className="codewrap">
      <div className="codebar">
        <span className="code-lang">{lang || "code"}</span>
        <div className="codebar-actions">
          {previewKind && (
            <button
              type="button"
              className={preview ? "mini-btn active" : "mini-btn"}
              onClick={() => setPreview((p) => !p)}
            >
              {preview ? "源码" : "预览"}
            </button>
          )}
          {!preview && (
            <button type="button" className={wrap ? "mini-btn active" : "mini-btn"} onClick={() => setWrap((w) => !w)}>
              {wrap ? "不换行" : "换行"}
            </button>
          )}
          <button type="button" className="mini-btn" onClick={copyCode}>
            {copied ? "已复制 ✓" : "复制"}
          </button>
        </div>
      </div>

      {preview && previewKind ? (
        <div className="code-preview-box">
          <iframe
            className="code-preview-frame"
            sandbox="allow-scripts"
            title="HTML/SVG 沙箱预览"
            srcDoc={buildPreviewSrcDoc(previewKind, code)}
          />
        </div>
      ) : (
        <pre className={wrap ? "code code-wrap" : "code"}>
          {highlightedHtml !== null
            ? <code className="hljs" dangerouslySetInnerHTML={{ __html: highlightedHtml }} />
            : <code>{code}</code>}
        </pre>
      )}
    </div>
  );
}

/** 顶层稳定常量：避免 ReactMarkdown 在父组件重渲染时卸载重建 CodeBlock / 表格并丢失滚动与换行状态 */
export const REMARK_PLUGINS = [remarkGfm];
export const MARKDOWN_COMPONENTS: Components = {
  code(props) {
    const { children, className } = props;
    const text = String(children ?? "");
    const match = /language-([\w-]+)/.exec(className ?? "");
    const inline = !className && !text.includes("\n");
    return inline
      ? <code className="inline-code">{text}</code>
      : <CodeBlock code={text.replace(/\n$/, "")} lang={match?.[1] ?? ""} />;
  },
  pre(props) { return <>{props.children}</>; },
  table(props) { return <div className="md-table-wrap"><table>{props.children}</table></div>; },
};

/** 匹配本轮回复 Markdown 中提到的真实产物文件（兼容相对路径链接、文件名与 URL 百分号编码） */
export function matchMentionedArtifacts(markdown: string, artifacts: ArtifactItem[]): ArtifactItem[] {
  if (!markdown || artifacts.length === 0) return [];
  return artifacts
    .filter((a) => {
      if (!a.exists) return false;
      if (markdown.includes(a.path) || markdown.includes(a.name)) return true;
      try {
        const enc = encodeURIComponent(a.name);
        if (enc !== a.name && markdown.includes(enc)) return true;
        const uri = encodeURI(a.name);
        if (uri !== a.name && markdown.includes(uri)) return true;
      } catch { /* ignore */ }
      return false;
    })
    .slice(0, 6);
}

export const AssistantBlock = memo(function AssistantBlock({
  block,
  sessionId,
  engine,
  onOpenFile,
}: {
  block: Extract<Block, { kind: "assistant" }>;
  sessionId?: string;
  engine?: AgentEngine;
  onOpenFile?: (path: string, name?: string) => void;
}) {
  const artifacts = useSessionArtifacts(sessionId);
  const mentioned = block.final && onOpenFile ? matchMentionedArtifacts(block.markdown, artifacts) : [];
  const eng = engineMeta(engine);

  return (
    <div className="blk blk-assistant-row">
      <div className="msg-avatar-wrap" aria-hidden="true">
        <img src={eng.icon} alt="" className="msg-avatar" />
      </div>
      <div className="blk-assistant md">
        <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>
          {block.markdown}
        </ReactMarkdown>
        {mentioned.length > 0 && (
          <div className="file-chips">
            {mentioned.map((a) => (
              <button key={a.path} type="button" className="btn file-chip" onClick={() => onOpenFile?.(a.path, a.name)}>
                📄 {a.name}
              </button>
            ))}
          </div>
        )}
        <div className="blk-meta">
          {block.final ? "回复完成" : "生成中…"} · {formatClock(block.ts)}
        </div>
      </div>
    </div>
  );
});

const MarkdownSegment = memo(function MarkdownSegment({ markdown }: { markdown: string }) {
  return (
    <div className="turn-text-seg md">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>
        {markdown}
      </ReactMarkdown>
    </div>
  );
});

export const AssistantTurnBlock = memo(function AssistantTurnBlock({
  item,
  sessionId,
  client,
  engine,
  isLastTurn,
  sessionBusy,
  sessionPhaseKnown = true,
  onOpenFile,
}: {
  item: AssistantTurnItem;
  sessionId: string;
  client: HubClient;
  engine?: AgentEngine;
  isLastTurn: boolean;
  sessionBusy: boolean;
  sessionPhaseKnown?: boolean;
  onOpenFile?: (path: string, name?: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const artifacts = useSessionArtifacts(sessionId);
  const statusInfo = assistantTurnStatusLabel(item, { isLastTurn, sessionBusy, sessionPhaseKnown });
  const mentioned = !statusInfo.running && onOpenFile && item.allAssistantMarkdown
    ? matchMentionedArtifacts(item.allAssistantMarkdown, artifacts)
    : [];
  const eng = engineMeta(engine);

  function copyTurnMarkdown() {
    if (!item.allAssistantMarkdown) return;
    void navigator.clipboard?.writeText(item.allAssistantMarkdown).then(() => {
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1600);
    }).catch(() => undefined);
  }

  return (
    <div className="blk blk-assistant-row blk-assistant-turn-row">
      <div className="msg-avatar-wrap" aria-hidden="true">
        <img src={eng.icon} alt="" className="msg-avatar" />
      </div>
      <div className="blk-assistant blk-assistant-turn">
        {item.segments.map((seg) => {
          if (seg.kind === "assistant") {
            return <MarkdownSegment key={seg.block.id} markdown={seg.block.markdown} />;
          }
          if (seg.kind === "step-group") {
            return (
              <div key={seg.id} className="turn-step-seg">
                <StepGroupBlock
                  blocks={seg.blocks}
                  sessionId={sessionId}
                  client={client}
                  engine={engine}
                  onOpenFile={onOpenFile}
                  inline
                />
              </div>
            );
          }
          if (seg.kind === "tool") {
            return (
              <div key={seg.block.id} className="turn-step-seg">
                <ToolBlock
                  block={seg.block}
                  sessionId={sessionId}
                  client={client}
                  onOpenFile={onOpenFile}
                  inline
                />
              </div>
            );
          }
          if (seg.kind === "thinking") {
            return (
              <div key={seg.block.id} className="turn-step-seg">
                <ThinkingBlock block={seg.block} inline />
              </div>
            );
          }
          return (
            <div key={seg.id} className="turn-step-seg">
              <SubagentBlock
                block={seg.block}
                children={seg.children}
                sessionId={sessionId}
                client={client}
                engine={engine}
                onOpenFile={onOpenFile}
                inline
              />
            </div>
          );
        })}

        {mentioned.length > 0 && (
          <div className="file-chips">
            {mentioned.map((a) => (
              <button key={a.path} type="button" className="btn file-chip" onClick={() => onOpenFile?.(a.path, a.name)}>
                📄 {a.name}
              </button>
            ))}
          </div>
        )}

        <div className="blk-meta turn-meta">
          <span className={statusInfo.running ? "turn-status running" : "turn-status"}>
            {statusInfo.label} · {formatClock(item.ts)}
          </span>
          {item.allAssistantMarkdown && (
            <button
              type="button"
              className="turn-copy-btn"
              onClick={copyTurnMarkdown}
              title="复制本轮全部助手回复"
            >
              {copied ? "已复制 ✓" : "复制"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
});

export function ThinkingBlock({ block, inline }: { block: Extract<Block, { kind: "thinking" }>; inline?: boolean }) {
  const [open, setOpen] = useState(false);
  const firstLine = block.text.trim().split(/\r?\n/)[0]?.slice(0, 72) ?? "";
  return (
    <div className={`blk blk-thinking-card${inline ? " blk-inline" : ""}`}>
      <button type="button" className="thinking-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="thinking-icon">💭</span>
        <span className="thinking-title">
          思考过程{!open && firstLine ? ` · ${firstLine}${block.text.length > 72 ? "…" : ""}` : ""}
        </span>
        <span className="thinking-meta">{block.text.length} 字</span>
        <span className="tool-chev">{open ? "▾" : "▸"}</span>
      </button>
      {open && <div className="thinking-body">{block.text}</div>}
    </div>
  );
}

function extractToolFilePath(inputPreview: string): string | null {
  try {
    const obj = JSON.parse(inputPreview) as Record<string, unknown>;
    const p = typeof obj.file_path === "string" ? obj.file_path
      : (typeof obj.path === "string" ? obj.path
        : (typeof obj.Path === "string" ? obj.Path
          : (typeof obj.TargetFile === "string" ? obj.TargetFile : "")));
    return p.trim() || null;
  } catch {
    return null;
  }
}

export function extractSendFilePaths(inputPreview: string): string[] {
  try {
    const obj = JSON.parse(inputPreview) as Record<string, unknown>;
    if (Array.isArray(obj.paths)) {
      return obj.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map((p) => p.trim());
    }
    if (typeof obj.path === "string" && obj.path.trim()) return [obj.path.trim()];
    return [];
  } catch {
    return [];
  }
}

export function ToolBlock({
  block,
  sessionId,
  client,
  onOpenFile,
  inline,
}: {
  block: Extract<Block, { kind: "tool" }>;
  sessionId: string;
  client: HubClient;
  onOpenFile?: (path: string, name?: string) => void;
  inline?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [, tick] = useState(0);
  const store = useStore();
  const full = store.fullResults[`${sessionId}:${block.id}`];
  const sessionArtifacts = store.artifacts[sessionId] ?? [];

  useEffect(() => {
    if (block.status !== "running") return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [block.status]);

  const icon = CATEGORY_ICON[block.category] ?? "•";
  const status = block.status === "running"
    ? `◌ ${formatDuration(Date.now() - block.startedAt)}`
    : block.status === "ok" ? `✓ ${block.durationMs !== undefined ? formatDuration(block.durationMs) : ""}`
    : block.status === "error" ? (block.error === "已中断" ? "已中断" : "✗ 失败")
    : "⊘ 已拒绝";
  const isSendFile = isSendFileTool(block);
  const sentPaths = isSendFile ? extractSendFilePaths(block.inputPreview) : [];
  const filePath = !isSendFile && block.category === "file" ? extractToolFilePath(block.inputPreview) : null;

  return (
    <div className={`blk blk-tool st-${block.status}${isSendFile ? " blk-send-file" : ""}${inline ? " blk-inline" : ""}`}>
      <button type="button" className="tool-head" onClick={() => setOpen((o) => !o)} aria-expanded={open} title={block.title}>
        <span className="tool-icon">{icon}</span>
        <span className="tool-title">{block.title}</span>
        <span className="tool-status">{status}</span>
        <span className="tool-chev">{open ? "▾" : "▸"}</span>
      </button>
      {isSendFile && onOpenFile && sentPaths.length > 0 && block.status !== "error" && (
        <div className="send-file-chips">
          {sentPaths.map((p) => {
            const art = sessionArtifacts.find((a) => a.path.toLowerCase() === p.toLowerCase());
            const name = art?.name || dirShortName(p);
            const size = art ? ` · ${formatFileSize(art.size)}` : "";
            return (
              <button key={p} type="button" className="btn file-chip" onClick={() => onOpenFile(art?.path ?? p, name)}>
                📄 {name}{size}
              </button>
            );
          })}
        </div>
      )}
      {open && (
        <div className="tool-body">
          {filePath && onOpenFile && (
            <div className="file-chips" style={{ marginBottom: 6 }}>
              <button type="button" className="btn file-chip" onClick={() => onOpenFile(filePath)}>
                📄 预览 / 下载此文件
              </button>
            </div>
          )}
          {block.inputPreview && <><div className="fld">参数</div><pre className="code">{block.inputPreview}</pre></>}
          {block.resultPreview && <><div className="fld">结果</div><pre className="code">{block.resultPreview}</pre></>}
          {block.error && <div className="err-text">{block.error}</div>}
          {block.hasFull && !full && (
            <button
              type="button"
              className="btn mini-action"
              onClick={() => { void client.request({ type: "block.full", v: 1, reqId: newReqId(), sessionId, blockId: block.id }); }}
            >
              加载完整结果
            </button>
          )}
          {full && <><div className="fld">完整结果{full.truncated ? "（已截断）" : ""}</div><pre className="code">{full.content}</pre></>}
          {block.diff?.map((d) => <DiffView key={d.path} path={d.path} before={d.before} after={d.after} />)}
        </div>
      )}
    </div>
  );
}

function DiffView({ path, before, after }: { path: string; before: string; after: string }) {
  const parts = diffLines(before, after);
  return (
    <div className="diff">
      <div className="fld">变更 · {path}</div>
      <pre className="code diff-code">
        {parts.map((p, i) => (
          <span key={i} className={p.added ? "diff-add" : p.removed ? "diff-del" : ""}>{p.value}</span>
        ))}
      </pre>
    </div>
  );
}

export function SubagentBlock({
  block,
  children,
  sessionId,
  client,
  engine,
  onOpenFile,
  inline,
}: {
  block: Extract<Block, { kind: "subagent" }>;
  children: Block[];
  sessionId: string;
  client: HubClient;
  engine?: AgentEngine;
  onOpenFile?: (path: string, name?: string) => void;
  inline?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const tools = children.filter((c): c is Extract<Block, { kind: "tool" }> => c.kind === "tool");
  const current = block.status === "running" ? ([...tools].reverse().find((t) => t.status === "running") ?? tools.at(-1)) : undefined;
  const summary = [block.agentType, tools.length ? `${tools.length} 步` : "", current ? `正在：${current.title}` : ""].filter(Boolean).join(" · ");

  return (
    <div className={`blk blk-subagent${inline ? " blk-inline" : ""}`}>
      <button type="button" className="tool-head" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label={`子任务${summary ? ` · ${summary}` : ""}`}>
        <span className="tool-icon">🤖</span>
        <span className="tool-title">子任务{summary ? ` · ${summary}` : ""}</span>
        <span className="tool-status">{block.status === "running" ? "进行中" : "已完成"}</span>
        <span className="tool-chev">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="sub-children">
          {children.map((c) => <BlockView key={c.id} block={c} sessionId={sessionId} client={client} engine={engine} onOpenFile={onOpenFile} />)}
          {block.finalText && <div className="md"><ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>{block.finalText}</ReactMarkdown></div>}
        </div>
      )}
    </div>
  );
}

export function SystemBlock({ block }: { block: Block }) {
  if (block.kind === "command") {
    return (
      <div className="blk blk-sys">
        ⌘ /{block.name}{block.args ? ` ${block.args}` : ""}
        {block.output ? <pre className="code">{block.output}</pre> : null}
      </div>
    );
  }
  if (block.kind === "notice") return <div className={`blk blk-sys lvl-${block.level}`}>{block.text}</div>;
  if (block.kind === "thinking") return <ThinkingBlock block={block} />;
  if (block.kind === "compact") return <div className="blk blk-sys">{block.phase === "start" ? "正在压缩上下文…" : "✓ 上下文已压缩"}</div>;
  if (block.kind === "decision") {
    return <div className="blk blk-sys">选择：{block.summary} · {decisionRecordLabel(block.status, block.by)}</div>;
  }
  return null;
}

export function StepGroupBlock({
  blocks,
  sessionId,
  client,
  engine,
  onOpenFile,
  inline,
}: {
  blocks: StepBlock[];
  sessionId: string;
  client: HubClient;
  engine?: AgentEngine;
  onOpenFile?: (path: string, name?: string) => void;
  inline?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [, tick] = useState(0);
  const hasRunning = blocks.some(
    (b) => (b.kind === "tool" && b.status === "running")
      || (b.kind === "subagent-entry" && b.block.status === "running"),
  );

  useEffect(() => {
    if (!hasRunning) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [hasRunning]);

  const summary = summarizeStepGroup(blocks, Date.now());
  const icon = summary.status === "running" ? "◌" : summary.status === "error" ? "⚠" : "⚙";

  return (
    <div className={`blk blk-step-group st-${summary.status}${inline ? " blk-inline" : ""}`}>
      <button type="button" className="tool-head step-head" onClick={() => setOpen((o) => !o)} aria-expanded={open} title={summary.title}>
        <span className="tool-icon">{icon}</span>
        <span className="tool-title">{summary.title}</span>
        <span className="tool-status">{summary.statusText}</span>
        <span className="tool-chev">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="step-children">
          {blocks.map((b) => (
            b.kind === "subagent-entry"
              ? <SubagentBlock key={b.id} block={b.block} children={b.children} sessionId={sessionId} client={client} engine={engine} onOpenFile={onOpenFile} />
              : <BlockView key={b.id} block={b} sessionId={sessionId} client={client} engine={engine} onOpenFile={onOpenFile} />
          ))}
        </div>
      )}
    </div>
  );
}

export function BlockView({
  block,
  sessionId,
  client,
  engine,
  onOpenFile,
}: {
  block: Block;
  sessionId: string;
  client: HubClient;
  engine?: AgentEngine;
  onOpenFile?: (path: string, name?: string) => void;
}) {
  switch (block.kind) {
    case "user": return <UserBlock block={block} />;
    case "assistant": return <AssistantBlock block={block} sessionId={sessionId} engine={engine} onOpenFile={onOpenFile} />;
    case "tool": return <ToolBlock block={block} sessionId={sessionId} client={client} onOpenFile={onOpenFile} />;
    case "subagent": return <SubagentBlock block={block} children={[]} sessionId={sessionId} client={client} engine={engine} onOpenFile={onOpenFile} />;
    default: return <SystemBlock block={block} />;
  }
}
