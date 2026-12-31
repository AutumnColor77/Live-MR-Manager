use tauri::{Emitter, Manager, WebviewWindow};
use std::fs::File;
use std::io::BufReader;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use rodio::Source;
use std::num::{NonZeroU16, NonZeroU32};
use crate::audio_player::{
    AUDIO_HANDLER, StreamingReader, StretchedSource, DynamicVolumeSource,
    sys_log, to_device_format
};
use crate::types::{Status, PlaybackStatus, PlaybackProgress, AppState};
use crate::state::DB;
use crate::youtube::YoutubeManager;
use crate::youtube_url::{
    cache_key_variants, extract_youtube_video_id, youtube_audio_cache_filename, youtube_cache_bytes_ready,
    youtube_cache_is_muxed_video,
};
use urlencoding;

// --- Global Statics ---
pub static PLAYBACK_VERSION: AtomicU64 = AtomicU64::new(0);

fn is_http_url(path: &str) -> bool {
    let lower = path.trim().to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

fn youtube_cache_playable(path: &std::path::Path) -> bool {
    let path_buf = path.to_path_buf();
    if crate::audio_player::DOWNLOAD_ERRORS.lock().contains_key(&path_buf) {
        return false;
    }
    let ready = std::fs::metadata(path)
        .map(|m| youtube_cache_bytes_ready(m.len()))
        .unwrap_or(false);
    if !ready {
        return false;
    }
    if youtube_cache_is_muxed_video(path) {
        let downloading = crate::audio_player::ACTIVE_DOWNLOADS.lock().contains(&path_buf);
        if !downloading {
            sys_log(&format!(
                "[AUDIO] Discarding muxed YouTube cache (itag 18): {:?}",
                path
            ));
            let _ = std::fs::remove_file(path);
        }
        return false;
    }
    true
}

pub(crate) async fn ensure_youtube_audio_file(
    window: &WebviewWindow,
    url: &str,
    dest: &std::path::PathBuf,
) -> Result<(), String> {
    ensure_youtube_audio_file_ex(window, url, dest, false).await
}

pub(crate) async fn ensure_youtube_audio_file_ex(
    window: &WebviewWindow,
    url: &str,
    dest: &std::path::PathBuf,
    wait_for_full: bool,
) -> Result<(), String> {
    if youtube_cache_playable(dest) {
        return Ok(());
    }

    let is_active = crate::audio_player::ACTIVE_DOWNLOADS.lock().contains(dest);
    if is_active {
        sys_log("[AUDIO] YouTube file is being written by another task, waiting...");
        let start = std::time::Instant::now();
        while start.elapsed() < Duration::from_secs(60) {
            if youtube_cache_playable(dest) {
                return Ok(());
            }
            if !crate::audio_player::ACTIVE_DOWNLOADS.lock().contains(dest) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        if youtube_cache_playable(dest) {
            return Ok(());
        }
        if crate::audio_player::ACTIVE_DOWNLOADS.lock().contains(dest) {
            return Err(YoutubeManager::user_facing_error(
                "YouTube 오디오 파일이 생성되지 않았습니다 (Timeout)",
            ));
        }
    }

    if dest.exists() {
        sys_log(&format!("[AUDIO] Discarding incomplete YouTube cache: {:?}", dest));
        let _ = std::fs::remove_file(dest);
    }
    crate::audio_player::DOWNLOAD_ERRORS.lock().remove(dest);

    YoutubeManager::download_audio(window, url, dest.clone(), wait_for_full).await?;
    if youtube_cache_playable(dest) {
        crate::audio_player::DOWNLOAD_ERRORS.lock().remove(dest);
        return Ok(());
    }
    Err(YoutubeManager::user_facing_error(
        "YouTube 오디오 파일이 생성되지 않았습니다 (Timeout)",
    ))
}

/// 검색 미리듣기용. 디스크에 받지 않고 스트림 URL만 반환.
#[tauri::command]
pub async fn youtube_preview_audio(url: String) -> Result<String, String> {
    let url = crate::ipc_validate::validate_youtube_or_http_url(&url)?;
    sys_log(&format!("[Youtube] preview stream: {}", url));
    YoutubeManager::preview_stream_url(&url).await
}

#[tauri::command]
pub async fn play_track(window: WebviewWindow, path: String, duration_ms: Option<u64>, play_now: Option<bool>) -> Result<u64, String> {
    let path_for_log = path.clone();
    let res = play_track_internal(window.clone(), path, duration_ms, None, play_now.unwrap_or(true)).await;
    if let Err(ref e) = res {
        sys_log(&format!("[AUDIO] play_track failed: path={}, error={}", path_for_log, e));
        let mapped = if is_http_url(&path_for_log) {
            YoutubeManager::user_facing_error(e)
        } else {
            e.clone()
        };
        let _ = window.emit("playback-status", PlaybackStatus { status: Status::Error, message: mapped.clone() });
        return Err(mapped);
    }
    res
}

pub async fn play_track_internal(window: WebviewWindow, path: String, duration_ms_hint: Option<u64>, start_pos_ms: Option<u64>, play_now: bool) -> Result<u64, String> {
    let handler = match &*AUDIO_HANDLER {
        Ok(h) => h.clone(),
        Err(e) => return Err(e.clone()),
    };
    
    let output = crate::audio_output::ticket()?;
    let target_version = PLAYBACK_VERSION.fetch_add(1, Ordering::SeqCst) + 1;
    sys_log(&format!("[DEBUG] play_track_internal Start: version={}, path={}, start_pos={:?}ms", target_version, path, start_pos_ms));
    
    struct PlaybackPreparationGuard;
    impl Drop for PlaybackPreparationGuard {
        fn drop(&mut self) {
            crate::audio_player::IS_PREPARING_PLAYBACK.store(false, Ordering::SeqCst);
        }
    }
    let _prep_guard = PlaybackPreparationGuard;
    crate::audio_player::IS_PREPARING_PLAYBACK.store(true, Ordering::SeqCst);
    
    let msg = if start_pos_ms.is_some() { "Seeking..." } else { "Preparing..." };
    let _ = window.emit("playback-status", PlaybackStatus { status: Status::Pending, message: msg.into() });

    {
        let controller = handler.controller.lock();
        controller.clear();
        sys_log("[AUDIO] Playback Step 1: Controller cleared");
    }
    
    let rate = handler.track_sample_rate.load(Ordering::Relaxed) as f64;
    let start_samples = if let Some(ms) = start_pos_ms {
        (ms as f64 * rate / 1000.0) as u64
    } else {
        0
    };
    handler.current_pos_samples.store(start_samples, Ordering::Relaxed);
    
    if let Some(d) = duration_ms_hint {
        handler.total_duration_ms.store(d, Ordering::Relaxed);
    } else {
        handler.total_duration_ms.store(0, Ordering::Relaxed);
    }
    
    let paths = window.state::<crate::state::AppPaths>();
    
    // Determine the cache directory. 
    let (vocal_path, inst_path) = if path.contains("separated") {
        let p = std::path::PathBuf::from(&path);
        let dir = if p.is_file() {
            p.parent().unwrap_or(&p).to_path_buf()
        } else {
            p
        };
        crate::mr_cache::resolve_mr_pair(&dir).unwrap_or_else(|| {
            crate::mr_cache::mr_output_paths(&dir)
        })
    } else {
        let mut selected = None;
        for key in cache_key_variants(&path) {
            let cache_dir = paths.separated.join(urlencoding::encode(&key).to_string());
            if let Some(pair) = crate::mr_cache::resolve_mr_pair(&cache_dir) {
                selected = Some(pair);
                break;
            }
            if selected.is_none() {
                selected = Some(crate::mr_cache::mr_output_paths(&cache_dir));
            }
        }
        selected.unwrap_or_else(|| {
            let cache_dir = paths.separated.join(urlencoding::encode(&path).to_string());
            crate::mr_cache::mr_output_paths(&cache_dir)
        })
    };
    
    let target_rate = handler.active_sample_rate;
    let target_channels = handler.active_channels;
    let target_rate_nz = NonZeroU32::new(target_rate).expect("Invalid sample rate");
    let target_channels_nz = NonZeroU16::new(target_channels).expect("Invalid channels");

    // Case 1: MR Files Exist
    if vocal_path.exists() && inst_path.exists() {
        let is_mr_active = {
            let active = crate::audio_player::ACTIVE_DOWNLOADS.lock();
            active.contains(&vocal_path) || active.contains(&inst_path)
        };
        
        if is_mr_active {
            sys_log("[AUDIO] Waiting for active MR separation download/write...");
            tokio::time::sleep(tokio::time::Duration::from_millis(500)).await;
        }

        let mut sources = Vec::new();
        for i in 0..5 {
            if PLAYBACK_VERSION.load(Ordering::SeqCst) != target_version { return Ok(0); }
            
            match (File::open(&vocal_path), File::open(&inst_path)) {
                (Ok(v), Ok(i)) => {
                    sources.push((v, i));
                    break;
                }
                _ if i < 4 => {
                    sys_log(&format!("[AUDIO] Retry {}/5: Opening MR files ({:?})", i + 1, vocal_path));
                    tokio::time::sleep(tokio::time::Duration::from_millis(300)).await;
                }
                (Err(e1), _) => return Err(format!("Vocal 파일을 열 수 없습니다: {} (Path: {:?})", e1, vocal_path)),
                (_, Err(e2)) => return Err(format!("Inst 파일을 열 수 없습니다: {} (Path: {:?})", e2, inst_path)),
            }
        }

        let (v_file, i_file) = sources.pop().unwrap();
        
        // [FIX] Get metadata before moving files into decoders
        let i_file_size = i_file.metadata().map(|m| m.len()).unwrap_or(0);
        
        let mut v_decoder = rodio::Decoder::new(BufReader::new(v_file)).map_err(|e| e.to_string())?;
        let mut i_decoder = rodio::Decoder::new(BufReader::new(i_file)).map_err(|e| e.to_string())?;
        
        handler.track_sample_rate.store(v_decoder.sample_rate().into(), Ordering::Relaxed);

        if let Some(ms) = start_pos_ms {
            let _ = v_decoder.try_seek(Duration::from_millis(ms));
            let _ = i_decoder.try_seek(Duration::from_millis(ms));
        }
        
        let ms = if let Some(d) = i_decoder.total_duration() {
            let val = d.as_millis() as u64;
            handler.total_duration_ms.store(val, Ordering::Relaxed);
            val
        } else {
            // Fallback: Estimate duration if metadata fails
            let mut est_ms = 0;
            if i_file_size > 0 && handler.track_sample_rate.load(Ordering::Relaxed) > 0 {
                let rate = handler.track_sample_rate.load(Ordering::Relaxed) as u64;
                let est_sec = i_file_size / (rate * 2 * 2); 
                if est_sec > 0 {
                    est_ms = est_sec * 1000;
                    handler.total_duration_ms.store(est_ms, Ordering::Relaxed);
                    sys_log(&format!("[AUDIO] Estimated duration from file size: {}s", est_sec));
                }
            }
            est_ms
        };

        let mut current_duration = String::new();
        if let Ok(d_str) = DB.lock().query_row("SELECT duration FROM Tracks WHERE path = ?", rusqlite::params![&path], |row| row.get::<_, String>(0)) {
            current_duration = d_str;
        }
        if (current_duration == "0:00" || current_duration.is_empty()) && ms > 0 {
            let secs = ms / 1000;
            let new_duration = format!("{}:{:02}", secs / 60, secs % 60);
            let _ = crate::library::update_track_duration(&path, &new_duration);
            sys_log(&format!("[DB] Updated missing duration for {}: {}", path, new_duration));
        }

        let stretched_v = StretchedSource::new(v_decoder, handler.active_pitch.clone(), handler.active_tempo.clone(), Arc::new(AtomicU64::new(0)));
        let stretched_i = StretchedSource::new(i_decoder, handler.active_pitch.clone(), handler.active_tempo.clone(), handler.current_pos_samples.clone());
        
        let resampled_v = to_device_format(DynamicVolumeSource::new(stretched_v, handler.vocal_volume.clone()), target_channels_nz, target_rate_nz);
        let resampled_i = to_device_format(DynamicVolumeSource::new(stretched_i, handler.instrumental_volume.clone()), target_channels_nz, target_rate_nz);

        let mixed = resampled_i.mix(resampled_v);
        
        let final_v = PLAYBACK_VERSION.load(Ordering::SeqCst);
        if final_v != target_version { return Ok(0); }

        if play_now && start_pos_ms.is_none() {
            crate::bgm_commands::duck_before_main_track().await;
            if PLAYBACK_VERSION.load(Ordering::SeqCst) != target_version {
                return Ok(0);
            }
        }
        
        {
            let controller = handler.controller.lock();
            crate::audio_output::check(output)?;
            controller.append(mixed);
            if play_now {
                controller.play();
            } else {
                controller.pause();
            }
        }

        {
            let mut state = handler.state.lock();
            crate::audio_output::check(output)?;
            state.current_track = Some(path.clone());
            state.is_playing = play_now;
        }
        
        let status = if play_now { Status::Playing } else { Status::Paused };
        let msg = if play_now { "Playing" } else { "Prepared" };
        window.emit("playback-status", PlaybackStatus { status, message: msg.into() }).unwrap();
        sys_log("[DEBUG] Starting instantaneous playback from local MR cache.");
        return Ok(ms);
    }

    // Case 2: Fallback to Original source
    let trimmed_path = path.trim();
    if trimmed_path.starts_with("songbook:") || trimmed_path.starts_with("meloming:") {
        return Err("이 곡은 웹에서 가져온 정보만 있습니다. 유튜브 URL이 없어 재생할 수 없습니다.".into());
    }

    let path = if is_http_url(trimmed_path) {
        crate::ipc_validate::validate_youtube_or_http_url(trimmed_path)?
    } else {
        trimmed_path.to_string()
    };

    let play_path = if is_http_url(&path) {
        let seeking = start_pos_ms.is_some();
        if !seeking {
            window.emit("playback-status", PlaybackStatus { status: Status::Downloading, message: "유튜브 오디오 준비 중...".into() }).ok();
        }
        let temp_dir = window.state::<crate::state::AppPaths>().temp.clone();
        let final_path = temp_dir.join(youtube_audio_cache_filename(&path));

        if !(seeking && youtube_cache_playable(&final_path)) {
            if !seeking {
                match YoutubeManager::get_video_metadata(&path).await {
                    Ok(_) => {}
                    Err(e) => {
                        sys_log(&format!("[AUDIO] YouTube metadata failed (continuing if URL has id): {}", e));
                        if extract_youtube_video_id(&path).is_none() {
                            return Err(YoutubeManager::user_facing_error(&e));
                        }
                    }
                }
            }
            if PLAYBACK_VERSION.load(Ordering::SeqCst) != target_version { return Ok(0); }
            ensure_youtube_audio_file(&window, &path, &final_path).await?;
        }
        final_path
    } else {
        if start_pos_ms.is_none() {
            window.emit("playback-status", PlaybackStatus { status: Status::Decoding, message: "곡 데이터를 읽는 중...".into() }).ok();
        }
        std::path::PathBuf::from(&path)
    };

    if PLAYBACK_VERSION.load(Ordering::SeqCst) != target_version { return Ok(0); }

    if !play_path.exists() && !is_http_url(&path) {
        return Err("파일을 찾을 수 없습니다".into());
    }

    let is_yt = is_http_url(&path);
    let mut decoder_result = None;
    let mut first_error_msg = String::new();
    let mut cache_retried = false;

    'decode: loop {
        for i in 0..5 {
            if PLAYBACK_VERSION.load(Ordering::SeqCst) != target_version { return Ok(0); }

            let reader = match StreamingReader::new(play_path.clone(), is_yt) {
                Ok(r) => r,
                Err(e) => {
                    if i < 4 {
                        tokio::time::sleep(tokio::time::Duration::from_millis(300)).await;
                        continue;
                    }
                    if is_yt && !cache_retried && start_pos_ms.is_none() {
                        cache_retried = true;
                        sys_log(&format!("[AUDIO] YouTube open failed, re-downloading: {}", e));
                        let _ = std::fs::remove_file(&play_path);
                        crate::audio_player::DOWNLOAD_ERRORS.lock().remove(&play_path);
                        ensure_youtube_audio_file(&window, &path, &play_path).await?;
                        continue 'decode;
                    }
                    let msg = format!("파일을 열 수 없습니다: {}", e);
                    return Err(if is_yt { YoutubeManager::user_facing_error(&msg) } else { msg });
                }
            };

            match rodio::Decoder::new(std::io::BufReader::new(reader)) {
                Ok(d) => {
                    decoder_result = Some(d);
                    break 'decode;
                }
                Err(e) => {
                    first_error_msg = e.to_string();
                    if i < 4 {
                        sys_log(&format!("[AUDIO] Decoding retry {}/5...", i + 1));
                        tokio::time::sleep(tokio::time::Duration::from_millis(300)).await;
                        continue;
                    }

                    // Fallback to FFmpeg transcoding for unsupported formats (e.g. Opus, WebM)
                    let temp_dir = window.state::<crate::state::AppPaths>().temp.clone();
                    let file_stem = play_path.file_stem().unwrap_or_default().to_string_lossy();
                    let transcoded_wav = temp_dir.join(format!("{}_transcoded.wav", file_stem));

                    sys_log(&format!(
                        "[AUDIO] Native Rodio decoding failed for {:?} ({}). Trying FFmpeg WAV transcode fallback -> {:?}",
                        play_path, first_error_msg, transcoded_wav
                    ));

                    let transcode_res = if transcoded_wav.exists() && std::fs::metadata(&transcoded_wav).map(|m| m.len() > 1024).unwrap_or(false) {
                        Ok(())
                    } else {
                        crate::ffmpeg_tools::transcode_to_wav_fallback(&play_path, &transcoded_wav)
                    };

                    if let Ok(()) = transcode_res {
                        if let Ok(wav_reader) = StreamingReader::new(transcoded_wav.clone(), false) {
                            if let Ok(d) = rodio::Decoder::new(std::io::BufReader::new(wav_reader)) {
                                sys_log("[AUDIO] Successfully opened audio via FFmpeg transcoded WAV fallback");
                                decoder_result = Some(d);
                                break 'decode;
                            }
                        }
                    }

                    if is_yt && !cache_retried && start_pos_ms.is_none() {
                        cache_retried = true;
                        sys_log(&format!("[AUDIO] YouTube decode failed, re-downloading: {}", e));
                        let _ = std::fs::remove_file(&play_path);
                        let _ = std::fs::remove_file(&transcoded_wav);
                        crate::audio_player::DOWNLOAD_ERRORS.lock().remove(&play_path);
                        ensure_youtube_audio_file(&window, &path, &play_path).await?;
                        continue 'decode;
                    }
                    let msg = format!("디코딩 실패: {}", e);
                    return Err(if is_yt { YoutubeManager::user_facing_error(&msg) } else { msg });
                }
            }
        }
        break;
    }
    
    let mut decoder = decoder_result.ok_or_else(|| {
        let msg = format!("디코딩 실패: {}", first_error_msg);
        if is_yt { YoutubeManager::user_facing_error(&msg) } else { msg }
    })?;
    
    if PLAYBACK_VERSION.load(Ordering::SeqCst) != target_version { return Ok(0); }
    
    handler.track_sample_rate.store(decoder.sample_rate().into(), Ordering::Relaxed);
    if let Some(ms) = start_pos_ms { let _ = decoder.try_seek(Duration::from_millis(ms)); }
    
    if let Some(d) = decoder.total_duration() {
        let ms = d.as_millis() as u64;
        handler.total_duration_ms.store(ms, Ordering::Relaxed);

        let mut current_duration = String::new();
        if let Ok(d_str) = DB.lock().query_row("SELECT duration FROM Tracks WHERE path = ?", rusqlite::params![&path], |row| row.get::<_, String>(0)) {
            current_duration = d_str;
        }
        if current_duration == "0:00" || current_duration.is_empty() {
            let secs = ms / 1000;
            let new_duration = format!("{}:{:02}", secs / 60, secs % 60);
            let _ = crate::library::update_track_duration(&path, &new_duration);
            sys_log(&format!("[DB] Updated missing duration for {}: {}", path, new_duration));
        }
    }

    let stretched = StretchedSource::new(decoder, handler.active_pitch.clone(), handler.active_tempo.clone(), handler.current_pos_samples.clone());
    let dyn_vol = DynamicVolumeSource::new(stretched, handler.instrumental_volume.clone());
    let resampled = to_device_format(dyn_vol, target_channels_nz, target_rate_nz);
    
    let final_v = PLAYBACK_VERSION.load(Ordering::SeqCst);
    if final_v != target_version { return Ok(0); }

    if play_now && start_pos_ms.is_none() {
        crate::bgm_commands::duck_before_main_track().await;
        if PLAYBACK_VERSION.load(Ordering::SeqCst) != target_version {
            return Ok(0);
        }
    }
    
    {
        let controller = handler.controller.lock();
        crate::audio_output::check(output)?;
        controller.append(resampled);
        if play_now {
            controller.play();
        } else {
            controller.pause();
        }
    }
    
    {
        let mut state = handler.state.lock();
        crate::audio_output::check(output)?;
        state.current_track = Some(path.clone());
        state.is_playing = play_now;
    }
    
    let status = if play_now { Status::Playing } else { Status::Paused };
    let msg = if play_now { "Playing" } else { "Prepared" };
    window.emit("playback-status", PlaybackStatus { status, message: msg.into() }).unwrap();
    sys_log("[DEBUG] Starting playback (Original/Fallback)");
    Ok(handler.total_duration_ms.load(Ordering::Relaxed))
}

#[tauri::command]
pub fn set_master_volume(volume: f32) -> Result<(), String> {
    if let Ok(handler) = &*AUDIO_HANDLER {
        let controller = handler.controller.lock();
        let ratio = volume / 125.0;
        let final_vol = ratio * ratio;
        sys_log(&format!("[AUDIO] Master Volume set to: {} (ratio: {:.4})", volume, final_vol));
        controller.set_volume(final_vol);
    }
    Ok(())
}

#[tauri::command]
pub async fn toggle_playback() -> Result<bool, String> {
    let handler = AUDIO_HANDLER.as_ref().map_err(|e| e.clone())?.clone();
    
    let output = crate::audio_output::ticket()?;
    let version = PLAYBACK_VERSION.load(Ordering::SeqCst);
    let _resume = if handler.controller.lock().is_paused() {
        let guard = crate::bgm_commands::before_main_resume().await?;
        if version != PLAYBACK_VERSION.load(Ordering::SeqCst) {
            return Err("재생 대상이 변경되었습니다.".into());
        }
        Some(guard)
    } else {
        None
    };
    let new_is_playing = {
        let controller = handler.controller.lock();
        crate::audio_output::check(output)?;
        if controller.is_paused() {
            controller.play();
            true
        } else {
            controller.pause();
            false
        }
    };

    {
        let mut state = handler.state.lock();
        crate::audio_output::check(output)?;
        state.is_playing = new_is_playing;
    }

    Ok(new_is_playing)
}

#[tauri::command]
pub fn get_alignment_sync_state() -> Result<PlaybackProgress, String> {
    let handler = match &*AUDIO_HANDLER {
        Ok(h) => h.clone(),
        Err(e) => return Err(e.clone()),
    };

    let rate = handler.track_sample_rate.load(Ordering::Relaxed);
    let pos_samples = handler.current_pos_samples.load(Ordering::Relaxed);
    let duration_ms = handler.total_duration_ms.load(Ordering::Relaxed);
    
    let position_ms = if rate > 0 {
        (pos_samples as f64 / rate as f64 * 1000.0) as u64
    } else {
        0
    };

    Ok(PlaybackProgress {
        position_ms,
        duration_ms,
    })
}

#[tauri::command]
pub async fn stop_playback() -> Result<(), String> {
    PLAYBACK_VERSION.fetch_add(1, Ordering::SeqCst);
    if let Ok(handler) = &*AUDIO_HANDLER {
        let controller = handler.controller.lock();
        controller.clear();
        let mut state = handler.state.lock();
        state.is_playing = false;
        state.current_track = None;
    }
    Ok(())
}

#[tauri::command]
pub async fn set_volume(volume: f64) -> Result<(), String> {
    let handler = AUDIO_HANDLER.as_ref().map_err(|e| e.clone())?.clone();
    let (v_enabled, balance) = {
        let mut state = handler.state.lock();
        state.volume = volume as f32;
        (state.vocal_enabled, state.vocal_balance)
    };
    
    let v_ratio = (balance / 50.0).min(1.0);
    let i_ratio = ((100.0 - balance) / 50.0).min(1.0);
    
    let vol_f = volume as f32;
    let v_vol = if v_enabled { vol_f * v_ratio } else { 0.0 };
    let i_vol = vol_f * i_ratio;

    handler.vocal_volume.store(v_vol.to_bits(), Ordering::Relaxed);
    handler.instrumental_volume.store(i_vol.to_bits(), Ordering::Relaxed);
    sys_log(&format!("[AUDIO] Track Volume set: Global={}, Vocal={:.2}, Inst={:.2} (Balance: {})", volume, v_vol, i_vol, balance));
    Ok(())
}

#[tauri::command]
pub async fn set_vocal_balance(balance: f64) -> Result<(), String> {
    let handler = AUDIO_HANDLER.as_ref().map_err(|e| e.clone())?.clone();
    let (v_enabled, global_volume) = {
        let mut state = handler.state.lock();
        state.vocal_balance = balance as f32;
        (state.vocal_enabled, state.volume)
    };

    let v_ratio = (balance as f32 / 50.0).min(1.0);
    let i_ratio = ((100.0 - balance as f32) / 50.0).min(1.0);

    let v_vol = if v_enabled { global_volume * v_ratio } else { 0.0 };
    let i_vol = global_volume * i_ratio;

    handler.vocal_volume.store(v_vol.to_bits(), Ordering::Relaxed);
    handler.instrumental_volume.store(i_vol.to_bits(), Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
pub async fn set_pitch(semitones: f64) -> Result<(), String> {
    let handler = AUDIO_HANDLER.as_ref().map_err(|e| e.clone())?.clone();
    handler.active_pitch.store((semitones as f32).to_bits(), Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
pub async fn set_tempo(ratio: f64) -> Result<(), String> {
    let handler = AUDIO_HANDLER.as_ref().map_err(|e| e.clone())?.clone();
    handler.active_tempo.store((ratio as f32).to_bits(), Ordering::Relaxed);
    Ok(())
}

/// `resume`가 false면 탐색만 하고 정지 상태를 유지한다(가사 싱크 파형에서
/// 마커를 찍을 때 매번 재생이 시작되던 문제). 생략 시 기존대로 재생 재개.
#[tauri::command]
pub async fn seek_to(window: WebviewWindow, position_ms: u64, resume: Option<bool>) -> Result<(), String> {
    let handler = AUDIO_HANDLER.as_ref().map_err(|e| e.clone())?.clone();
    let play_now = resume.unwrap_or(true);
    let (path, duration_ms) = {
        let state = handler.state.lock();
        (state.current_track.clone(), handler.total_duration_ms.load(Ordering::Relaxed))
    };

    if let Some(p) = path {
        let current_instrumental = handler.instrumental_volume.load(Ordering::Relaxed);
        let current_vocal = handler.vocal_volume.load(Ordering::Relaxed);
        
        handler.instrumental_volume.store(0f32.to_bits(), Ordering::Relaxed);
        handler.vocal_volume.store(0f32.to_bits(), Ordering::Relaxed);
        
        tokio::time::sleep(tokio::time::Duration::from_millis(60)).await;

        sys_log(&format!("[AUDIO] Seek request: {}ms for {}", position_ms, p));
        
        handler.instrumental_volume.store(current_instrumental, Ordering::Relaxed);
        handler.vocal_volume.store(current_vocal, Ordering::Relaxed);
        
        match play_track_internal(window.clone(), p.clone(), Some(duration_ms), Some(position_ms), play_now).await {
            Ok(_) => {},
            Err(e) => {
                sys_log(&format!("[AUDIO] Seek-Play failed: {}", e));
                let _ = window.emit("playback-status", PlaybackStatus { 
                    status: Status::Error, 
                    message: format!("Seek failed: {}", e) 
                });
                return Err(e);
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn toggle_ai_feature(feature: String, enabled: bool) -> Result<(), String> {
    if let Ok(handler) = &*AUDIO_HANDLER {
        let mut state = handler.state.lock();
        match feature.as_str() {
            "vocal" => {
                state.vocal_enabled = enabled;
                let global_vol = state.volume;
                let balance = state.vocal_balance;
                let v_ratio = (balance / 50.0).min(1.0);
                let target_v_vol = if enabled { global_vol * v_ratio } else { 0.0 };
                handler.vocal_volume.store(target_v_vol.to_bits(), Ordering::Relaxed);
            },
            "lyric" => state.lyric_enabled = enabled,
            _ => {}
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn get_playback_state() -> Result<AppState, String> {
    let handler = AUDIO_HANDLER.as_ref().map_err(|e| e.clone())?.clone();
    let state = handler.state.lock().clone();
    Ok(state)
}

#[tauri::command]
pub async fn get_model_settings() -> Result<String, String> {
    let db = DB.lock();
    let res = db.query_row("SELECT value FROM Settings WHERE key = 'active_model_id'", [], |row| row.get::<_, String>(0));
    Ok(res.unwrap_or_else(|_| "kim".to_string()))
}

#[tauri::command]
pub async fn get_ai_engine_status() -> String {
    let engine = crate::separation::ROFORMER_ENGINE.lock();
    if let Some(engine) = engine.as_ref() {
        engine.get_provider()
    } else {
        "None (Idle)".to_string()
    }
}

#[tauri::command]
pub async fn update_model_settings(model_id: String) -> Result<(), String> {
    let db = DB.lock();
    db.execute("INSERT OR REPLACE INTO Settings (key, value) VALUES ('active_model_id', ?)", rusqlite::params![model_id]).map_err(|e| e.to_string())?;
    let mut engine = crate::separation::ROFORMER_ENGINE.lock();
    *engine = None;
    *crate::separation::ENGINE_MODEL_ID.lock() = None;
    Ok(())
}

pub fn start_playback_progress_loop(handle: tauri::AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(100));
        if let Ok(handler) = &*AUDIO_HANDLER {
            let samples = handler.current_pos_samples.load(Ordering::Relaxed);
            let mut duration_ms = handler.total_duration_ms.load(Ordering::Relaxed);
            let track_rate = handler.track_sample_rate.load(Ordering::Relaxed);
            
            // Fallback: If duration is 0, try to get it from the DB
            if duration_ms == 0 {
                if let Some(track_path) = handler.state.lock().current_track.clone() {
                    if let Ok(d_str) = crate::state::DB.lock().query_row(
                        "SELECT duration FROM Tracks WHERE path = ?", 
                        rusqlite::params![track_path], 
                        |row| row.get::<_, String>(0)
                    ) {
                        let parts: Vec<&str> = d_str.split(':').collect();
                        if parts.len() == 2 {
                            let m = parts[0].parse::<u64>().unwrap_or(0);
                            let s = parts[1].parse::<u64>().unwrap_or(0);
                            duration_ms = (m * 60 + s) * 1000;
                            handler.total_duration_ms.store(duration_ms, Ordering::Relaxed);
                        }
                    }
                }
            }
            
            let pos_ms = if track_rate > 0 { 
                ((samples as u128 * 1000) / track_rate as u128) as u64
            } else { 0 };

            let is_locked = crate::audio_player::IS_PREPARING_PLAYBACK.load(Ordering::SeqCst);
            let sink_empty = handler.controller.lock().empty();
            
            if crate::audio_output::ticket().is_ok() && (sink_empty || (duration_ms > 0 && pos_ms >= duration_ms + 1000)) && duration_ms > 0 && !is_locked {
                let was_playing = {
                    let mut state = handler.state.lock();
                    if state.is_playing {
                        state.is_playing = false;
                        state.current_track = None;
                        true
                    } else { false }
                };
                if was_playing {
                    let _ = handle.emit("playback-status", PlaybackStatus { status: Status::Finished, message: "Finished".into() });
                }
            }

            if duration_ms > 0 {
                let _ = handle.emit("playback-progress", PlaybackProgress { position_ms: pos_ms, duration_ms });
            }
        }
    });
}

