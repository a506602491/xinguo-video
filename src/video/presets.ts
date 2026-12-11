/**
 * 视频剪辑的选项表：调色、转场、字体、文字预设、贴纸、文字动画、导出档位。
 *
 * 调色预设存的是 CSS filter 串——预览用 ctx.filter 直接吃，导出时同一个串喂给同一个合成函数，
 * 所以两边必然一致。想加预设就在这里加一行，不用碰渲染代码。
 */
import type {
  AudioCompressorParams,
  AudioEqBand,
  BlendMode,
  ClipInAnim,
  ClipOutAnim,
  EffectKind,
  TextStyle,
  TextAnimation,
  TransitionKind,
} from "./types";

export interface FilterPreset {
  id: string;
  name: string;
  css: string;
  /** 列表上的色块 */
  swatch: string;
}

export const FILTERS: FilterPreset[] = [
  { id: "none", name: "原片", css: "", swatch: "linear-gradient(135deg,#c9cede,#eef1f7)" },
  { id: "fresh", name: "清新", css: "saturate(1.16) contrast(1.04) brightness(1.05)", swatch: "linear-gradient(135deg,#7ee0c0,#dff7ee)" },
  { id: "warm", name: "暖阳", css: "sepia(0.24) saturate(1.2) brightness(1.05)", swatch: "linear-gradient(135deg,#ffb35c,#ffe6c2)" },
  { id: "cool", name: "冷调", css: "hue-rotate(-12deg) saturate(1.1) brightness(1.02)", swatch: "linear-gradient(135deg,#5aa9ff,#d6ecff)" },
  { id: "mono", name: "黑白", css: "grayscale(1) contrast(1.08)", swatch: "linear-gradient(135deg,#4a4a4a,#dcdcdc)" },
  { id: "retro", name: "复古", css: "sepia(0.45) saturate(0.9) contrast(0.95) brightness(1.02)", swatch: "linear-gradient(135deg,#a9793f,#e7d3b0)" },
  { id: "film", name: "电影", css: "contrast(1.12) saturate(0.92) brightness(0.97)", swatch: "linear-gradient(135deg,#2f4a63,#9fb4c7)" },
  { id: "vivid", name: "高对比", css: "contrast(1.25) saturate(1.3)", swatch: "linear-gradient(135deg,#ff4d6d,#ffd166)" },
  { id: "soft", name: "柔光", css: "brightness(1.07) saturate(1.05) contrast(0.94)", swatch: "linear-gradient(135deg,#ffc9de,#fff2f7)" },
  { id: "fade", name: "褪色", css: "saturate(0.75) contrast(0.9) brightness(1.08)", swatch: "linear-gradient(135deg,#b8b3a8,#eeeae2)" },
  { id: "dark", name: "暗调", css: "brightness(0.9) contrast(1.2) saturate(1.05)", swatch: "linear-gradient(135deg,#1f2430,#6d7488)" },
  { id: "dream", name: "梦幻", css: "saturate(1.25) brightness(1.08) hue-rotate(8deg)", swatch: "linear-gradient(135deg,#b18cff,#ffd6f5)" },
];

export const filterById = (id: string): FilterPreset =>
  FILTERS.find((f) => f.id === id) ?? FILTERS[0];

/**
 * 混合模式：画中画压字、光效叠加时用。
 * 名字与 CSS/Photoshop 的习惯一致，底层直接换成 canvas 的 globalCompositeOperation。
 */
export const BLEND_MODES: { id: BlendMode; name: string }[] = [
  { id: "normal", name: "正常" },
  { id: "screen", name: "滤色" },
  { id: "multiply", name: "正片叠底" },
  { id: "overlay", name: "叠加" },
  { id: "lighten", name: "变亮" },
  { id: "darken", name: "变暗" },
];

export interface AdjustPreset {
  id: string;
  name: string;
  brightness: number;
  contrast: number;
  saturation: number;
  hue: number;
  blur: number;
  vignette: number;
}

/** 一键调色：把几个滑条的组合存成一档，点一下就能回到常见风格 */
export const ADJUST_PRESETS: AdjustPreset[] = [
  { id: "none", name: "复位", brightness: 0, contrast: 0, saturation: 0, hue: 0, blur: 0, vignette: 0 },
  { id: "bright", name: "提亮", brightness: 0.12, contrast: 0.05, saturation: 0.08, hue: 0, blur: 0, vignette: 0 },
  { id: "deep", name: "浓郁", brightness: -0.04, contrast: 0.18, saturation: 0.2, hue: 0, blur: 0, vignette: 0.12 },
  { id: "cinema", name: "电影感", brightness: -0.02, contrast: 0.1, saturation: -0.05, hue: 6, blur: 0, vignette: 0.24 },
  { id: "dreamy", name: "柔焦", brightness: 0.08, contrast: -0.06, saturation: 0.06, hue: 0, blur: 2, vignette: 0.08 },
  { id: "gray", name: "灰调", brightness: 0, contrast: -0.05, saturation: -0.35, hue: 0, blur: 0, vignette: 0.15 },
];

export const adjustById = (id: string): AdjustPreset =>
  ADJUST_PRESETS.find((p) => p.id === id) ?? ADJUST_PRESETS[0];

export interface TransitionPreset {
  type: TransitionKind;
  name: string;
  icon: string;
  duration: number;
}

export const TRANSITIONS: TransitionPreset[] = [
  { type: "none", name: "无", icon: "mdi-minus", duration: 0 },
  { type: "fade", name: "淡化", icon: "mdi-water-opacity", duration: 0.6 },
  { type: "black", name: "闪黑", icon: "mdi-square", duration: 0.6 },
  { type: "white", name: "闪白", icon: "mdi-square-outline", duration: 0.5 },
  { type: "wipeLeft", name: "向左擦除", icon: "mdi-arrow-left-bold-box-outline", duration: 0.6 },
  { type: "wipeRight", name: "向右擦除", icon: "mdi-arrow-right-bold-box-outline", duration: 0.6 },
  { type: "wipeUp", name: "向上擦除", icon: "mdi-arrow-up-bold-box-outline", duration: 0.6 },
  { type: "wipeDown", name: "向下擦除", icon: "mdi-arrow-down-bold-box-outline", duration: 0.6 },
  { type: "wipeDiag", name: "对角擦除", icon: "mdi-arrow-top-left-bold-box-outline", duration: 0.7 },
  { type: "blinds", name: "百叶窗", icon: "mdi-blinds", duration: 0.7 },
  { type: "slideLeft", name: "向左滑动", icon: "mdi-arrow-left-thick", duration: 0.6 },
  { type: "slideRight", name: "向右滑动", icon: "mdi-arrow-right-thick", duration: 0.6 },
  { type: "slideUp", name: "向上滑动", icon: "mdi-arrow-up-thick", duration: 0.6 },
  { type: "slideDown", name: "向下滑动", icon: "mdi-arrow-down-thick", duration: 0.6 },
  { type: "zoomIn", name: "放大进入", icon: "mdi-magnify-plus-outline", duration: 0.6 },
  { type: "zoomOut", name: "缩小退出", icon: "mdi-magnify-minus-outline", duration: 0.6 },
  { type: "spin", name: "旋转", icon: "mdi-rotate-3d-variant", duration: 0.8 },
  { type: "blur", name: "模糊", icon: "mdi-blur", duration: 0.8 },
  { type: "glitch", name: "故障", icon: "mdi-vector-polyline", duration: 0.7 },
  { type: "shake", name: "抖动", icon: "mdi-vibrate", duration: 0.6 },
  { type: "circle", name: "圆形展开", icon: "mdi-circle-outline", duration: 0.7 },
];

export interface EffectPreset {
  type: EffectKind;
  name: string;
  icon: string;
  /** 新加一条时的默认强度 0~1 */
  amount: number;
  hint: string;
}

/**
 * 动态特效：与调色滤镜不同，它按时间变化。
 * 变换类（抖动/心跳/旋转/呼吸缩放）在摆位时求值，视觉类（发光/重影/故障）多画几遍，
 * 叠加类（颗粒/扫描线/老电影/闪白）在片段画面上盖一层；都在 composite.ts 里一次性算好，
 * 预览与导出走同一份，所以强度拖到多少两边就是多少。
 */
export const EFFECTS: EffectPreset[] = [
  { type: "shake", name: "抖动", icon: "mdi-vibrate", amount: 0.6, hint: "手持感晃动，逐帧随机" },
  { type: "pulse", name: "心跳", icon: "mdi-heart-pulse", amount: 0.6, hint: "跟着节拍一缩一放" },
  { type: "spin", name: "旋转", icon: "mdi-rotate-right", amount: 0.4, hint: "整段匀速转动，强度即转速" },
  { type: "zoom", name: "呼吸缩放", icon: "mdi-magnify-scan", amount: 0.5, hint: "缓慢放大再收回，不改变时长" },
  { type: "glow", name: "发光", icon: "mdi-white-balance-sunny", amount: 0.5, hint: "画面边缘泛出柔光" },
  { type: "ghost", name: "重影", icon: "mdi-content-duplicate", amount: 0.5, hint: "左右错位叠一层半透明影子" },
  { type: "glitch", name: "故障", icon: "mdi-vector-polyline", amount: 0.5, hint: "随机横条错位，像信号干扰" },
  { type: "grain", name: "胶片颗粒", icon: "mdi-grain", amount: 0.4, hint: "均匀噪点，像早期胶片" },
  { type: "scanline", name: "扫描线", icon: "mdi-television-guide", amount: 0.4, hint: "CRT 横纹与一条缓慢下移的亮带" },
  { type: "oldfilm", name: "老电影", icon: "mdi-movie-open", amount: 0.5, hint: "泛黄、划痕、边缘发暗、亮度忽明忽暗" },
  { type: "flash", name: "闪白", icon: "mdi-flash", amount: 0.5, hint: "以固定节奏闪白，不是随机爆闪" },
];

export const effectByType = (type: EffectKind): EffectPreset =>
  EFFECTS.find((e) => e.type === type) ?? EFFECTS[0];

export const transitionByType = (t: TransitionKind | undefined): TransitionPreset =>
  TRANSITIONS.find((x) => x.type === (t ?? "none")) ?? TRANSITIONS[0];

export interface FontOption {
  label: string;
  family: string;
  /** 下拉分组：常用 / 中文风格 / 西文；缺省按「常用」显示 */
  group?: string;
}

/**
 * 字体列表只收系统自带的：列出来的机器上没装，预览和导出会一起退回默认字体。
 * 「中文风格」里有一部分来自 Windows 中文补充包或 Office（华文/方正几款），
 * 没装时同样回退；要保证一致就自己导入字体文件（见 media/fonts.ts）。
 */
export const FONTS: FontOption[] = [
  { label: "微软雅黑", family: '"Microsoft YaHei"', group: "常用" },
  { label: "微软雅黑 细体", family: '"Microsoft YaHei Light"', group: "常用" },
  { label: "黑体", family: "SimHei", group: "常用" },
  { label: "宋体", family: "SimSun", group: "常用" },
  { label: "楷体", family: "KaiTi", group: "常用" },
  { label: "仿宋", family: "FangSong", group: "常用" },
  { label: "等线", family: "DengXian", group: "常用" },
  { label: "等线 细体", family: '"DengXian Light"', group: "常用" },
  { label: "新宋体", family: "NSimSun", group: "中文风格" },
  { label: "隶书", family: "LiSu", group: "中文风格" },
  { label: "幼圆", family: "YouYuan", group: "中文风格" },
  { label: "华文行楷", family: "STXingkai", group: "中文风格" },
  { label: "华文新魏", family: "STXinwei", group: "中文风格" },
  { label: "华文琥珀", family: "STHupo", group: "中文风格" },
  { label: "华文彩云", family: "STCaiyun", group: "中文风格" },
  { label: "华文细黑", family: "STXihei", group: "中文风格" },
  { label: "华文宋体", family: "STSong", group: "中文风格" },
  { label: "华文隶书", family: "STLiti", group: "中文风格" },
  { label: "方正舒体", family: "FZShuTi", group: "中文风格" },
  { label: "方正姚体", family: "FZYaoTi", group: "中文风格" },
  { label: "Arial", family: "Arial", group: "西文" },
  { label: "Arial Black", family: '"Arial Black"', group: "西文" },
  { label: "Georgia", family: "Georgia", group: "西文" },
  { label: "Impact", family: "Impact", group: "西文" },
  { label: "Times New Roman", family: '"Times New Roman"', group: "西文" },
  { label: "Verdana", family: "Verdana", group: "西文" },
  { label: "Tahoma", family: "Tahoma", group: "西文" },
  { label: "Trebuchet MS", family: '"Trebuchet MS"', group: "西文" },
  { label: "Courier New", family: '"Courier New"', group: "西文" },
  { label: "Consolas", family: "Consolas", group: "西文" },
  { label: "Segoe UI", family: '"Segoe UI"', group: "西文" },
  { label: "Calibri", family: "Calibri", group: "西文" },
  { label: "Cambria", family: "Cambria", group: "西文" },
  { label: "Comic Sans MS", family: '"Comic Sans MS"', group: "西文" },
  { label: "Segoe Script", family: '"Segoe Script"', group: "西文" },
];

export interface TextPreset {
  id: string;
  name: string;
  style: TextStyle;
}

export const DEFAULT_TEXT: TextStyle = {
  text: "双击这里改文字",
  fontSize: 72,
  fontFamily: '"Microsoft YaHei"',
  bold: true,
  italic: false,
  underline: false,
  color: "#ffffff",
  strokeColor: "#000000",
  strokeWidth: 0,
  background: "",
  padding: 0.35,
  radius: 8,
  align: "center",
  letterSpacing: 0,
  lineHeight: 1.35,
  shadow: true,
  gradientOn: false,
  gradientFrom: "#ffe08a",
  gradientTo: "#f5a623",
  glowColor: "#ffd166",
  glowSize: 0,
  depth: 0,
  depthColor: "#3a2410",
};

/** 花字（渐变 / 发光 / 立体 / 粗描边）：全部用 canvas 现画，不依赖外部素材与授权 */
export const TEXT_PRESETS: TextPreset[] = [
  { id: "title", name: "大标题", style: { ...DEFAULT_TEXT, text: "标题文字", fontSize: 110, shadow: true } },
  { id: "subtitle", name: "字幕", style: { ...DEFAULT_TEXT, text: "这是一句字幕", fontSize: 56, bold: false, strokeWidth: 4, shadow: false } },
  { id: "stroke", name: "描边字", style: { ...DEFAULT_TEXT, text: "描边文字", fontSize: 84, color: "#ffe066", strokeColor: "#1f2430", strokeWidth: 10 } },
  { id: "bar", name: "底条文字", style: { ...DEFAULT_TEXT, text: "底条说明", fontSize: 52, bold: false, background: "rgba(0,0,0,0.62)", padding: 0.5, radius: 6, shadow: false } },
  { id: "soft", name: "柔和白字", style: { ...DEFAULT_TEXT, text: "柔和白字", fontSize: 66, bold: false, color: "#f7f7fb", strokeWidth: 2, strokeColor: "rgba(0,0,0,0.5)" } },
  { id: "hot", name: "强调红字", style: { ...DEFAULT_TEXT, text: "重点强调", fontSize: 92, color: "#ff4d4f", strokeColor: "#ffffff", strokeWidth: 8 } },
  {
    id: "gold",
    name: "金色渐变",
    style: { ...DEFAULT_TEXT, text: "金色标题", fontSize: 100, color: "#ffe08a", gradientOn: true, gradientFrom: "#fff3b0", gradientTo: "#e08a1e", strokeColor: "#4a2f08", strokeWidth: 7, shadow: true, glowColor: "#ffcf6b", glowSize: 14 },
  },
  {
    id: "neon",
    name: "霓虹发光",
    style: { ...DEFAULT_TEXT, text: "霓虹发光", fontSize: 92, color: "#eaf7ff", strokeColor: "#123a52", strokeWidth: 4, glowColor: "#4ad2ff", glowSize: 22, shadow: false },
  },
  {
    id: "depth",
    name: "立体字",
    style: { ...DEFAULT_TEXT, text: "立体字", fontSize: 96, color: "#ffd166", strokeColor: "#3a2410", strokeWidth: 5, depth: 7, depthColor: "#8a3b12", shadow: false },
  },
  {
    id: "candy",
    name: "糖果渐变",
    style: { ...DEFAULT_TEXT, text: "糖果渐变", fontSize: 96, color: "#ffd3f2", gradientOn: true, gradientFrom: "#ff9ae0", gradientTo: "#6fd3ff", strokeColor: "#ffffff", strokeWidth: 6, glowColor: "#ffb3e6", glowSize: 12 },
  },
  {
    id: "variety",
    name: "综艺粗描边",
    style: { ...DEFAULT_TEXT, text: "综艺大字", fontSize: 104, color: "#ffffff", strokeColor: "#1c1c28", strokeWidth: 14, shadow: true, depth: 3, depthColor: "#1c1c28" },
  },
  {
    id: "ice",
    name: "冰蓝渐变",
    style: { ...DEFAULT_TEXT, text: "冰蓝渐变", fontSize: 96, color: "#d8f3ff", gradientOn: true, gradientFrom: "#e9fbff", gradientTo: "#3f8cff", strokeColor: "#0d2f5c", strokeWidth: 6, glowColor: "#8ec9ff", glowSize: 12 },
  },
];

/** 字幕默认样式：比花字克制，重点在「隔屏也看得清」 */
export const SUBTITLE_BASE: TextStyle = {
  ...DEFAULT_TEXT,
  fontSize: 56,
  bold: false,
  strokeWidth: 4,
  shadow: false,
};

export interface SubtitleStylePreset {
  id: string;
  name: string;
  style: TextStyle;
}

/** 一键套用的字幕样式；只换外观，不改每一条的文字 */
export const SUBTITLE_STYLES: SubtitleStylePreset[] = [
  { id: "plain", name: "白字黑边", style: { ...SUBTITLE_BASE } },
  { id: "yellow", name: "黄字黑边", style: { ...SUBTITLE_BASE, color: "#ffe066" } },
  {
    id: "bar",
    name: "半透明底条",
    style: { ...SUBTITLE_BASE, strokeWidth: 0, background: "rgba(0,0,0,0.55)", padding: 0.55, radius: 6 },
  },
  {
    id: "round",
    name: "圆角黑板",
    style: { ...SUBTITLE_BASE, strokeWidth: 0, background: "rgba(0,0,0,0.72)", padding: 0.62, radius: 18 },
  },
  { id: "soft", name: "柔和阴影", style: { ...SUBTITLE_BASE, strokeWidth: 0, shadow: true } },
  { id: "big", name: "竖屏大字", style: { ...SUBTITLE_BASE, fontSize: 76, strokeWidth: 7 } },
];

export const DEFAULT_TEXT_ANIM: TextAnimation = { in: "none", out: "none", duration: 0.4, strength: 1 };

export const TEXT_IN_ANIMS: { id: TextAnimation["in"]; name: string }[] = [
  { id: "none", name: "无" },
  { id: "fade", name: "淡入" },
  { id: "rise", name: "上滑" },
  { id: "drop", name: "下落" },
  { id: "bounce", name: "弹跳" },
  { id: "zoom", name: "放大" },
  { id: "typewriter", name: "打字机" },
  { id: "strokeBlink", name: "描边闪烁" },
];

export const TEXT_OUT_ANIMS: { id: TextAnimation["out"]; name: string }[] = [
  { id: "none", name: "无" },
  { id: "fade", name: "淡出" },
  { id: "fall", name: "下坠" },
  { id: "bounce", name: "弹跳" },
  { id: "zoom", name: "缩小" },
  { id: "strokeBlink", name: "描边闪烁" },
];

/** 视频/图片片段的入场、出场：剪辑里最常用的几档，预览与导出共用同一套绘制 */
export const CLIP_IN_ANIMS: { id: ClipInAnim; name: string }[] = [
  { id: "none", name: "无" },
  { id: "fade", name: "淡入" },
  { id: "slideUp", name: "上滑入" },
  { id: "slideDown", name: "下滑入" },
  { id: "slideLeft", name: "左滑入" },
  { id: "slideRight", name: "右滑入" },
  { id: "zoomIn", name: "放大进入" },
  { id: "zoomOut", name: "缩小进入" },
];

export const CLIP_OUT_ANIMS: { id: ClipOutAnim; name: string }[] = [
  { id: "none", name: "无" },
  { id: "fade", name: "淡出" },
  { id: "slideUp", name: "上滑出" },
  { id: "slideDown", name: "下滑出" },
  { id: "slideLeft", name: "左滑出" },
  { id: "slideRight", name: "右滑出" },
  { id: "zoomIn", name: "放大退出" },
  { id: "zoomOut", name: "缩小退出" },
];

/** 动画列表的 id 集合，读老工程时用来校验 */
export const CLIP_ANIM_IDS = new Set<string>(CLIP_IN_ANIMS.map((a) => a.id));

export interface VoicePreset {
  id: string;
  name: string;
  hint: string;
  /** 音高变化（半音）：正数变尖、负数变沉；导出时按它算重采样倍率 */
  semitones: number;
}

/**
 * 变声：只用「重采样 + 补偿时长」这一条链路，不动片段的时长与口型同步。
 * 试听与预览走原声，这三档只在导出时生效（和降噪/EQ 同一口径）。
 */
export const VOICES: VoicePreset[] = [
  { id: "", name: "原声", hint: "不做变声", semitones: 0 },
  { id: "kid", name: "童声", hint: "音高 +4 半音", semitones: 4 },
  { id: "cartoon", name: "卡通", hint: "音高 +7 半音", semitones: 7 },
  { id: "deep", name: "低沉", hint: "音高 −3 半音", semitones: -3 },
  { id: "uncle", name: "大叔", hint: "音高 −5 半音", semitones: -5 },
  { id: "monster", name: "怪兽", hint: "音高 −8 半音", semitones: -8 },
];

export const voiceById = (id: string): VoicePreset => VOICES.find((v) => v.id === id) ?? VOICES[0];

export interface StickerPack {
  id: string;
  name: string;
  items: string[];
}

/**
 * 贴纸包：仍然全部是系统 emoji，按主题分组——只是把同一套字体的码位分门别类，
 * 不引入第三方图片素材，也就没有素材包授权问题。想要自己的贴纸图，
 * 在文字面板里「导入贴纸图」，会作为小尺寸画中画铺到轨道上。
 */
export const STICKER_PACKS: StickerPack[] = [
  {
    id: "common",
    name: "常用",
    items: [
      "😀", "😂", "🥰", "😎", "🤔", "😭", "👍", "👏", "🙏", "💪",
      "🔥", "✨", "⭐", "💡", "🎯", "🎉", "🎁", "❤️", "💔", "👀",
      "🚀", "⏰", "📌", "✅", "❌", "⚠️", "💰", "🎵", "🎬", "📷",
    ],
  },
  {
    id: "faces",
    name: "表情",
    items: [
      "😃", "😄", "😁", "😆", "😅", "🤣", "😊", "🙂", "🙃", "😉",
      "😍", "🤩", "😘", "😗", "😙", "😚", "🤗", "🤭", "🤫", "😐",
      "😑", "😶", "😏", "😒", "🙄", "😬", "😮", "😲", "😴", "😷",
      "🤒", "😇", "🥳", "😤", "😡", "😱", "😨", "😰", "😥", "😢",
    ],
  },
  {
    id: "hands",
    name: "手势",
    items: [
      "👋", "🤚", "✋", "🖐️", "✌️", "🤞", "🤟", "🤘", "👌", "🤏",
      "👈", "👉", "👆", "👇", "☝️", "👎", "✊", "👊", "🤛", "🤜",
      "👏", "🙌", "🤝", "🙏",
    ],
  },
  {
    id: "symbols",
    name: "符号",
    items: [
      "❤️", "🧡", "💛", "💚", "💙", "💜", "🖤", "💔", "💯", "💢",
      "💥", "💫", "💦", "💤", "💬", "❗", "❓", "‼️", "⁉️", "➕",
      "➖", "✔️", "🔴", "🟠", "🟡", "🟢", "🔵", "🟣", "⚡", "🔔",
    ],
  },
  {
    id: "festival",
    name: "节日",
    items: [
      "🎉", "🎊", "🎈", "🎁", "🎂", "🎄", "🎃", "🧨", "🎆", "🎇",
      "🧧", "🏮", "🎏", "🎐", "🎀", "🌸", "🌹", "🌈", "☀️", "🌙",
      "❄️", "🍀", "🥮", "🍬",
    ],
  },
  {
    id: "life",
    name: "生活",
    items: [
      "📱", "💻", "⌨️", "🎧", "🎤", "🎮", "📺", "📻", "✏️", "📝",
      "📚", "💳", "🛒", "🍔", "🍕", "🍜", "🍺", "☕", "🍎", "✈️",
      "🚗", "🏠", "🐶", "🐱", "🌻", "🌍",
    ],
  },
];

/** 老代码只想要「全部贴纸」时用这个扁平表；新界面按包分组展示 */
export const EMOJI_STICKERS = STICKER_PACKS.flatMap((p) => p.items);

export const SPEED_PRESETS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];

export interface ExportPreset {
  id: string;
  name: string;
  /** WebCodecs 目标码率（bps），按 1080p30 给，实际按分辨率/帧率缩放 */
  bitrate: number;
  hint: string;
}

export const EXPORT_PRESETS: ExportPreset[] = [
  { id: "high", name: "高质量", bitrate: 14_000_000, hint: "文件更大，细节与快速运动更稳" },
  { id: "medium", name: "推荐", bitrate: 8_000_000, hint: "画质与体积平衡，日常发这个" },
  { id: "low", name: "小文件", bitrate: 4_000_000, hint: "体积优先，暗部与快速运动会有块状" },
];

export type ExportFormat = "mp4" | "mov" | "gif" | "audio";
export type AudioExportFormat = "m4a" | "mp3";

export interface ExportFormatOption {
  id: ExportFormat;
  name: string;
  hint: string;
  ext: string;
}

/** 导出容器：MP4/MOV 走同一条 H.264 管道，GIF 由 ffmpeg 再转一遍，audio 只混音轨 */
export const EXPORT_FORMATS: ExportFormatOption[] = [
  { id: "mp4", name: "MP4 视频", hint: "最通用，发哪里都行", ext: "mp4" },
  { id: "mov", name: "MOV 视频", hint: "给剪辑软件继续加工的中间片", ext: "mov" },
  { id: "gif", name: "GIF 动图", hint: "无声循环动图，长边缩到 720", ext: "gif" },
  { id: "audio", name: "只导音频", hint: "只混音轨，不带画面", ext: "m4a" },
];

/**
 * 成片画幅适配：工程画幅和平台画幅不一致时，整帧怎么放进成片画布。
 *   native  按目标画布重新排版（现有行为，默认）
 *   contain 等比缩放到完整可见，空出来的地方填工程底色
 *   cover   等比放大到铺满，超出的部分裁掉
 *   blur    等比可见，空出来的地方用画面本身模糊填充
 */
export type ExportAspectFit = "native" | "contain" | "cover" | "blur";

export interface PlatformPreset {
  id: string;
  name: string;
  width: number;
  height: number;
  fps: number;
  /** 目标视频码率（bps）；选中这个平台时直接用它，不再按画质档缩放 */
  bitrate: number;
  /** 音轨码率（bps） */
  audioBitrate: number;
  /** 一键带出的画幅适配 */
  fit: ExportAspectFit;
  hint: string;
}

/**
 * 平台预设只是参数组合：分辨率、帧率、码率、音频码率、画幅适配，
 * 点一下全部带出，导出流程本身（WebCodecs + ffmpeg 双路径）不变。
 */
export const PLATFORM_PRESETS: PlatformPreset[] = [
  { id: "douyin", name: "抖音", width: 1080, height: 1920, fps: 30, bitrate: 12_000_000, audioBitrate: 192_000, fit: "cover", hint: "竖屏 9:16 · 12Mbps" },
  { id: "shipinhao", name: "视频号", width: 1080, height: 1260, fps: 30, bitrate: 10_000_000, audioBitrate: 192_000, fit: "cover", hint: "竖屏 6:7 · 10Mbps" },
  { id: "xiaohongshu", name: "小红书", width: 1080, height: 1440, fps: 30, bitrate: 10_000_000, audioBitrate: 192_000, fit: "cover", hint: "竖屏 3:4 · 10Mbps" },
  { id: "bilibili", name: "B站", width: 1920, height: 1080, fps: 30, bitrate: 12_000_000, audioBitrate: 256_000, fit: "contain", hint: "横屏 16:9 · 12Mbps" },
  { id: "wechat", name: "微信", width: 1080, height: 1080, fps: 30, bitrate: 8_000_000, audioBitrate: 128_000, fit: "cover", hint: "方形 1:1 · 8Mbps" },
  { id: "youtube", name: "YouTube", width: 1920, height: 1080, fps: 30, bitrate: 12_000_000, audioBitrate: 192_000, fit: "contain", hint: "横屏 16:9 · 12Mbps" },
];

/** GIF 长边上限与帧率：再高文件会大到发不出去，这两个数导出弹窗里会如实写出来 */
export const GIF_MAX_SIDE = 720;
export const GIF_FPS = 12;

export interface AudioEqPreset {
  id: string;
  name: string;
  hint: string;
  /** 频段定义：预览的 Biquad 与导出的 ffmpeg 滤镜都由它生成 */
  bands: AudioEqBand[];
  /** 预设自带的压缩（「压缩」预设用） */
  comp?: AudioCompressorParams;
}

/** 音频 EQ 预设：只存频段，导出侧与预览侧各自按同一组参数拼链路 */
export const AUDIO_EQS: AudioEqPreset[] = [
  { id: "none", name: "原声", hint: "不额外处理", bands: [] },
  {
    id: "voice",
    name: "人声",
    hint: "压低浑浊、抬一点清晰度",
    bands: [
      { kind: "peaking", freq: 220, gain: -4, q: 1 },
      { kind: "peaking", freq: 3000, gain: 3, q: 1 },
    ],
  },
  { id: "bass", name: "低频", hint: "低频更厚", bands: [{ kind: "lowshelf", freq: 110, gain: 6, q: 0.7 }] },
  { id: "treble", name: "高频", hint: "提亮细节与齿音", bands: [{ kind: "highshelf", freq: 3000, gain: 6, q: 0.7 }] },
  {
    id: "warm",
    name: "温暖",
    hint: "中低频加一点、中高频收一点",
    bands: [
      { kind: "peaking", freq: 500, gain: 2, q: 1 },
      { kind: "peaking", freq: 2500, gain: -2, q: 1 },
    ],
  },
  {
    id: "punch",
    name: "压缩",
    hint: "动态压紧，手机外放更响",
    bands: [],
    comp: { threshold: -18, ratio: 3, attack: 10, release: 200 },
  },
];

export const audioEqById = (id: string): AudioEqPreset =>
  AUDIO_EQS.find((e) => e.id === id) ?? AUDIO_EQS[0];

/** 导出只给 H.264：WebView2 的硬件编码器对它最稳 */
export const VIDEO_CODEC = "avc1.42001f";
export const AUDIO_BITRATE = 192_000;
