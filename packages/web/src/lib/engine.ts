import type { AgentEngine } from "@claudedock/shared";

export interface EngineMeta {
  id: AgentEngine;
  name: string;
  shortName: string;
  icon: string;
  badgeClass: string;
  defaultAuthLabel: string;
  defaultProfilePillLabel: string;
}

const ENGINE_META: Record<AgentEngine, EngineMeta> = {
  agy: {
    id: "agy",
    name: "Antigravity (agy)",
    shortName: "agy",
    icon: "/gemini.svg",
    badgeClass: "badge-agy",
    defaultAuthLabel: "Google OAuth 官方登录",
    defaultProfilePillLabel: "OAuth 默认",
  },
  claude: {
    id: "claude",
    name: "Claude Code",
    shortName: "Claude",
    icon: "/claude.png",
    badgeClass: "badge-claude",
    defaultAuthLabel: "系统默认",
    defaultProfilePillLabel: "系统默认",
  },
  codex: {
    id: "codex",
    name: "Codex CLI",
    shortName: "Codex",
    icon: "/codex.svg",
    badgeClass: "badge-codex",
    defaultAuthLabel: "ChatGPT OAuth 官方登录",
    defaultProfilePillLabel: "OAuth 默认",
  },
};

export function engineMeta(engine?: AgentEngine): EngineMeta {
  if (engine && engine in ENGINE_META) return ENGINE_META[engine];
  return ENGINE_META.claude;
}
