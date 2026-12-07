/**
 * Antigravity CLI (agy) ask_question 交互选择卡片桥接：
 * - agy 无 PermissionRequest 阻塞式回调，改为 PreToolUse(ask_question) 触发本地卡片（viaTerminal: true）；
 * - 手机端提交答案后，将选项/多选/自定义输入翻译为 PTY 按键序列回写至 agy TUI；
 * - 若用户在电脑终端先作答，PostToolUse / PostToolUseFailure / Stop 到达时自动关闭卡片并记为电脑处理。
 */
import type { Decision, DecisionAnswer } from "@claudedock/shared";
import { truncateBytes } from "@claudedock/shared";
import type { DecisionManager } from "./decisions";
import { keySequence } from "./input";
import { makeInputPreview, unwrapAgyArgs } from "./tool-format";

type QuestionItem = NonNullable<Decision["questions"]>[number];
type QuestionOption = QuestionItem["options"][number];

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function parseOption(raw: unknown): QuestionOption | null {
  if (typeof raw === "string") {
    const label = raw.trim();
    return label ? { label } : null;
  }
  if (!isRec(raw)) return null;
  const label = str(raw.label) ?? str(raw.title) ?? str(raw.value) ?? str(raw.text);
  if (!label) return null;
  const description = str(raw.description);
  const preview = typeof raw.preview === "string" && raw.preview ? truncateBytes(raw.preview, 4096) : undefined;
  return {
    label,
    ...(description ? { description } : {}),
    ...(preview ? { preview } : {}),
  };
}

function parseSingleQuestion(raw: unknown): QuestionItem | null {
  if (!isRec(raw)) return null;
  const question = str(raw.question) ?? str(raw.prompt) ?? str(raw.text) ?? str(raw.title);
  const header = str(raw.header);
  const multiSelect = raw.multiSelect === true || raw.multi_select === true || raw.multiple === true;
  const rawOptions = Array.isArray(raw.options) ? raw.options : (Array.isArray(raw.choices) ? raw.choices : []);
  const options = rawOptions.map(parseOption).filter((x): x is QuestionOption => x !== null);
  if (!question && options.length === 0) return null;
  return {
    question: question ?? header ?? "请选择",
    ...(header ? { header } : {}),
    multiSelect,
    options,
  };
}

/** 解析 agy ask_question 工具入参（兼容 questions 数组、单题根对象与双重 JSON 字符串编码） */
export function parseAgyAskQuestions(rawInput: unknown): QuestionItem[] | null {
  const input = unwrapAgyArgs(rawInput);
  if (Array.isArray(input.questions)) {
    const parsed = input.questions.map(parseSingleQuestion).filter((x): x is QuestionItem => x !== null);
    return parsed.length > 0 ? parsed : null;
  }
  const single = parseSingleQuestion(input);
  return single ? [single] : null;
}

function findOptionIndex(options: QuestionOption[], picked: string): number {
  const exact = options.findIndex((o) => o.label === picked);
  if (exact >= 0) return exact;
  const low = picked.toLowerCase();
  return options.findIndex((o) => o.label.trim().toLowerCase() === low);
}

function encodeFreeText(text: string): string {
  return text.includes("\n") ? `\x1b[200~${text}\x1b[201~` : text;
}

/**
 * 将手机端回答翻译为 agy TUI 可执行的 PTY 按键序列。
 * - 单选匹配预设项：下移 idx 次 + 回车；
 * - 单选自定义文本：下移至「Other / Type something」（options.length 行）+ 写入文本 + 回车；
 * - 多选：按升序移动并按空格勾选匹配项，如有自定义文本再移至底部写入，最后回车确认；
 * - 多题：每题确认后自动跳转下一题，末尾追加一次回车确认汇总提交页。
 */
export function buildAgyAskQuestionSteps(
  questions: QuestionItem[],
  answers: Record<string, string[]>,
  applicationCursor = false,
): string[] {
  const steps: string[] = [];
  const down = keySequence("down", applicationCursor);
  const enter = keySequence("enter", applicationCursor);
  const space = keySequence("space", applicationCursor);
  const fallbackValues = Object.values(answers);

  questions.forEach((q, qIdx) => {
    const rawPicked = answers[q.question] ?? fallbackValues[qIdx] ?? [];
    const picked = rawPicked.map((s) => s.trim()).filter(Boolean);
    const matchedIndicesSet = new Set<number>();
    const customTexts: string[] = [];

    for (const val of picked) {
      const idx = findOptionIndex(q.options, val);
      if (idx >= 0) matchedIndicesSet.add(idx);
      else customTexts.push(val);
    }
    const matchedIndices = [...matchedIndicesSet].sort((a, b) => a - b);

    if (!q.multiSelect) {
      if (matchedIndices.length > 0) {
        const target = matchedIndices[0]!;
        for (let i = 0; i < target; i++) steps.push(down);
        steps.push(enter);
      } else if (customTexts.length > 0) {
        for (let i = 0; i < q.options.length; i++) steps.push(down);
        steps.push(encodeFreeText(customTexts.join(", ")));
        steps.push(enter);
      } else {
        steps.push(enter);
      }
    } else {
      let cursor = 0;
      for (const idx of matchedIndices) {
        for (let i = cursor; i < idx; i++) steps.push(down);
        cursor = idx;
        steps.push(space);
      }
      if (customTexts.length > 0) {
        for (let i = cursor; i < q.options.length; i++) steps.push(down);
        steps.push(encodeFreeText(customTexts.join(", ")));
      }
      steps.push(enter);
    }
  });

  if (questions.length > 1) {
    steps.push(enter);
  }
  return steps;
}

export interface AgyDecisionBridgeOptions {
  decisions: DecisionManager;
  writePty: (data: string) => void;
  getApplicationCursorKeys?: () => boolean;
  stepDelayMs?: number;
  onStateChange?: () => void;
}

interface ActiveAgyQuestion {
  decisionId: string;
  toolUseId?: string;
  toolName: string;
  questions: QuestionItem[];
}

const ASK_QUESTION_TOOLS = new Set(["ask_question", "AskUserQuestion"]);

export class AgyDecisionBridge {
  private opts: AgyDecisionBridgeOptions;
  private active = new Map<string, ActiveAgyQuestion>();
  private disposed = false;

  constructor(opts: AgyDecisionBridgeOptions) {
    this.opts = opts;
  }

  get activeCount(): number {
    return this.active.size;
  }

  /** PreToolUse 到达时识别 ask_question 并打开手机端交互卡片 */
  handlePreToolUse(body: Record<string, unknown>): string | null {
    if (this.disposed) return null;
    // 子代理不会在前台 PTY 弹出交互选择框
    if (typeof body.agent_id === "string" && body.agent_id) return null;
    const toolName = str(body.tool_name) ?? "";
    if (!ASK_QUESTION_TOOLS.has(toolName)) return null;

    const toolUseId = str(body.tool_use_id);
    if (toolUseId) {
      for (const item of this.active.values()) {
        if (item.toolUseId === toolUseId && this.opts.decisions.isLocalOpen(item.decisionId)) {
          return item.decisionId;
        }
      }
    }

    const questions = parseAgyAskQuestions(body.tool_input);
    if (!questions) return null;

    const title = questions.length > 1
      ? `Antigravity 提问（${questions.length} 题）`
      : "Antigravity 提问";
    const inputPreview = makeInputPreview(unwrapAgyArgs(body.tool_input));

    let decisionId = "";
    decisionId = this.opts.decisions.openLocal({
      kind: "question",
      toolName,
      title,
      inputPreview,
      questions,
      viaTerminal: true,
    }, (answer: DecisionAnswer) => {
      const appCursor = this.opts.getApplicationCursorKeys?.() ?? false;
      if (answer.action === "deny") {
        this.active.delete(decisionId);
        void this.dispatchSteps([keySequence("esc", appCursor)]);
        this.opts.onStateChange?.();
        return { ok: true };
      }
      if (answer.action !== "answer") {
        return { ok: false, code: "invalid" };
      }
      const hasAnyValue = Object.values(answer.answers).some((arr) => Array.isArray(arr) && arr.some((x) => x.trim().length > 0));
      if (!hasAnyValue) {
        return { ok: false, code: "invalid" };
      }
      const steps = buildAgyAskQuestionSteps(questions, answer.answers, appCursor);
      this.active.delete(decisionId);
      void this.dispatchSteps(steps);
      this.opts.onStateChange?.();
      return { ok: true };
    });

    this.active.set(decisionId, {
      decisionId,
      ...(toolUseId ? { toolUseId } : {}),
      toolName,
      questions,
    });
    this.opts.onStateChange?.();
    return decisionId;
  }

  /** PostToolUse / PostToolUseFailure 到达：若卡片仍未关闭，视为用户在电脑终端先作答 */
  handlePostToolUse(body: Record<string, unknown>): boolean {
    if (this.active.size === 0) return false;
    const toolName = str(body.tool_name) ?? "";
    const toolUseId = str(body.tool_use_id);

    let matched: ActiveAgyQuestion | undefined;
    if (toolUseId) {
      for (const item of this.active.values()) {
        if (item.toolUseId === toolUseId) {
          matched = item;
          break;
        }
      }
    }
    if (!matched && ASK_QUESTION_TOOLS.has(toolName) && this.active.size === 1) {
      matched = [...this.active.values()][0];
    }
    if (!matched) return false;

    this.active.delete(matched.decisionId);
    if (this.opts.decisions.isLocalOpen(matched.decisionId)) {
      this.opts.decisions.closeLocal(matched.decisionId, "cancelled", "pc");
      this.opts.onStateChange?.();
      return true;
    }
    return false;
  }

  /** Stop / UserPromptSubmit 到达时清理主会话遗留的未关闭提问卡片 */
  handleSessionSignal(event: string, body: Record<string, unknown>): void {
    if (event === "SubagentStop") return;
    if (typeof body.agent_id === "string" && body.agent_id) return;
    if (this.active.size === 0) return;
    const entries = [...this.active.values()];
    this.active.clear();
    let closedAny = false;
    for (const item of entries) {
      if (this.opts.decisions.isLocalOpen(item.decisionId)) {
        this.opts.decisions.closeLocal(item.decisionId, "cancelled", "pc");
        closedAny = true;
      }
    }
    if (closedAny) this.opts.onStateChange?.();
  }

  dispose(): void {
    this.disposed = true;
    const entries = [...this.active.values()];
    this.active.clear();
    for (const item of entries) {
      if (this.opts.decisions.isLocalOpen(item.decisionId)) {
        this.opts.decisions.closeLocal(item.decisionId, "cancelled", "system");
      }
    }
  }

  private async dispatchSteps(steps: string[]): Promise<void> {
    const delay = this.opts.stepDelayMs ?? 60;
    for (let i = 0; i < steps.length; i++) {
      if (this.disposed) return;
      try {
        this.opts.writePty(steps[i]!);
      } catch {
        return;
      }
      if (delay > 0 && i + 1 < steps.length) {
        await Bun.sleep(delay);
      }
    }
  }
}
