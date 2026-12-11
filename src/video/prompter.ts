/**
 * 提词器：台词、字号、滚动速度都记在本机，下次打开还在。
 * 只存文本和几个数字，跟工程无关——录配音时换个工程照样能用同一份词。
 */
import { reactive } from "vue";

export interface PrompterState {
  text: string;
  /** 字号（px）；提词要一眼看清，默认比正文大不少 */
  fontSize: number;
  /** 滚动速度，像素/秒 */
  speed: number;
  /** 镜像：给带分光镜的实体提词器用 */
  mirror: boolean;
}

const STORE_KEY = "xinguo-video-prompter";
const DEFAULT_TEXT =
  "把要念的台词粘到这里，一行一句。\n\n点「滚动」后文字会按设定的速度往上走，录音、录屏时都能用；字号和速度可以边录边调。";

function load(): PrompterState {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) || "{}") as Partial<PrompterState>;
    return {
      text: typeof raw.text === "string" ? raw.text : DEFAULT_TEXT,
      fontSize: clampNum(raw.fontSize, 18, 72, 30),
      speed: clampNum(raw.speed, 8, 200, 42),
      mirror: raw.mirror === true,
    };
  } catch {
    return { text: DEFAULT_TEXT, fontSize: 30, speed: 42, mirror: false };
  }
}

function clampNum(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export const prompter = reactive<PrompterState>(load());

export function savePrompter() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ ...prompter }));
  } catch {
    // 存不下就只在这次会话里记住
  }
}
