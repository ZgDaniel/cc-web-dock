/**
 * 守护进程远端更新消息处理器（E2EE Browser <-> Agent）：
 * - 处理 `update.check`：查询最新版本（受 60s 缓存与并发合并保护，支持 force 强制刷新），回推完整 `update.state` 与 `ack`；
 * - 处理 `update.apply`（仅 target === "agent"）：
 *   1. 严格使用本机配置仓库与镜像，绝不信任前端参数；
 *   2. 校验独立单文件编译态（canSelfUpdateBinary），源码开发态直接拒绝并返回清晰说明；
 *   3. 防重入锁拦截并发重复触发；
 *   4. 立即返回 `ack` 避免 30s RPC 超时，随后异步执行检查与受控更新，并实时广播 checking / downloading / verifying / installing / restarting / done / error（含 rolledBack）。
 */
import { APP_VERSION, type AgentMsg, type BrowserMsg, type UpdateStateMsg, type UpdateStatus } from "@claudedock/shared";
import { log } from "../log";
import {
  applyCoreUpdate,
  canSelfUpdateBinary,
  checkForUpdates,
  resolveCoreUpdateRepo,
  type ApplyCoreUpdateResult,
  type UpdateDeps,
} from "../updater";

export interface UpdateHandlerDeps {
  home: string;
  sendToBrowser: (to: string, msg: AgentMsg) => void | Promise<void>;
  agentVersion?: string;
  canSelfUpdateFn?: () => boolean;
  resolveRepoFn?: (home: string) => string;
  checkForUpdatesFn?: typeof checkForUpdates;
  applyCoreUpdateFn?: typeof applyCoreUpdate;
  /** 默认 true：在运行中的 daemon 内部触发时启用 detached __finish-update 交接 */
  inDaemon?: boolean;
  /** 透传给 applyCoreUpdate 的额外依赖（测试用） */
  applyExtraDeps?: Omit<UpdateDeps, "onProgress" | "inDaemon">;
}

export interface UpdateHandler {
  handle(from: string, msg: BrowserMsg): Promise<boolean>;
  isApplying(): boolean;
  /** 测试辅助：等待当前后台更新任务收敛 */
  waitForIdle(): Promise<void>;
}

const DEV_MODE_REFUSE_MSG = "当前 Agent 以开发源码模式运行，不支持远程单文件自更新；请在宿主机手动拉取更新或切换为编译版二进制。";

export function createUpdateHandler(deps: UpdateHandlerDeps): UpdateHandler {
  const agentVersion = deps.agentVersion ?? APP_VERSION;
  const checkFn = deps.checkForUpdatesFn ?? checkForUpdates;
  const applyFn = deps.applyCoreUpdateFn ?? applyCoreUpdate;
  const canSelfUpdate = () => (deps.canSelfUpdateFn ?? canSelfUpdateBinary)();
  const resolveRepo = () => (deps.resolveRepoFn ?? resolveCoreUpdateRepo)(deps.home);

  let applying = false;
  let activeTask: Promise<void> | null = null;

  async function sendAck(
    to: string,
    reqId: string | undefined,
    ok: boolean,
    code?: string,
    message?: string,
  ): Promise<void> {
    if (!reqId) return;
    await deps.sendToBrowser(to, {
      type: "ack",
      v: 1,
      reqId,
      ok,
      ...(code ? { code } : {}),
      ...(message ? { message } : {}),
    });
  }

  async function sendState(
    to: string,
    patch: {
      reqId?: string;
      status: UpdateStatus;
      repo?: string;
      latestVersion?: string;
      hasUpdate?: boolean;
      required?: boolean;
      releaseUrl?: string;
      publishedAt?: string;
      notes?: string;
      checkedAt?: number;
      message?: string;
      error?: string;
      rolledBack?: boolean;
    },
  ): Promise<void> {
    const stateMsg: UpdateStateMsg = {
      type: "update.state",
      v: 1,
      ...(patch.reqId ? { reqId: patch.reqId } : {}),
      status: patch.status,
      agentVersion,
      canSelfUpdate: canSelfUpdate(),
      repo: patch.repo || resolveRepo(),
      ...(patch.latestVersion !== undefined ? { latestVersion: patch.latestVersion } : {}),
      ...(patch.hasUpdate !== undefined ? { hasUpdate: patch.hasUpdate } : {}),
      ...(patch.required !== undefined ? { required: patch.required } : {}),
      ...(patch.releaseUrl !== undefined ? { releaseUrl: patch.releaseUrl } : {}),
      ...(patch.publishedAt !== undefined ? { publishedAt: patch.publishedAt } : {}),
      ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
      ...(patch.checkedAt !== undefined ? { checkedAt: patch.checkedAt } : {}),
      ...(patch.message !== undefined ? { message: patch.message } : {}),
      ...(patch.error !== undefined ? { error: patch.error } : {}),
      ...(patch.rolledBack !== undefined ? { rolledBack: patch.rolledBack } : {}),
    };
    await deps.sendToBrowser(to, stateMsg);
  }

  async function runApply(reqId: string | undefined): Promise<void> {
    let handoffSpawned = false;
    let meta: {
      repo?: string;
      latestVersion?: string;
      hasUpdate?: boolean;
      required?: boolean;
      releaseUrl?: string;
      publishedAt?: string;
      notes?: string;
      checkedAt?: number;
    } = {};

    try {
      await sendState("*", {
        ...(reqId ? { reqId } : {}),
        status: "checking",
        message: "正在检查最新版本…",
      });

      const res = await checkFn(deps.home, { force: true });
      const core = res.core;
      meta = {
        repo: core.repo,
        ...(core.latest ? { latestVersion: core.latest } : {}),
        hasUpdate: core.hasUpdate,
        required: Boolean(core.required),
        ...(core.releaseUrl ? { releaseUrl: core.releaseUrl } : {}),
        ...(core.publishedAt ? { publishedAt: core.publishedAt } : {}),
        ...(core.notes ? { notes: core.notes } : {}),
        checkedAt: res.checkedAt,
      };

      if (core.error) {
        await sendState("*", {
          ...(reqId ? { reqId } : {}),
          ...meta,
          status: "error",
          error: core.error,
          message: `检查更新失败：${core.error}`,
          rolledBack: false,
        });
        return;
      }

      if (!core.hasUpdate || !core.latest || !core.asset) {
        await sendState("*", {
          ...(reqId ? { reqId } : {}),
          ...meta,
          latestVersion: core.latest ?? agentVersion,
          hasUpdate: false,
          status: "done",
          message: "当前已是最新版本，无需更新",
        });
        return;
      }

      const applied: ApplyCoreUpdateResult = await applyFn(deps.home, core.latest, core.asset, {
        ...(deps.applyExtraDeps ?? {}),
        inDaemon: deps.inDaemon ?? true,
        onProgress: (stage, message) => {
          void sendState("*", {
            ...(reqId ? { reqId } : {}),
            ...meta,
            status: stage,
            message,
          });
        },
      });

      handoffSpawned = applied.handoffSpawned === true;
      if (!handoffSpawned) {
        await sendState("*", {
          ...(reqId ? { reqId } : {}),
          ...meta,
          hasUpdate: false,
          status: "done",
          message: `Agent 已更新至 v${core.latest}`,
        });
      }
    } catch (e) {
      const rolledBack = Boolean((e as { rolledBack?: unknown })?.rolledBack);
      const errMsg = String((e as Error)?.message ?? e).slice(0, 500);
      log("warn", "updater", "remote update.apply failed", { error: errMsg.slice(0, 160), rolledBack });
      await sendState("*", {
        ...(reqId ? { reqId } : {}),
        ...meta,
        status: "error",
        error: errMsg,
        message: rolledBack ? `更新失败，已自动回滚至旧版本：${errMsg}` : `更新失败：${errMsg}`,
        rolledBack,
      });
    } finally {
      if (handoffSpawned) {
        // 交接至 __finish-update 后本进程即将停机；加兜底计时器避免极端情况下永久锁死
        const resetTimer = setTimeout(() => { applying = false; }, 15_000);
        (resetTimer as unknown as { unref?: () => void }).unref?.();
      } else {
        applying = false;
      }
    }
  }

  return {
    isApplying: () => applying,
    waitForIdle: async () => {
      if (activeTask) await activeTask;
    },
    handle: async (from, msg) => {
      if (msg.type === "update.check") {
        const res = await checkFn(deps.home, { ...(msg.force ? { force: true } : {}) });
        const core = res.core;
        if (core.error) {
          await sendState(from, {
            ...(msg.reqId ? { reqId: msg.reqId } : {}),
            status: "error",
            repo: core.repo,
            checkedAt: res.checkedAt,
            error: core.error,
            message: `检查更新失败：${core.error}`,
          });
          await sendAck(from, msg.reqId, false, "check_failed", core.error);
          return true;
        }
        await sendState(from, {
          ...(msg.reqId ? { reqId: msg.reqId } : {}),
          status: "idle",
          repo: core.repo,
          ...(core.latest ? { latestVersion: core.latest } : {}),
          hasUpdate: core.hasUpdate,
          required: Boolean(core.required),
          ...(core.releaseUrl ? { releaseUrl: core.releaseUrl } : {}),
          ...(core.publishedAt ? { publishedAt: core.publishedAt } : {}),
          ...(core.notes ? { notes: core.notes } : {}),
          checkedAt: res.checkedAt,
          message: core.hasUpdate && core.latest ? `发现新版本 v${core.latest}` : "当前已是最新版本",
        });
        await sendAck(from, msg.reqId, true);
        return true;
      }

      if (msg.type === "update.apply") {
        if (!canSelfUpdate()) {
          await sendState(from, {
            ...(msg.reqId ? { reqId: msg.reqId } : {}),
            status: "error",
            error: DEV_MODE_REFUSE_MSG,
            message: DEV_MODE_REFUSE_MSG,
            rolledBack: false,
          });
          await sendAck(from, msg.reqId, false, "unsupported_runtime", DEV_MODE_REFUSE_MSG);
          return true;
        }
        if (applying) {
          await sendAck(from, msg.reqId, false, "update_in_progress", "已有更新任务正在进行中，请勿重复触发");
          return true;
        }
        applying = true;
        await sendAck(from, msg.reqId, true);
        const task = runApply(msg.reqId).finally(() => {
          if (activeTask === task) activeTask = null;
        });
        activeTask = task;
        return true;
      }

      return false;
    },
  };
}
