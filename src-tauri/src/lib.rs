
use base64::{engine::general_purpose::STANDARD, Engine as _};
use rusqlite::OptionalExtension;
use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{Emitter, Manager, State};


/// 把前端选好的落盘路径和 base64 内容写成文件。
/// 走自定义命令而不是 tauri-plugin-fs，省掉一整套 fs scope 配置。
#[tauri::command]
fn write_binary_file(path: String, base64: String) -> Result<String, String> {
    let bytes = STANDARD
        .decode(base64.as_bytes())
        .map_err(|e| format!("内容解码失败：{e}"))?;
    let target = std::path::Path::new(&path);
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("无法创建目录：{e}"))?;
    }
    std::fs::write(target, bytes).map_err(|e| format!("写入文件失败：{e}"))?;
    Ok(path)
}

/* ------------------------------------------------------------------ 视频剪辑：ffmpeg 通道
 *
 * 分工是刻意这么切的：帧的合成与编码全在前端（canvas 合成 + WebCodecs 硬件编码），
 * Rust 这边只负责三件浏览器做不到的事——
 *   1) 找到并启动随包的 ffmpeg.exe（webview 里没法执行本机程序）；
 *   2) 把前端编码好的 H.264 裸流从 stdin 喂进去，同时把源文件的音轨混流、封装成 MP4；
 *   3) 读 ffmpeg 的 stderr 把进度报回前端，并支持中途取消。
 *
 * 为什么不让 ffmpeg 逐帧收原始像素：1080p rgba 一帧 8.3MB，30fps 就是 250MB/s 过 IPC，
 * 必然掉帧。收编码后的裸流每帧只有几十 KB，同一条管道跑得动。
 *
 * 为什么不让 ffmpeg 自己合成（filter_complex）：那样预览用的是 canvas、导出用的是滤镜图，
 * 两套实现必然对不上，用户看到的和导出的不是一个东西。合成只留一份，导出就一定等于预览。
 */

/// ffmpeg 进度：从 stderr 的 `time=00:00:41.23` 与 `speed=1.23x` 里抠出来
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FfmpegProgress {
    job: u32,
    /// 已经处理到的时间点（秒）；解析不到就是 -1
    time_sec: f64,
    speed: String,
    /// 原始那一行，出错时前端直接把最后几行给用户看
    line: String,
}

struct Job {
    /// kill / try_wait 只短暂持锁：等待进程退出时不占着它，取消才不会被长锁挡住
    child: Arc<Mutex<Child>>,
    /// 写线程与收尾线程共用；收尾时把 stdin 取走，写到一半的 write 会立刻报错返回
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    /// 取消标记：写线程与 stderr 线程都看它，避免取消之后还往里灌数据
    cancelled: Arc<Mutex<bool>>,
}

/// 等子进程退出：拿 try_wait 轮询，不抱着 child 的锁干等，否则取消请求会一直排队
fn wait_child_exit(child: &Arc<Mutex<Child>>) -> Result<std::process::ExitStatus, String> {
    loop {
        {
            let mut c = child.lock().unwrap_or_else(|e| e.into_inner());
            match c.try_wait() {
                Ok(Some(status)) => return Ok(status),
                Ok(None) => {}
                Err(e) => return Err(format!("等待 ffmpeg 退出失败：{e}")),
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(40));
    }
}

#[derive(Default)]
struct FfmpegJobs {
    next: AtomicU32,
    jobs: Mutex<HashMap<u32, Job>>,
}


/// 每个 job 的 stderr 尾巴：读线程往里追加，end/cancel 取走（进程还在跑时也要能读到）
static TAILS: OnceLock<Mutex<HashMap<u32, Arc<Mutex<Vec<String>>>>>> = OnceLock::new();

fn tails() -> &'static Mutex<HashMap<u32, Arc<Mutex<Vec<String>>>>> {
    TAILS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FfmpegInfo {
    available: bool,
    path: String,
    version: String,
    /// 找不到时说清楚去哪找，别让界面只显示一句「不可用」
    hint: String,
}

/** 随包的 ffmpeg.exe 在哪：安装后在资源目录，开发时回退到 src-tauri/binaries，最后才找系统 PATH */
fn locate_ffmpeg(app: &tauri::AppHandle) -> Vec<std::path::PathBuf> {
    let mut out: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(dir) = app.path().resource_dir() {
        out.push(dir.join("binaries").join("ffmpeg.exe"));
        out.push(dir.join("ffmpeg.exe"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            out.push(dir.join("binaries").join("ffmpeg.exe"));
            out.push(dir.join("ffmpeg.exe"));
        }
    }
    // 开发时 target/debug 下没有资源目录那份拷贝，直接用仓库里的那个
    out.push(std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries").join("ffmpeg.exe"));
    // 随包的都找不到时再退到系统 PATH：用户自己装了 ffmpeg 也能用
    let exe_name = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };
    if let Some(path) = std::env::var_os("PATH") {
        if let Some(found) = std::env::split_paths(&path)
            .map(|dir| dir.join(exe_name))
            .find(|p| p.is_file())
        {
            out.push(found);
        }
    }
    out
}

pub(crate) fn resolve_ffmpeg(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    locate_ffmpeg(app).into_iter().find(|p| p.is_file())
}

/// 前端启动时问一次：ffmpeg 在不在、版本多少。不在就把候选路径回给它显示。
#[tauri::command]
fn ffmpeg_info(app: tauri::AppHandle) -> FfmpegInfo {
    let candidates = locate_ffmpeg(&app);
    let hint = candidates
        .iter()
        .map(|p| p.display().to_string())
        .collect::<Vec<_>>()
        .join("\n");
    let Some(path) = candidates.into_iter().find(|p| p.is_file()) else {
        return FfmpegInfo { available: false, path: String::new(), version: String::new(), hint };
    };
    let version = Command::new(&path)
        .arg("-version")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags_no_window()
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.lines().next().unwrap_or("").to_string())
        .unwrap_or_default();
    FfmpegInfo { available: !version.is_empty(), path: path.display().to_string(), version, hint }
}

/// 起一个 ffmpeg 进程：args 由前端拼好（含 stdin 那条 rawvideo/h264 输入与输出路径）。
/// 返回 job id，之后 write/end/cancel 都拿它说话。
#[tauri::command]
fn ffmpeg_mux_start(app: tauri::AppHandle, state: State<'_, FfmpegJobs>, args: Vec<String>) -> Result<u32, String> {
    let path = resolve_ffmpeg(&app).ok_or_else(|| "没有找到 ffmpeg.exe，无法导出视频".to_string())?;
    let mut child = Command::new(&path)
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .creation_flags_no_window()
        .spawn()
        .map_err(|e| format!("启动 ffmpeg 失败：{e}"))?;
    let stdin = child.stdin.take().ok_or("拿不到 ffmpeg 的 stdin")?;
    let job = state.next.fetch_add(1, Ordering::SeqCst) + 1;

    let cancelled = Arc::new(Mutex::new(false));
    let tail: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    tails()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(job, Arc::clone(&tail));
    if let Some(stderr) = child.stderr.take() {
        let app2 = app.clone();
        let flag = Arc::clone(&cancelled);
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut chunk = [0u8; 4096];
            let mut buf: Vec<u8> = Vec::new();
            // ffmpeg 的进度是用 \r 原地刷新的，按行读会一直读不到，所以 \r 与 \n 都当行尾
            loop {
                if *flag.lock().unwrap_or_else(|e| e.into_inner()) {
                    break;
                }
                let n = match reader.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                for &c in &chunk[..n] {
                    if c != b'\r' && c != b'\n' {
                        buf.push(c);
                        if buf.len() > 8192 {
                            buf.clear();
                        }
                        continue;
                    }
                    let line = String::from_utf8_lossy(&buf).trim().to_string();
                    buf.clear();
                    if line.is_empty() {
                        continue;
                    }
                    {
                        let mut t = tail.lock().unwrap_or_else(|e| e.into_inner());
                        t.push(line.clone());
                        if t.len() > 40 {
                            let drop = t.len() - 40;
                            t.drain(0..drop);
                        }
                    }
                    let _ = app2.emit(
                        "ffmpeg-progress",
                        FfmpegProgress {
                            job,
                            time_sec: parse_time(&line),
                            speed: parse_speed(&line),
                            line,
                        },
                    );
                }
            }
        });
    }

    state.jobs.lock().unwrap_or_else(|e| e.into_inner()).insert(
        job,
        Job {
            child: Arc::new(Mutex::new(child)),
            stdin: Arc::new(Mutex::new(Some(stdin))),
            cancelled,
        },
    );
    Ok(job)
}

/// 一次预览转码的进度（事件名 proxy-progress）
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProxyProgress {
    /// 源文件路径：前端同时可能有几个素材排队转码，靠它认领自己那条
    source: String,
    time_sec: f64,
    percent: f64,
}

/// 生成预览副本：HEVC/ProRes 这类 WebView2 解不了的编码，用随包 ffmpeg 转一份 H.264/AAC 放缓存。
/// 只写 out 那一份副本，原文件一个字节都不动；转码完把 out 的绝对路径回给前端。
fn make_proxy_blocking(
    app: &tauri::AppHandle,
    source: &str,
    out: &str,
    duration: f64,
    kind: &str,
    hdr: bool,
) -> Result<String, String> {
    let exe = resolve_ffmpeg(app).ok_or_else(|| "没有找到 ffmpeg.exe，无法生成预览".to_string())?;
    if let Some(parent) = std::path::Path::new(out).parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("无法创建缓存目录：{e}"))?;
    }
    let mut cmd = Command::new(&exe);
    cmd.arg("-hide_banner").arg("-y").arg("-i").arg(source);
    if kind == "audio" {
        cmd.args(["-map", "0:a:0", "-vn", "-c:a", "aac", "-b:a", "192k", "-ac", "2"]);
    } else {
        // 4K 以上不跟着放大，避免给缓存塞一份比原片还大的副本；-2 保证高度是偶数
        let scale = "scale=trunc(min(3840\\,iw)/2)*2:-2,setsar=1";
        // HDR(PQ/HLG) 先转到线性、压成 SDR BT.709 再缩放：不映射的话预览会发灰发白，
        // 用户会以为素材坏了。画布与导出本来就是 8-bit SDR，所以成片颜色和预览一致。
        let vf = if hdr {
            format!(
                "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,{scale}"
            )
        } else {
            scale.to_string()
        };
        cmd.args([
            "-map", "0:v:0",
            // 音轨可有可无：没音轨的文件也要能出画面
            "-map", "0:a:0?",
            "-sn", "-dn",
            "-vf", &vf,
            "-c:v", "libx264",
            "-preset", "veryfast",
            "-crf", "20",
            "-pix_fmt", "yuv420p",
            // 关键帧密一点：拖播放头与导出逐帧 seek 都要快
            "-g", "60",
            "-c:a", "aac", "-b:a", "192k", "-ac", "2",
        ]);
    }
    cmd.arg("-movflags").arg("+faststart");
    cmd.arg(out)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .creation_flags_no_window();
    let mut child = cmd.spawn().map_err(|e| format!("启动转码失败：{e}"))?;

    let tail: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    if let Some(stderr) = child.stderr.take() {
        let app2 = app.clone();
        let src = source.to_string();
        let tail2 = Arc::clone(&tail);
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut chunk = [0u8; 4096];
            let mut buf: Vec<u8> = Vec::new();
            loop {
                let n = match reader.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                for &c in &chunk[..n] {
                    if c != b'\r' && c != b'\n' {
                        buf.push(c);
                        if buf.len() > 8192 {
                            buf.clear();
                        }
                        continue;
                    }
                    let line = String::from_utf8_lossy(&buf).trim().to_string();
                    buf.clear();
                    if line.is_empty() {
                        continue;
                    }
                    {
                        let mut t = tail2.lock().unwrap_or_else(|e| e.into_inner());
                        t.push(line.clone());
                        if t.len() > 40 {
                            let drop = t.len() - 40;
                            t.drain(0..drop);
                        }
                    }
                    let t = parse_time(&line);
                    if t >= 0.0 {
                        let percent = if duration > 0.05 { (t / duration * 100.0).clamp(0.0, 99.0) } else { 0.0 };
                        let _ = app2.emit(
                            "proxy-progress",
                            ProxyProgress { source: src.clone(), time_sec: t, percent },
                        );
                    }
                }
            }
        });
    }

    let status = child.wait().map_err(|e| format!("等待转码失败：{e}"))?;
    let tail_lines = tail.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if !status.success() {
        // 半截文件别留在缓存里，下次还会被当成「已转好」
        let _ = std::fs::remove_file(out);
        return Err(format!(
            "转码失败（退出码 {}）：{}",
            status.code().unwrap_or(-1),
            tail_lines.last().cloned().unwrap_or_default()
        ));
    }
    Ok(out.to_string())
}

/// 前端导入素材时调：跑一次预览转码。放 spawn_blocking 上，别占住命令线程，
/// 长素材转几分钟也不能把界面卡死。
#[tauri::command]
async fn ffmpeg_make_proxy(
    app: tauri::AppHandle,
    source: String,
    out: String,
    duration: f64,
    kind: String,
    hdr: bool,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        make_proxy_blocking(&app, &source, &out, duration, &kind, hdr)
    })
    .await
    .map_err(|e| format!("转码任务异常：{e}"))?
}

/// 探一个媒体文件：跑 `ffmpeg -i`，把它打在 stderr 上的那份流信息原样回给前端解析。
/// 用 ffmpeg 而不是浏览器的 loadedmetadata，是因为「这个视频到底有没有音轨」浏览器说了不算
/// （webkitAudioDecodedByteCount 要先真播一段才知道），而导出时少算一条音轨整趟就废了。
#[tauri::command]
fn ffmpeg_probe(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let exe = resolve_ffmpeg(&app).ok_or_else(|| "没有找到 ffmpeg.exe".to_string())?;
    let out = Command::new(&exe)
        .args(["-hide_banner", "-i"])
        .arg(&path)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .creation_flags_no_window()
        .output()
        .map_err(|e| format!("探测失败：{e}"))?;
    // 只给 -i 不给输出，ffmpeg 必定以非 0 退出，这不是错误，信息已经在 stderr 里了
    Ok(String::from_utf8_lossy(&out.stderr).to_string())
}

/// 人声/伴奏分离：左右声道同相的那部分（通常是人声）和差出来的那部分（通常是伴奏）各写一份 WAV。
///
/// 这不是 demucs 那种模型分离，只是声道中置/侧向拆分：人声不居中、单声道素材，
/// 或者混响很重的录音，效果都会打折。好处是不用下载模型、几秒就能出结果，
/// 分离出来的两份都是普通 WAV，后面照常降噪/EQ/变声。
fn make_stems_blocking(
    app: &tauri::AppHandle,
    source: &str,
    vocals: &str,
    instrumental: &str,
) -> Result<(), String> {
    let exe = resolve_ffmpeg(app).ok_or_else(|| "没有找到 ffmpeg.exe，无法分离人声".to_string())?;
    for out in [vocals, instrumental] {
        if let Some(parent) = std::path::Path::new(out).parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("无法创建缓存目录：{e}"))?;
        }
    }
    // 中置 = (L+R)/2 复制到两声道；侧向 = (L-R)/2，左右互换得到立体声。
    // 提取会损失一半电平，所以补一点增益，再用 limiter 防止削波。
    let filter = "[0:a]aformat=channel_layouts=stereo,\
pan=stereo|c0=0.5*c0+0.5*c1|c1=0.5*c0+0.5*c1,volume=1.7,alimiter=limit=0.95[voc];\
[0:a]aformat=channel_layouts=stereo,\
pan=stereo|c0=0.5*c0-0.5*c1|c1=0.5*c1-0.5*c0,volume=2.0,alimiter=limit=0.95[inst]";
    let out = Command::new(&exe)
        .args(["-hide_banner", "-y", "-i"])
        .arg(source)
        .args(["-filter_complex", filter])
        .args(["-map", "[voc]", "-c:a", "pcm_s16le"])
        .arg(vocals)
        .args(["-map", "[inst]", "-c:a", "pcm_s16le"])
        .arg(instrumental)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .creation_flags_no_window()
        .output()
        .map_err(|e| format!("启动分离失败：{e}"))?;
    if out.status.success() {
        return Ok(());
    }
    // 失败时把半截文件清掉，免得下次被当成已分离好
    for p in [vocals, instrumental] {
        let _ = std::fs::remove_file(p);
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    let tail = stderr
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("")
        .to_string();
    Err(format!(
        "分离失败（退出码 {}）：{}",
        out.status.code().unwrap_or(-1),
        tail
    ))
}

#[tauri::command]
async fn ffmpeg_stems(
    app: tauri::AppHandle,
    source: String,
    vocals: String,
    instrumental: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        make_stems_blocking(&app, &source, &vocals, &instrumental)
    })
    .await
    .map_err(|e| format!("分离任务异常：{e}"))?
}

/// 语音识别要的音频格式：16kHz 单声道 PCM WAV。
/// whisper.cpp 只认这种，直接喂 mp4/mp3 会报错，所以先用随包 ffmpeg 抽一份临时 WAV。
fn extract_wav_blocking(app: &tauri::AppHandle, source: &str, out: &str) -> Result<(), String> {
    let exe = resolve_ffmpeg(app).ok_or_else(|| "没有找到 ffmpeg.exe，无法提取音频".to_string())?;
    if let Some(parent) = std::path::Path::new(out).parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("无法创建缓存目录：{e}"))?;
    }
    let result = Command::new(&exe)
        .args(["-hide_banner", "-y", "-i"])
        .arg(source)
        .args(["-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le"])
        .arg(out)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .creation_flags_no_window()
        .output()
        .map_err(|e| format!("启动 ffmpeg 失败：{e}"))?;
    if result.status.success() {
        return Ok(());
    }
    let _ = std::fs::remove_file(out);
    let stderr = String::from_utf8_lossy(&result.stderr);
    let tail = stderr
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("")
        .to_string();
    Err(format!(
        "提取音频失败（退出码 {}）：{}",
        result.status.code().unwrap_or(-1),
        tail
    ))
}

#[tauri::command]
async fn ffmpeg_extract_wav(app: tauri::AppHandle, source: String, out: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || extract_wav_blocking(&app, &source, &out))
        .await
        .map_err(|e| format!("提取音频任务异常：{e}"))?
}

/// 跑本机 whisper.cpp（whisper-cli.exe 或旧版 main.exe），把 SRT 读回给前端。
///
/// 模型和程序都由用户自己挑，包里不带：模型动辄几百 MB，跟着安装包发不现实；
/// 全程本机进程，素材不上传。临时 WAV 和产出的 SRT 在读完就删。
fn run_whisper_blocking(
    exe: &str,
    model: &str,
    wav: &str,
    srt_out: &str,
    language: &str,
) -> Result<String, String> {
    if !std::path::Path::new(exe).is_file() {
        return Err(format!("找不到 whisper 程序：{exe}"));
    }
    if !std::path::Path::new(model).is_file() {
        return Err(format!("找不到模型文件：{model}"));
    }
    if !std::path::Path::new(wav).is_file() {
        return Err("没有找到提取出来的临时音频，请重试".to_string());
    }
    let target = std::path::Path::new(srt_out);
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("无法创建缓存目录：{e}"))?;
    }
    // whisper 的 -of 是「输出前缀」，它会自己补 .srt；传带扩展名的路径会变成 x.srt.srt
    let prefix = target.with_extension("");
    let lang = if language.trim().is_empty() { "auto" } else { language.trim() };
    let result = Command::new(exe)
        .args(["-m", model, "-f", wav, "-osrt", "-of"])
        .arg(&prefix)
        .args(["-l", lang])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .creation_flags_no_window()
        .output()
        .map_err(|e| format!("启动 whisper 失败：{e}"))?;

    let produced = prefix.with_extension("srt");
    let text = std::fs::read_to_string(&produced).ok();
    let _ = std::fs::remove_file(&produced);
    let _ = std::fs::remove_file(wav);

    match (result.status.success(), text) {
        (true, Some(srt)) if !srt.trim().is_empty() => Ok(srt),
        (true, _) => Err("whisper 跑完了但没有生成字幕，可能是这段音频里没人声".to_string()),
        (false, _) => {
            let stderr = String::from_utf8_lossy(&result.stderr);
            let lines: Vec<&str> = stderr.lines().filter(|l| !l.trim().is_empty()).collect();
            let tail = lines[lines.len().saturating_sub(6)..].join("\n");
            Err(format!(
                "whisper 识别失败（退出码 {}）：{}",
                result.status.code().unwrap_or(-1),
                tail
            ))
        }
    }
}

#[tauri::command]
async fn asr_whisper(
    exe: String,
    model: String,
    wav: String,
    srt_out: String,
    language: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_whisper_blocking(&exe, &model, &wav, &srt_out, &language)
    })
    .await
    .map_err(|e| format!("识别任务异常：{e}"))?
}

/// 往 stdin 灌一段（前端编码好的 H.264 裸流，或纯音频时的空流）
#[tauri::command]
fn ffmpeg_mux_write(state: State<'_, FfmpegJobs>, job: u32, base64: String) -> Result<(), String> {
    let bytes = STANDARD
        .decode(base64.as_bytes())
        .map_err(|e| format!("帧数据解码失败：{e}"))?;
    // 只在拿句柄时碰全局表：写管道可能要等 ffmpeg 读，不能占着锁，
    // 否则同一时刻的 cancel 永远排不进来，取消失效
    let (stdin, cancelled) = {
        let jobs = state.jobs.lock().unwrap_or_else(|e| e.into_inner());
        let j = jobs.get(&job).ok_or("这个导出任务已经不在了")?;
        (Arc::clone(&j.stdin), Arc::clone(&j.cancelled))
    };
    if *cancelled.lock().unwrap_or_else(|e| e.into_inner()) {
        return Err("导出已取消".to_string());
    }
    let mut guard = stdin.lock().unwrap_or_else(|e| e.into_inner());
    let pipe = guard.as_mut().ok_or("导出已经收尾，写不进去了")?;
    pipe.write_all(&bytes).map_err(|e| format!("写入 ffmpeg 失败：{e}"))?;
    pipe.flush().map_err(|e| format!("刷新 ffmpeg 输入失败：{e}"))
}

/// 关掉 stdin 让 ffmpeg 收尾，等它退出；非 0 就把 stderr 最后几行带回去。
/// 等退出期间不持锁，取消请求还能进来把进程杀掉。
#[tauri::command]
fn ffmpeg_mux_end(state: State<'_, FfmpegJobs>, job: u32) -> Result<String, String> {
    let (child, stdin) = {
        let jobs = state.jobs.lock().unwrap_or_else(|e| e.into_inner());
        let j = jobs.get(&job).ok_or("这个导出任务已经不在了")?;
        (Arc::clone(&j.child), Arc::clone(&j.stdin))
    };
    // 先关 stdin：还有一帧在写的话，等它把管道锁放开再拿走
    {
        let mut guard = stdin.lock().unwrap_or_else(|e| e.into_inner());
        guard.take();
    }
    let out = wait_child_exit(&child)?;
    state
        .jobs
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&job);
    let tail = tails()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&job)
        .map(|t| t.lock().unwrap_or_else(|e| e.into_inner()).clone())
        .unwrap_or_default();
    let code = out.code().unwrap_or(-1);
    if code == 0 {
        Ok(tail.last().cloned().unwrap_or_default())
    } else {
        Err(format!("ffmpeg 退出码 {code}：{}", tail.join("\n")))
    }
}

/// 中途取消：先落标记（写线程别再往里灌），杀进程，删掉半成品文件
#[tauri::command]
fn ffmpeg_mux_cancel(state: State<'_, FfmpegJobs>, job: u32, output: Option<String>) -> Result<(), String> {
    let (child, flag) = {
        let jobs = state.jobs.lock().unwrap_or_else(|e| e.into_inner());
        let j = jobs.get(&job).ok_or("这个导出任务已经不在了")?;
        (Arc::clone(&j.child), Arc::clone(&j.cancelled))
    };
    *flag.lock().unwrap_or_else(|e| e.into_inner()) = true;
    {
        let mut c = child.lock().unwrap_or_else(|e| e.into_inner());
        let _ = c.kill();
    }
    let _ = wait_child_exit(&child);
    state
        .jobs
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&job);
    if let Some(p) = output {
        let _ = std::fs::remove_file(p);
    }
    tails().lock().unwrap_or_else(|e| e.into_inner()).remove(&job);
    Ok(())
}

/* ------------------------------------------------------------------ 自动存档（SQLite）
 *
 * 剪辑器原先把自动存档塞在 localStorage 里：容量只有几 MB，写不进去还被静默吞掉，
 * 工程一长就会「以为存上了其实没存」。这里改成本机 SQLite，并顺手留最近 30 份快照，
 * 回滚不用再靠用户自己记得存过哪些文件。
 */

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AutoVersion {
    id: i64,
    name: String,
    saved_at: i64,
    bytes: i64,
}

fn open_autosave_db(app: &tauri::AppHandle) -> Result<rusqlite::Connection, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("拿不到应用数据目录：{e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建数据目录：{e}"))?;
    let conn = rusqlite::Connection::open(dir.join("video-autosave.db"))
        .map_err(|e| format!("打开存档库失败：{e}"))?;
    conn.busy_timeout(std::time::Duration::from_millis(3000)).ok();
    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE IF NOT EXISTS autosave (
           id INTEGER PRIMARY KEY CHECK (id = 1),
           json TEXT NOT NULL,
           name TEXT NOT NULL DEFAULT '',
           updated_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS autosave_history (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           json TEXT NOT NULL,
           name TEXT NOT NULL DEFAULT '',
           saved_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_autosave_history_time ON autosave_history(saved_at DESC);",
    )
    .map_err(|e| format!("初始化存档库失败：{e}"))?;
    Ok(conn)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 存档库连接缓存：以前每次自动存档都重新 open 一遍并跑一遍建表语句，
/// 自动存档是每 2 秒一次的，这属于纯浪费。打开一次留着用，操作用锁串起来。
static AUTOSAVE_DB: OnceLock<Mutex<Option<rusqlite::Connection>>> = OnceLock::new();

fn with_autosave_db<T>(
    app: &tauri::AppHandle,
    f: impl FnOnce(&mut rusqlite::Connection) -> Result<T, String>,
) -> Result<T, String> {
    let cache = AUTOSAVE_DB.get_or_init(|| Mutex::new(None));
    let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_none() {
        *guard = Some(open_autosave_db(app)?);
    }
    let conn = guard.as_mut().ok_or("存档库没有打开")?;
    f(conn)
}

fn save_autosave_blocking(app: &tauri::AppHandle, json: &str, name: &str) -> Result<(), String> {
    with_autosave_db(app, |conn| {
        let now = now_ms();
        // 历史快照最多一分钟一份，且内容和上一份不同才记；避免每 2 秒一次自动存档把库刷爆
        let last: Option<(String, i64)> = conn
            .query_row(
                "SELECT json, saved_at FROM autosave_history ORDER BY id DESC LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .ok();
        let keep = match &last {
            None => true,
            Some((prev, at)) => prev != json && now - at >= 60_000,
        };
        if keep {
            conn.execute(
                "INSERT INTO autosave_history (json, name, saved_at) VALUES (?1, ?2, ?3)",
                rusqlite::params![json, name, now],
            )
            .map_err(|e| format!("写历史快照失败：{e}"))?;
            conn.execute(
                "DELETE FROM autosave_history WHERE id NOT IN
                 (SELECT id FROM autosave_history ORDER BY id DESC LIMIT 30)",
                [],
            )
            .map_err(|e| format!("清理旧快照失败：{e}"))?;
        }
        conn.execute(
            "INSERT INTO autosave (id, json, name, updated_at) VALUES (1, ?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET json=excluded.json, name=excluded.name, updated_at=excluded.updated_at",
            rusqlite::params![json, name, now],
        )
        .map_err(|e| format!("写自动存档失败：{e}"))?;
        Ok(())
    })
}

#[tauri::command]
async fn autosave_save(app: tauri::AppHandle, json: String, name: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || save_autosave_blocking(&app, &json, &name))
        .await
        .map_err(|e| format!("存档任务异常：{e}"))?
}

#[tauri::command]
async fn autosave_load(app: tauri::AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        with_autosave_db(&app, |conn| {
            conn.query_row("SELECT json FROM autosave WHERE id = 1", [], |r| r.get(0))
                .optional()
                .map_err(|e| format!("读自动存档失败：{e}"))
        })
    })
    .await
    .map_err(|e| format!("读档任务异常：{e}"))?
}

#[tauri::command]
async fn autosave_clear(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        with_autosave_db(&app, |conn| {
            conn.execute("DELETE FROM autosave WHERE id = 1", [])
                .map_err(|e| format!("清自动存档失败：{e}"))?;
            Ok(())
        })
    })
    .await
    .map_err(|e| format!("清档任务异常：{e}"))?
}

#[tauri::command]
async fn autosave_versions(app: tauri::AppHandle) -> Result<Vec<AutoVersion>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        with_autosave_db(&app, |conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT id, name, saved_at, length(CAST(json AS BLOB)) FROM autosave_history ORDER BY id DESC LIMIT 30",
                )
                .map_err(|e| format!("读历史版本失败：{e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(AutoVersion {
                        id: r.get(0)?,
                        name: r.get(1)?,
                        saved_at: r.get(2)?,
                        bytes: r.get(3)?,
                    })
                })
                .map_err(|e| format!("读历史版本失败：{e}"))?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("读历史版本失败：{e}"))
        })
    })
    .await
    .map_err(|e| format!("读历史任务异常：{e}"))?
}

#[tauri::command]
async fn autosave_version_load(app: tauri::AppHandle, id: i64) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        with_autosave_db(&app, |conn| {
            conn.query_row("SELECT json FROM autosave_history WHERE id = ?1", [id], |r| r.get(0))
                .optional()
                .map_err(|e| format!("读历史版本失败：{e}"))
        })
    })
    .await
    .map_err(|e| format!("读历史任务异常：{e}"))?
}

/// 导出默认目录：优先「视频」目录下的 Xinguo剪辑/（没有就建）。
/// 以前放软件所在目录的 work/，MSI 装进 Program Files 后那里是只读的，导出直接失败。
#[tauri::command]
async fn export_work_dir(app: tauri::AppHandle) -> Result<String, String> {
    let base = app
        .path()
        .video_dir()
        .or_else(|_| app.path().download_dir())
        .or_else(|_| app.path().document_dir())
        .map_err(|e| format!("拿不到用户视频目录：{e}"))?;
    let dir = base.join("Xinguo剪辑");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建导出目录失败：{e}"))?;
    Ok(dir.to_string_lossy().to_string())
}

/// 用户换过导出目录后，每次导出前确认它还在（被删了就在原位置重建）。
#[tauri::command]
fn ensure_dir(path: String) -> Result<(), String> {
    std::fs::create_dir_all(&path).map_err(|e| format!("创建导出目录失败：{e}"))
}

/// 素材指纹：文件大小 + 头尾各 256KB 的 FNV-1a 64 位哈希。
/// 丢失素材批量重定位时用它确认「同名同大小」的两个文件确实是同一份；
/// 只读一小段，不会为了算指纹把几 GB 的视频整个读进内存。
#[tauri::command]
fn file_fingerprint(path: String) -> Result<String, String> {
    use std::io::{Read, Seek, SeekFrom};

    fn fnv1a(mut hash: u64, bytes: &[u8]) -> u64 {
        for b in bytes {
            hash ^= *b as u64;
            hash = hash.wrapping_mul(0x100000001b3);
        }
        hash
    }

    const CHUNK: u64 = 256 * 1024;
    let mut file = std::fs::File::open(&path).map_err(|e| format!("打不开文件：{e}"))?;
    let size = file
        .metadata()
        .map_err(|e| format!("读不到文件信息：{e}"))?
        .len();
    let mut hash = fnv1a(0xcbf29ce484222325u64, &size.to_le_bytes());

    let head_len = CHUNK.min(size) as usize;
    if head_len > 0 {
        let mut head = vec![0u8; head_len];
        file.read_exact(&mut head).map_err(|e| format!("读文件失败：{e}"))?;
        hash = fnv1a(hash, &head);
    }
    if size > CHUNK {
        let tail_len = CHUNK.min(size - CHUNK) as usize;
        file.seek(SeekFrom::End(-(tail_len as i64)))
            .map_err(|e| format!("定位文件失败：{e}"))?;
        let mut tail = vec![0u8; tail_len];
        file.read_exact(&mut tail).map_err(|e| format!("读文件失败：{e}"))?;
        hash = fnv1a(hash, &tail);
    }
    Ok(format!("{hash:016x}"))
}

/// 清应用缓存里的一次性产物：预览副本留 14 天，两遍编码的中间片和软字幕留 1 天。
/// 正常导出结束会自己删中间文件，这里收拾的是崩溃/强退留下的残骸。
/// 录音、录屏（xinguo-video-audio / xinguo-video-capture）是工程直接引用的素材，永远不动。
#[tauri::command]
async fn cache_sweep(app: tauri::AppHandle) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = app
            .path()
            .app_cache_dir()
            .map_err(|e| format!("拿不到缓存目录：{e}"))?;
        let now = std::time::SystemTime::now();
        let mut freed: u64 = 0;
        for (folder, days) in [
            ("xinguo-video-proxy", 14u64),
            ("xinguo-video-encode", 1),
            ("xinguo-video-subtitle", 1),
        ] {
            let Ok(entries) = std::fs::read_dir(base.join(folder)) else { continue };
            for entry in entries.flatten() {
                let Ok(meta) = entry.metadata() else { continue };
                if !meta.is_file() {
                    continue;
                }
                let Ok(modified) = meta.modified() else { continue };
                let Ok(age) = now.duration_since(modified) else { continue };
                if age.as_secs() < days * 86_400 {
                    continue;
                }
                if std::fs::remove_file(entry.path()).is_ok() {
                    freed += meta.len();
                }
            }
        }
        Ok(freed)
    })
    .await
    .map_err(|e| format!("清缓存任务异常：{e}"))?
}


/** `time=00:00:41.23` → 41.23；ffmpeg 在纯 mux 时也会报这个，够做进度条 */
fn parse_time(line: &str) -> f64 {
    let Some(i) = line.find("time=") else { return -1.0 };
    let v = &line[i + 5..];
    let v: String = v.chars().take_while(|c| c.is_ascii_digit() || *c == ':' || *c == '.').collect();
    let mut sec = 0.0f64;
    for part in v.split(':') {
        let Ok(n) = part.parse::<f64>() else { return -1.0 };
        sec = sec * 60.0 + n;
    }
    sec
}

fn parse_speed(line: &str) -> String {
    let Some(i) = line.find("speed=") else { return String::new() };
    line[i + 6..].chars().take_while(|c| !c.is_whitespace()).collect()
}

/// Windows 上别弹一个黑色控制台窗口（只在 Windows 生效，其他平台原样返回）
pub(crate) trait NoWindow {
    fn creation_flags_no_window(&mut self) -> &mut Self;
}

impl NoWindow for Command {
    #[cfg(windows)]
    fn creation_flags_no_window(&mut self) -> &mut Self {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        self.creation_flags(CREATE_NO_WINDOW)
    }

    #[cfg(not(windows))]
    fn creation_flags_no_window(&mut self) -> &mut Self {
        self
    }
}


#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .manage(FfmpegJobs::default())
        .invoke_handler(tauri::generate_handler![
            write_binary_file,
            ffmpeg_info,
            ffmpeg_probe,
            ffmpeg_stems,
            ffmpeg_make_proxy,
            ffmpeg_extract_wav,
            asr_whisper,
            ffmpeg_mux_start,
            ffmpeg_mux_write,
            ffmpeg_mux_end,
            ffmpeg_mux_cancel,
            autosave_save,
            autosave_load,
            autosave_clear,
            autosave_versions,
            autosave_version_load,
            export_work_dir,
            ensure_dir,
            file_fingerprint,
            cache_sweep
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
