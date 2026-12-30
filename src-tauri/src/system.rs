use std::path::PathBuf;

use tauri::{AppHandle, Manager, WebviewWindow, State};
use cpal::traits::{HostTrait, DeviceTrait};
use crate::types::SongMetadata;
use crate::library;

/// 저장 대화상자가 프로젝트(src-tauri) 폴더를 열면 dev 모드에서 앱이 재시작됩니다.
fn user_documents_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let docs = std::env::var_os("USERPROFILE")
            .map(PathBuf::from)
            .map(|p| p.join("Documents"));
        if docs.as_ref().is_some_and(|p| p.is_dir()) {
            return docs;
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            let docs = home.join("Documents");
            if docs.is_dir() {
                return Some(docs);
            }
        }
    }
    None
}

fn file_dialog_in_documents() -> rfd::AsyncFileDialog {
    let mut dialog = rfd::AsyncFileDialog::new();
    if let Some(dir) = user_documents_dir() {
        dialog = dialog.set_directory(dir);
    }
    dialog
}

#[tauri::command]
pub fn get_app_paths(handle: AppHandle) -> crate::state::AppPaths { 
    handle.state::<crate::state::AppPaths>().inner().clone() 
}

#[tauri::command]
pub async fn get_audio_devices() -> Result<Vec<String>, String> {
    let host = cpal::default_host();
    let devices = host.output_devices().map_err(|e| e.to_string())?;
    let mut names = Vec::new();
    for d in devices {
        if let Ok(desc) = d.description() {
            let config = d.default_output_config().map(|c| format!("{}Hz, {}ch", u32::from(c.sample_rate()), c.channels())).unwrap_or_else(|_| "N/A".into());
            names.push(format!("{} ({})", desc.name(), config));
        }
    }
    Ok(names)
}

#[tauri::command]
pub async fn open_cache_folder(window: WebviewWindow) -> Result<(), String> {
    let path = window.state::<crate::state::AppPaths>().separated.clone();
    use std::os::windows::process::CommandExt;
    std::process::Command::new("explorer")
        .arg(path.to_string_lossy().to_string())
        .creation_flags(0x08000000)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn export_backup(paths: State<'_, crate::state::AppPaths>) -> Result<(), String> {
    if let Some(path) = file_dialog_in_documents()
        .add_filter("JSON", &["json"])
        .set_file_name("LiveMR_Backup.json")
        .save_file()
        .await
    {
        let songs = library::get_songs_internal(paths.inner().clone()).await?;
        let json = serde_json::to_string_pretty(&songs).map_err(|e| e.to_string())?;
        std::fs::write(path.path(), json).map_err(|e| e.to_string())?;
        Ok(())
    } else {
        Err("CANCELLED".into())
    }
}

#[tauri::command]
pub async fn import_backup(_app: AppHandle, paths: State<'_, crate::state::AppPaths>) -> Result<(), String> {
    if let Some(path) = file_dialog_in_documents()
        .add_filter("JSON", &["json"])
        .pick_file()
        .await
    {
        let json = std::fs::read_to_string(path.path()).map_err(|e| e.to_string())?;
        let backup_songs: Vec<SongMetadata> = serde_json::from_str(&json).map_err(|e| e.to_string())?;
        
        let mut current_songs = library::get_songs_internal(paths.inner().clone()).await?;
        let mut current_paths: std::collections::HashSet<String> = current_songs.iter().map(|s| s.path.clone()).collect();
        
        let mut ids: std::collections::HashSet<String> = current_songs.iter().filter_map(|s| s.local_uuid.clone()).collect();
        for song in backup_songs {
            if current_paths.contains(&song.path) || song.local_uuid.as_ref().is_some_and(|id| ids.contains(id)) { continue; }
            current_paths.insert(song.path.clone());
            if let Some(id) = &song.local_uuid { ids.insert(id.clone()); }
            current_songs.push(song);
        }
        
        library::save_library_internal(current_songs).await?;
        Ok(())
    } else {
        Err("CANCELLED".into())
    }
}
#[tauri::command]
pub async fn export_library_spreadsheet(
    paths: State<'_, crate::state::AppPaths>,
    template_only: Option<bool>,
) -> Result<(), String> {
    let template = template_only.unwrap_or(false);
    let bytes = crate::spreadsheet::export_library_csv(paths.inner(), template).await?;
    let default_name = if template {
        "LiveMR_Import_Template.csv"
    } else {
        "LiveMR_Library.csv"
    };
    if let Some(path) = file_dialog_in_documents()
        .add_filter("CSV (Excel)", &["csv"])
        .set_file_name(default_name)
        .save_file()
        .await
    {
        std::fs::write(path.path(), bytes).map_err(|e| e.to_string())?;
        Ok(())
    } else {
        Err("CANCELLED".into())
    }
}

#[tauri::command]
pub async fn import_library_spreadsheet(
    paths: State<'_, crate::state::AppPaths>,
) -> Result<crate::spreadsheet::SpreadsheetImportResult, String> {
    if let Some(path) = file_dialog_in_documents()
        .add_filter("스프레드시트", &["csv", "xlsx", "xls", "xlsm"])
        .pick_file()
        .await
    {
        let rows = crate::spreadsheet::parse_spreadsheet_file(path.path())?;
        crate::spreadsheet::merge_rows_into_library(paths.inner(), rows).await
    } else {
        Err("CANCELLED".into())
    }
}

#[tauri::command]
pub async fn pick_audio_files() -> Result<Vec<String>, String> {
    if let Some(paths) = file_dialog_in_documents()
        .add_filter(
            "Audio",
            &["mp3", "wav", "flac", "m4a", "aac", "ogg", "wma"],
        )
        .pick_files()
        .await
    {
        Ok(paths
            .into_iter()
            .map(|p| p.path().to_string_lossy().to_string())
            .collect())
    } else {
        Err("CANCELLED".into())
    }
}

#[tauri::command]
pub async fn remote_js_log(msg: String) {
    let safe = crate::ipc_validate::sanitize_log_message(&msg);
    let _ = crate::audio_player::sys_log(&format!("[JS] {}", safe));
}
