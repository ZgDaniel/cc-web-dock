import type { DevConfigSave, DevConfigView, DevSshHostSave } from "@claudedock/shared";

export type DevConfigTab = "cf" | "github" | "ssh";

export interface DevTabProps {
  view: DevConfigView;
  saving: boolean;
  deviceOnline: boolean;
  onError: (msg: string) => void;
  onCommit: (next: DevConfigSave, okMsg: string) => Promise<boolean>;
  onDraftChange: (editing: boolean) => void;
}

export function viewToSaveBase(view: DevConfigView): DevConfigSave {
  return {
    cloudflare: {
      tokenAction: "keep",
      zones: view.cloudflare.zones.map((z) => ({ id: z.id ?? "", name: z.name, notes: z.notes ?? "" })),
    },
    github: {
      tokenAction: "keep",
      repos: view.github.repos.map((r) => ({
        id: r.id ?? "",
        name: r.name,
        url: r.url,
        branch: r.branch || "main",
        notes: r.notes ?? "",
      })),
    },
    ssh: {
      hosts: view.ssh.hosts.map((h): DevSshHostSave => ({
        id: h.id,
        name: h.name,
        host: h.host,
        port: h.port,
        user: h.user,
        authType: h.authType,
        identityFile: h.identityFile,
        passwordAction: "keep",
        description: h.description,
      })),
    },
  };
}
