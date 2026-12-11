/**
 * 视频剪辑 v2 的工程数据模型。
 *
 * 时间统一用秒（浮点）。时间线上叫 start/duration，素材内部叫 sourceIn，两者靠 speed 换算：
 *   素材出点 = sourceIn + duration × speed
 * 变速只改 speed 与 duration，裁剪只改 start/duration/sourceIn，互不牵扯。
 *
 * 这个类型同时就是工程文件（.xgvp，JSON）的形状。加字段要在 project.ts 的 normalize 里补默认值，
 * 老工程读进来才不会因为缺字段炸掉。
 */

export type MediaKind = "video" | "audio" | "image";

/**
 * 预览副本状态。WebView2 只解得了部分编码/容器：H.264/VP8/VP9/AV1 的 mp4/webm 没问题，
 * HEVC、ProRes、10bit H.264、AC3/DTS、以及 avi/flv/ts 这类容器经常黑屏。
 * 导入时先用 <video> 真解一次，解不了就用随包 ffmpeg 转一份 H.264/AAC 副本，原文件一个字节不动。
 */
export type ProxyState = "none" | "pending" | "ready" | "failed";

export type ProbeState = "loading" | "ready" | "missing";

export interface MediaProbe {
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasVideo: boolean;
  hasAudio: boolean;
  vcodec: string;
  acodec: string;
  pixFmt: string;
  hdr: boolean;
}

export interface MediaAsset {
  id: string;
  name: string;
  kind: MediaKind;
  /** 本机绝对路径（桌面版）；浏览器调试时为空串 */
  path: string;
  /** 预览与取帧地址：桌面版是 asset 协议地址；需要转码时指向预览副本 */
  url: string;
  /** 秒；图片为 0 */
  duration: number;
  width: number;
  height: number;
  /** 源帧率；探不到是 0 */
  fps: number;
  hasVideo: boolean;
  hasAudio: boolean;
  /** 字节 */
  size: number;
  /** dataURL，素材列表用第一张 */
  thumb: string;
  /** 沿时长均匀抽的缩略图，时间线胶片条 */
  thumbs: string[];
  /** 波形峰值 0~1，固定 PEAK_BUCKETS 个桶 */
  peaks: number[];
  vcodec: string;
  acodec: string;
  pixFmt: string;
  /** HDR（PQ / HLG）素材：预览副本会做色调映射转成 SDR，导出成片也是 SDR */
  hdr: boolean;
  proxyPath: string;
  proxyUrl: string;
  proxyState: ProxyState;
  /** 0~100 */
  proxyPercent: number;
  proxyError: string;
  /** 原文件与副本都解不出来时的原因；空串表示可预览 */
  decodeError: string;
  /** 工程恢复时先挂占位素材；探测完成前不能当成断链 */
  probeState: ProbeState;
  /** 工程文件里记下的原始大小 / 时长：文件丢了以后靠它做批量重定位的匹配依据 */
  expectedSize?: number;
  expectedDuration?: number;
  /** 工程文件里记下的内容指纹（大小 + 头尾采样），重定位时确认「同名同大小」是不是同一份 */
  fingerprint?: string;
}

export type TrackKind = "video" | "audio" | "text";

export interface Track {
  id: string;
  kind: TrackKind;
  name: string;
  muted: boolean;
  hidden: boolean;
  locked: boolean;
  /** 轨道音量 0~2：和片段自己的音量相乘 */
  volume: number;
  /** 声像 -1（全左）~1（全右）；0 = 居中 */
  pan: number;
  /** 独奏：顶层任一轨开了独奏，没开独奏的轨道全部静音 */
  solo: boolean;
  /**
   * 轨道级音频处理：降噪 / 三段 EQ / 压缩限幅 / 响度归一化。
   * 作用于这条轨道上的每一段声音，与片段自己的同名处理串起来（不是互相覆盖）。
   */
  audioFx: AudioProcessing;
  clips: Clip[];
}

export type EaseKind = "linear" | "ease" | "easeIn" | "easeOut" | "bezier";

export interface Keyframe {
  /** 相对片段起点的秒数 */
  t: number;
  v: number;
  ease: EaseKind;
  /** ease = "bezier" 时的手柄：[x1, y1, x2, y2]，与 CSS cubic-bezier 同口径；y 允许超出 0~1 做回弹 */
  handle?: [number, number, number, number];
}

/** 可做关键帧的属性 */
export type KeyedProp =
  | "x"
  | "y"
  | "scale"
  | "rotate"
  | "opacity"
  | "maskX"
  | "maskY"
  | "maskW"
  | "maskH"
  | "cropL"
  | "cropT"
  | "cropR"
  | "cropB"
  | "brightness"
  | "contrast"
  | "saturation"
  | "hue"
  | "blur"
  | "vignette";
export type KeyframeMap = Partial<Record<KeyedProp, Keyframe[]>>;

/**
 * 速度曲线 / 音量包络上的一个点。
 * x 是片段内的相对位置 0~1（不存绝对秒数），所以裁剪、分割后只要把曲线重新切一段就行，
 * 片段整体被拉长压短时曲线形状自动跟着走。
 */
export interface CurvePoint {
  x: number;
  v: number;
}

/** 时间线标记点：只是个定位记号，不进画面 */
export interface Marker {
  id: string;
  time: number;
  label: string;
}

/**
 * 一条随时间变化的位移轨迹点：t 是片段内的相对位置 0~1（与速度曲线同口径），
 * x/y 是相对素材画面的比例。防抖的补偿量和主体跟踪的中心都存成这种形状，
 * 裁剪、分割后只要把轨迹按切点重切一段，两边各自归一化即可。
 */
export interface MotionPoint {
  t: number;
  x: number;
  y: number;
}

/** 主体框：x/y 是中心，w/h 是大小，都相对素材画面 0~1 */
export interface TrackBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 智能抠像换背景：透明 / 纯色 / 原背景虚化 */
export type MatteBg = "none" | "color" | "blur";

/** 去水印的三种处理方式：糊掉 / 打格子 / 用周围像素补掉 */
export type WmMode = "blur" | "mosaic" | "inpaint";

/** 背景音乐自动避让人声：有人声时压到 amount，前后 ramp 秒渐变 */
export interface Ducking {
  enabled: boolean;
  /** 压到原音量的多少（0~1） */
  amount: number;
  /** 秒 */
  ramp: number;
}

/** 压缩器参数：阈值 dB / 压缩比 / 启动 ms / 释放 ms */
export interface AudioCompressorParams {
  threshold: number;
  ratio: number;
  attack: number;
  release: number;
}

/** 一段均衡：低架 / 峰值 / 高架。预览用 BiquadFilter，导出用同名 ffmpeg 滤镜 */
export interface AudioEqBand {
  kind: "lowshelf" | "peaking" | "highshelf";
  /** Hz */
  freq: number;
  /** dB */
  gain: number;
  /** 峰值带宽（Q）；架式滤波忽略 */
  q: number;
}

/**
 * 一套音频处理参数。片段的字段是扁平的（老工程兼容），轨道挂在 audioFx 上，
 * 两边都走 audio/chain.ts 的同一套解析与滤镜生成，预览和导出才不会各调一套。
 */
export interface AudioProcessing {
  /** 降噪 0~1；0 = 关闭 */
  denoise: number;
  /** 响度归一化 */
  normalize: boolean;
  /** 归一化目标响度 LUFS，-24~-9；导出直接喂 loudnorm，预览按同一目标折算自动增益 */
  normalizeTarget: number;
  /** 音色 EQ 预设 id，见 presets.ts 的 AUDIO_EQS；none = 不处理 */
  eq: string;
  /** 压缩器开关与四个参数 */
  compOn: boolean;
  compThreshold: number;
  compRatio: number;
  compAttack: number;
  compRelease: number;
  /** 三段均衡增益 dB（低 200Hz / 中 1kHz / 高 6kHz，-12~12） */
  eqLow: number;
  eqMid: number;
  eqHigh: number;
}

/**
 * 复合片段（嵌套）：把选中的几段收成内部一条独立时间线，
 * 时间线上只剩一段引用它。内部轨道用与工程一样的 Track/Clip 结构。
 */
export interface Compound {
  id: string;
  name: string;
  width: number;
  height: number;
  fps: number;
  tracks: Track[];
  createdAt: number;
}

export type TransitionKind =
  | "none"
  | "fade"
  | "black"
  | "white"
  | "wipeLeft"
  | "wipeRight"
  | "wipeUp"
  | "wipeDown"
  | "wipeDiag"
  | "blinds"
  | "slideLeft"
  | "slideRight"
  | "slideUp"
  | "slideDown"
  | "zoomIn"
  | "zoomOut"
  | "spin"
  | "blur"
  | "glitch"
  | "shake"
  | "circle";

export interface Transition {
  type: TransitionKind;
  /** 秒；渲染时占后一段的开头 */
  duration: number;
}

/**
 * 动态特效：跟调色滤镜不同，它按时间变化（抖动、心跳、颗粒、故障……）。
 * 一个片段可以叠几条，强度各自调；渲染时按 local 秒求值，预览与导出共用。
 */
export type EffectKind =
  | "shake"
  | "pulse"
  | "spin"
  | "zoom"
  | "glow"
  | "ghost"
  | "glitch"
  | "grain"
  | "scanline"
  | "oldfilm"
  | "flash";

export interface ClipEffect {
  type: EffectKind;
  /** 0~1 强度 */
  amount: number;
}

/** 工程文件里读到的特效类型必须在这个名单里，否则当作脏数据丢掉 */
export const EFFECT_KINDS: EffectKind[] = [
  "shake",
  "pulse",
  "spin",
  "zoom",
  "glow",
  "ghost",
  "glitch",
  "grain",
  "scanline",
  "oldfilm",
  "flash",
];

/** 画面怎么放进画布：contain = 完整可见；cover = 铺满并裁边 */
export type FitMode = "contain" | "cover";

/** 与下层画面的混合方式，直接对应 canvas 的 globalCompositeOperation */
export type BlendMode = "normal" | "screen" | "multiply" | "overlay" | "darken" | "lighten";

/** 画面蒙版：矩形 / 椭圆 / 线性渐变；大小按片段画面算，羽化是边缘软化比例 */
export type MaskKind = "none" | "rect" | "circle" | "linear";

/** 多蒙版里的单个形状：新增自由路径与画笔，一条片段可以叠好几块 */
export type MaskShape = "rect" | "ellipse" | "linear" | "path" | "brush";

/** 自由路径 / 画笔的点，坐标是片段画面的 0~1（左上角为原点） */
export interface MaskPoint {
  x: number;
  y: number;
}

/** 叠加蒙版上能打关键帧的参数；时间相对片段起点，与片段整体关键帧同一口径 */
export type MaskKeyedProp = "x" | "y" | "w" | "h" | "rotate" | "feather" | "expand";

/**
 * 一条蒙版。x/y 是中心相对片段画面中心的偏移（比例），w/h 是占片段画面的比例；
 * 路径与画笔用 points 存轮廓，points 为空时先用一个居中的小方块占位。
 * op=subtract 表示从已有的蒙版里挖掉这一块。
 */
export interface ClipMask {
  id: string;
  shape: MaskShape;
  x: number;
  y: number;
  w: number;
  h: number;
  /** 度 */
  rotate: number;
  /** 0~1 边缘羽化 */
  feather: number;
  /** 边缘扩展：正数向外扩、负数向内收，占画面短边的比例（-0.5~0.5） */
  expand?: number;
  inverted: boolean;
  op: "add" | "subtract";
  points: MaskPoint[];
  /** 画笔半径，占画面短边的比例 */
  brush: number;
  /** 这块蒙版自己的关键帧；渲染时按片段内秒数采样 */
  keys?: Partial<Record<MaskKeyedProp, Keyframe[]>>;
}

/**
 * 手动画的一笔马赛克。点按画布比例存（跟随不了主体，位置固定），
 * 用来补跟踪框漏掉的东西，或者素材本身就没法分析时手动糊。
 */
export interface MosaicStroke {
  id: string;
  /** 笔刷半径，占画布短边的比例 */
  brush: number;
  points: MaskPoint[];
}

/** RGB / 亮度曲线：点用归一化的 x（0~1 输入）与 v（0~1 输出） */
export interface GradeCurves {
  r: CurvePoint[];
  g: CurvePoint[];
  b: CurvePoint[];
  l: CurvePoint[];
}

/** HSL 二级调色：只动目标色相附近的一段，范围是色相环上的半宽（度） */
export interface HslSecondary {
  on: boolean;
  /** 目标色相 0~360 */
  hue: number;
  /** 0~180 */
  range: number;
  /** -1~1，负数是降饱和 */
  saturation: number;
  /** -1~1 */
  luminance: number;
}

/** 空白处怎么填：纯色 = 用工程底色；blur = 拿最下面那层画面铺满并模糊 */
export type BackgroundFill = "color" | "blur";

/** 标注图层：箭头、框、线、手绘。它们和文字共用文字轨的变换/关键帧/转场，只是画的东西不同 */
export type ShapeKind = "rect" | "ellipse" | "line" | "arrow" | "freehand";

/** 形状里的点，相对盒子 0~1（左上角为原点） */
export interface ShapePoint {
  x: number;
  y: number;
}

export interface ShapeStyle {
  kind: ShapeKind;
  /** 盒子宽高，占画布比例 */
  w: number;
  h: number;
  /** 空串 = 不填充 */
  fill: string;
  stroke: string;
  /** 线宽，按 1080 高换算的像素 */
  strokeWidth: number;
  /** 矩形圆角，占短边比例 0~0.5 */
  radius: number;
  /** 虚线段长，按 1080 高换算的像素；0 = 实线 */
  dash: number;
  /** 箭头头部大小，按 1080 高换算的像素 */
  head: number;
  /** 直线/箭头的弯曲量，-1~1，0 = 直线 */
  curve: number;
  /** 自由绘制是否首尾相连（连上才能填充） */
  close: boolean;
  /** 线/箭头取首尾两点，自由绘制取整条 */
  points: ShapePoint[];
}

/** 多机位：同一段拍摄的几路画面，按切点决定这一刻用哪一路 */
export interface MulticamRef {
  groupId: string;
  /** 0 起的机位号，与组内片段一一对应 */
  angle: number;
}

/** 切机位点：从这个时刻起改用 angle 这一路 */
export interface MulticamCut {
  time: number;
  angle: number;
}

export interface MulticamGroup {
  id: string;
  name: string;
  /** 按时间排序；第一刀决定组开头用哪一路 */
  cuts: MulticamCut[];
}

export interface KaraokeStyle {
  /** 已唱到的字用什么颜色 */
  color: string;
}

export interface TextStyle {
  text: string;
  /** 以 1080 高画布为基准的字号 */
  fontSize: number;
  fontFamily: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  color: string;
  strokeColor: string;
  strokeWidth: number;
  /** 空串 = 不铺底色 */
  background: string;
  /** 底色内边距（字号倍数） */
  padding: number;
  radius: number;
  align: "left" | "center" | "right";
  letterSpacing: number;
  lineHeight: number;
  shadow: boolean;
  /** 花字：渐变填充，关掉时用 color 纯色 */
  gradientOn: boolean;
  gradientFrom: string;
  gradientTo: string;
  /** 外发光颜色与半径（按 1080 高的像素），size 0 = 关闭 */
  glowColor: string;
  glowSize: number;
  /** 每行最多几个字（0/不填 = 按画布宽度自动折行） */
  maxChars?: number;
  /** 立体厚度：向下叠的层数，0 = 关闭；颜色一般比字色深 */
  depth: number;
  depthColor: string;
}

export type TextInAnim = "none" | "fade" | "rise" | "drop" | "zoom" | "typewriter" | "bounce" | "strokeBlink";
export type TextOutAnim = "none" | "fade" | "fall" | "zoom" | "bounce" | "strokeBlink";

/** 视频/图片片段的入场动画；slide* 是「从哪边滑进来」 */
export type ClipInAnim =
  | "none"
  | "fade"
  | "slideUp"
  | "slideDown"
  | "slideLeft"
  | "slideRight"
  | "zoomIn"
  | "zoomOut";
/** 出场动画；slide* 是「往哪边滑出去」 */
export type ClipOutAnim = ClipInAnim;

export interface TextAnimation {
  in: TextInAnim;
  out: TextOutAnim;
  /** 秒 */
  duration: number;
  /** 动画强度 0.2~2；不填按 1 算，影响位移距离、弹跳幅度与描边闪烁深浅 */
  strength?: number;
}

export interface Clip {
  id: string;
  trackId: string;
  kind: TrackKind;
  /** 文字/贴纸为空串 */
  assetId: string;
  start: number;
  duration: number;
  sourceIn: number;
  /** 0.25~4 */
  speed: number;
  /** 0~2 */
  volume: number;
  /** 秒 */
  fadeIn: number;
  fadeOut: number;
  /** 0~1 */
  opacity: number;
  /** 画面中心相对画布的比例，0.5/0.5 是正中 */
  x: number;
  y: number;
  /** 相对「铺满画布」的倍数 */
  scale: number;
  /** 度 */
  rotate: number;
  flipH: boolean;
  flipV: boolean;
  fit: FitMode;
  /** 调色预设 id，见 presets.ts */
  filter: string;
  /** 动态特效（可叠多条），只有视频/图片片段有；见 presets.ts 的 EFFECTS */
  effects: ClipEffect[];
  /** 预设之外的微调，0 表示不动 */
  brightness: number;
  contrast: number;
  saturation: number;
  hue: number;
  /** 白平衡：正数偏暖（加红减蓝），-1~1；在 LUT/曲线之后生效 */
  temperature: number;
  /** 白平衡：正数偏品红、负数偏绿，-1~1 */
  tint: number;
  /** 锐化 0~1；用 3×3 反锐化掩模，0 = 不处理 */
  sharpen: number;
  /** 像素（按 1080 高换算） */
  blur: number;
  /** 0~1 暗角 */
  vignette: number;
  keys: KeyframeMap;
  /** 与上一段之间的转场，挂在后一段上 */
  transition: Transition | null;
  /** 画面裁剪：从源画面四条边各裁掉的比例（0~0.9），左右之和 / 上下之和不超过 0.9 */
  cropL: number;
  cropT: number;
  cropR: number;
  cropB: number;
  /** 画面圆角，占画面短边的比例（0~0.5）；画中画小窗用 */
  radius: number;
  /** 圆角边框宽度（按 1080 高换算的像素）；0 = 不画 */
  borderWidth: number;
  borderColor: string;
  /** 与下层画面的混合方式；文字层不用 */
  blend: BlendMode;
  /** 画面蒙版；none 表示不裁 */
  maskKind: MaskKind;
  /** 蒙版宽高（占片段画面的比例）与旋转（度）、羽化（0~1） */
  maskW: number;
  maskH: number;
  maskRotate: number;
  maskFeather: number;
  /** 蒙版中心相对片段画面中心的偏移（占片段画面的比例，-0.5~0.5） */
  maskX: number;
  maskY: number;
  /** 多蒙版（矩形/椭圆/线性/自由路径/画笔可叠好几块）；非空时优先于上面那套单蒙版字段 */
  masks: ClipMask[];
  /** 叠加蒙版跟着主体跟踪轨迹平移（需先「跟踪主体」） */
  maskTrack?: boolean;
  /** 3D LUT id，见 render/lut.ts 的库；空串 = 不用 */
  lut: string;
  /** LUT 混合强度 0~1 */
  lutMix: number;
  /** RGB / 亮度曲线 */
  curves: GradeCurves;
  /** HSL 二级调色 */
  hsl: HslSecondary;
  /** 调整层：本身没有画面，把下层的合成结果整体调色（LUT/曲线/HSL/调色滑条） */
  adjustment: boolean;
  /** 慢动作补帧：导出时把相邻两帧混合，0.25~0.5 倍速不再一顿一顿 */
  smooth: boolean;
  /** 定格：画面停在 sourceIn 这一帧，不随播放前进（音频也没有） */
  freeze: boolean;
  /** 倒放：从素材出点往回放。倒放片段预览与导出都不出声 */
  reverse: boolean;
  /** 速度曲线（归一化）；空数组 = 用 speed 匀速 */
  speedKeys: CurvePoint[];
  /** 音量包络（归一化，倍率 0~2）；空数组 = 1 */
  gainKeys: CurvePoint[];
  /** 编组：同一组的片段一起选中、一起拖动 */
  groupId: string;
  /** 复合片段引用；非空时这一段没有自己的素材，画面来自 compound 内部时间线 */
  compoundId: string;
  /** 绿幕抠像 */
  chromaOn: boolean;
  chromaColor: string;
  /** 与键色的距离阈值 0~1 */
  chromaSimilarity: number;
  /** 边缘过渡宽度 0~1 */
  chromaSmoothness: number;
  /** 溢色抑制强度 0~1 */
  chromaSpill: number;
  /** 智能抠像：从画面四周估背景色再按连通区域抠，适合纯色/虚化背景（与绿幕二选一） */
  autoMatte: boolean;
  /**
   * AI 人像抠像：本机 MediaPipe 人像分割模型逐帧算掩码，复杂背景/多人也能抠。
   * 和绿幕、背景泛洪三选一；背景怎么填仍用下面这套 matteBg/matteColor/matteBlur。
   */
  aiMatte: boolean;
  /** 背景色容差 0~1 */
  matteTolerance: number;
  /** 边缘羽化 0~1 */
  matteFeather: number;
  /** 抠掉背景之后垫什么 */
  matteBg: MatteBg;
  matteColor: string;
  /** 背景虚化强度（按 1080 高换算的像素） */
  matteBlur: number;
  /** 画面稳定：用相邻帧的位移轨迹反向补偿抖动 */
  stabOn: boolean;
  /** 防抖强度 0~1 */
  stabStrength: number;
  /** 逐点补偿量（相对画面比例）；空数组 = 还没分析过 */
  stabPath: MotionPoint[];
  /** 主体跟踪框；马赛克跟随与自动构图都按它 */
  trackBox: TrackBox;
  /** 跟踪结果：主体中心随时间的位置；空数组 = 还没分析过，用 trackBox 固定位置 */
  trackPath: MotionPoint[];
  /** 马赛克跟随主体 */
  mosaicOn: boolean;
  /** 马赛克强度 0~1（越大格子越粗） */
  mosaicStrength: number;
  /** 手动画的马赛克笔画；和主体框跟随可以同时用 */
  mosaicStrokes: MosaicStroke[];
  /** 美颜：磨皮 / 美白 / 红润，0~1，0 = 关闭；只对画面片段生效 */
  beautySmooth: number;
  beautyWhite: number;
  beautyRosy: number;
  /** 美体：瘦身 / 长腿，0~1，0 = 关闭 */
  slimBody: number;
  longLegs: number;
  /** 智能消除：手画的擦除笔画，渲染时用周围像素补掉；形状与马赛克笔画一致 */
  eraseStrokes: MosaicStroke[];
  /** 去水印：在画面上圈一块，按模糊 / 马赛克 / 修复处理；框按素材画面比例存 */
  wmOn: boolean;
  wmMode: WmMode;
  /** 水印框；x/y 是中心，w/h 是大小，都相对素材画面 0~1 */
  wmBox: TrackBox;
  /** 水印跟踪轨迹；空数组 = 框钉在 wmBox 不动 */
  wmPath: MotionPoint[];
  /** 去水印强度 0~1（越大越糊 / 格子越粗） */
  wmStrength: number;
  /** 视频的声音已分离到音频轨：这一段不再出声，避免与音频片段叠两遍 */
  audioDetached: boolean;
  /** 降噪强度 0~1；0 = 关闭（预览为门限近似，导出为 afftdn） */
  denoise: number;
  /** 响度归一化（预览为自动增益近似，导出为 loudnorm） */
  normalize: boolean;
  /** 归一化目标 LUFS，-24~-9 */
  normTarget: number;
  /** 均衡器预设 id，见 presets.ts 的 AUDIO_EQS；none = 不处理 */
  eq: string;
  /** 压缩器开关与四个参数；预览与导出共用同一组参数 */
  compOn: boolean;
  /** 阈值 dB，-60~0 */
  compThreshold: number;
  /** 压缩比，1~20 */
  compRatio: number;
  /** 启动时间 ms，1~200 */
  compAttack: number;
  /** 释放时间 ms，10~1000 */
  compRelease: number;
  /** 三段均衡增益 dB（低 200Hz / 中 1kHz / 高 6kHz，-12~12）；导出用 ffmpeg，预览近似 */
  eqLow: number;
  eqMid: number;
  eqHigh: number;
  /** kind === "text" 时的内容（贴纸也是文字层） */
  text?: TextStyle;
  /** 标注形状：有它时这一段画的是箭头/框/线，不是文字 */
  shape?: ShapeStyle;
  /** 双语字幕的第二行（译文），画在主文字下方的小一号字 */
  subline?: string;
  /** 逐字高亮（卡拉 OK）：高亮色；进度按这一段的时长均分到每个字 */
  karaoke?: KaraokeStyle;
  textAnim?: TextAnimation;
  /** 视频/图片片段的入场、出场动画与时长（秒，两边各占这么久） */
  animIn: ClipInAnim;
  animOut: ClipOutAnim;
  animDuration: number;
  /** 变声预设 id，见 presets.ts 的 VOICES；空串 = 原声（只作用于导出） */
  voice: string;
  /** 贴纸标记：界面上显示为贴纸而不是文字 */
  sticker?: boolean;
  /** 多机位引用：画面/声音只在切到这一路时才出现 */
  multicam?: MulticamRef;
}

export interface Project {
  version: number;
  name: string;
  width: number;
  height: number;
  fps: number;
  /** 空画面铺什么颜色 */
  background: string;
  /** 空白处填充方式与模糊强度（按 1080 高换算的像素） */
  backgroundFill: BackgroundFill;
  backgroundBlur: number;
  tracks: Track[];
  markers: Marker[];
  ducking: Ducking;
  /** 相邻音频片段接缝自动交叉淡化：重叠段交叉，紧邻段去咔哒 */
  autoCrossfade: boolean;
  /** 复合片段库：时间线上的复合片段靠 compoundId 引用这里 */
  compounds: Compound[];
  /** 多机位组：切点存这里，片段侧只留组 id + 机位号 */
  multicamGroups: MulticamGroup[];
  createdAt: number;
  updatedAt: number;
}

export const PROJECT_VERSION = 5;

/** 波形固定桶数：桶越细，放大后越接近真实波形；只影响内存与缓存，不进工程文件 */
export const PEAK_BUCKETS = 2000;

/** 文字/贴纸默认时长、图片拖进时间线先给的时长 */
export const IMAGE_CLIP_DURATION = 3;
export const TEXT_CLIP_DURATION = 3;

export const RESOLUTIONS = [
  { key: "1080p", label: "1080P 横屏", width: 1920, height: 1080 },
  { key: "720p", label: "720P 横屏", width: 1280, height: 720 },
  { key: "4k", label: "4K 横屏", width: 3840, height: 2160 },
  { key: "vertical", label: "竖屏 1080×1920", width: 1080, height: 1920 },
  { key: "square", label: "方形 1080×1080", width: 1080, height: 1080 },
];

export const FRAME_RATES = [24, 25, 30, 50, 60];
