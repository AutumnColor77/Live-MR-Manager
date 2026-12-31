//! The endpoint owns only a tap on the long-lived MR/BGM bus.
use crate::{
    audio_player::AUDIO_HANDLER,
    state::{AppConfig, AppPaths},
};
use cpal::traits::{DeviceTrait, HostTrait};
use parking_lot::Mutex;
use rodio::{DeviceSinkBuilder, MixerDeviceSink, Source};
use serde::{Deserialize, Serialize};
use std::{
    num::{NonZeroU16, NonZeroU32},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering::SeqCst},
        Arc,
    },
    time::Duration,
};
use tauri::Emitter;

pub const RATE: u32 = 48000;
pub const CHANNELS: u16 = 2;
const BLOCK: usize = 256;
static ACTIVE: AtomicU64 = AtomicU64::new(0);
static NEXT: AtomicU64 = AtomicU64::new(1);
static INTERRUPT: AtomicU64 = AtomicU64::new(0);
static ROUTE: Mutex<Route> = Mutex::new(Route {
    choice: None,
    live: None,
});

pub fn ticket() -> Result<u64, String> {
    let epoch = INTERRUPT.load(SeqCst);
    check(epoch)?;
    Ok(epoch)
}
pub fn check(epoch: u64) -> Result<(), String> {
    if ACTIVE.load(SeqCst) == 0 || INTERRUPT.load(SeqCst) != epoch {
        Err("설정에서 오디오 출력 장치를 다시 선택해 주세요.".into())
    } else {
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Selection {
    id: String,
    name: String,
}
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
    id: String,
    name: String,
    sample_rate: u32,
    channels: u16,
    is_default: bool,
}
#[derive(Clone, Serialize)]
pub struct OutputState {
    selected: Option<Selection>,
    active: Option<Endpoint>,
}
struct Live {
    device: Endpoint,
    failed: Arc<AtomicBool>,
    _sink: MixerDeviceSink,
}
struct Route {
    choice: Option<Selection>,
    live: Option<Live>,
}
impl Route {
    fn state(&self) -> OutputState {
        OutputState {
            selected: self.choice.clone(),
            active: self.live.as_ref().map(|l| l.device.clone()),
        }
    }
}

// Only one endpoint may advance the bus. Read whole stereo frames in small
// blocks so the render callback never waits on the configuration mutex.
struct Tap {
    bus: Arc<Mutex<rodio::mixer::MixerSource>>,
    ready: Option<std::sync::mpsc::SyncSender<()>>,
    token: u64,
    samples: [f32; BLOCK],
    offset: usize,
}
impl Iterator for Tap {
    type Item = f32;
    fn next(&mut self) -> Option<f32> {
        if let Some(tx) = self.ready.take() {
            let _ = tx.try_send(());
        }
        // Change ownership on block boundaries, never halfway through a frame.
        if self.offset == BLOCK {
            self.samples.fill(0.0);
            if ACTIVE.load(SeqCst) == self.token {
                if let Some(mut bus) = self.bus.try_lock() {
                    if ACTIVE.load(SeqCst) == self.token {
                        for v in &mut self.samples {
                            *v = bus.next().unwrap_or(0.0);
                        }
                    }
                }
            }
            self.offset = 0;
        }
        let v = self.samples[self.offset];
        self.offset += 1;
        Some(if ACTIVE.load(SeqCst) == self.token {
            v
        } else {
            0.0
        })
    }
}
impl Source for Tap {
    fn current_span_len(&self) -> Option<usize> {
        None
    }
    fn channels(&self) -> NonZeroU16 {
        NonZeroU16::new(CHANNELS).unwrap()
    }
    fn sample_rate(&self) -> NonZeroU32 {
        NonZeroU32::new(RATE).unwrap()
    }
    fn total_duration(&self) -> Option<Duration> {
        None
    }
}

fn enumerate() -> Result<Vec<(Endpoint, cpal::Device)>, String> {
    let host = cpal::default_host();
    let default = host.default_output_device().and_then(|d| d.id().ok());
    let mut result = Vec::new();
    for d in host
        .output_devices()
        .map_err(|_| "출력 장치를 조회할 수 없습니다.")?
    {
        let (Ok(id), Ok(desc), Ok(config)) = (d.id(), d.description(), d.default_output_config())
        else {
            continue;
        };
        result.push((
            Endpoint {
                id: id.to_string(),
                name: desc.name().to_owned(),
                sample_rate: config.sample_rate().into(),
                channels: config.channels(),
                is_default: default.as_ref() == Some(&id),
            },
            d,
        ));
    }
    Ok(result)
}
fn matches(e: &Endpoint, id: Option<&str>) -> bool {
    id.map_or(e.is_default, |id| e.id == id)
}
fn switch(
    route: &mut Route,
    id: Option<&str>,
    devices: Vec<(Endpoint, cpal::Device)>,
    save: Option<&Path>,
) -> Result<(), String> {
    let (mut device, d) = devices
        .into_iter()
        .find(|(e, _)| matches(e, id))
        .ok_or("선택한 출력 장치를 찾을 수 없습니다.")?;
    let choice = id.map(|_| Selection {
        id: device.id.clone(),
        name: device.name.clone(),
    });
    let failed = Arc::new(AtomicBool::new(false));
    let flag = failed.clone();
    let token = NEXT.fetch_add(1, SeqCst);
    let mut sink = DeviceSinkBuilder::from_device(d)
        .map_err(|e| e.to_string())?
        .with_error_callback(move |_| {
            flag.store(true, SeqCst);
        })
        .open_stream()
        .map_err(|e| format!("출력 장치를 열 수 없습니다. {e}"))?;
    sink.log_on_drop(false);
    device.sample_rate = sink.config().sample_rate().get();
    device.channels = sink.config().channel_count().get();
    let h = AUDIO_HANDLER.as_ref().map_err(Clone::clone)?;
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    sink.mixer().add(Tap {
        bus: h.mixer.clone(),
        ready: Some(tx),
        token,
        samples: [0.; BLOCK],
        offset: BLOCK,
    });
    if rx.recv_timeout(Duration::from_secs(2)).is_err() || failed.load(SeqCst) {
        return Err("출력 장치가 응답하지 않습니다.".into());
    }
    if let Some(root) = save {
        AppConfig::update(root, |cfg| cfg.audio_output = choice.clone())
            .map_err(|_| "출력 설정을 저장하지 못했습니다.")?;
    }
    ACTIVE.store(token, SeqCst);
    route.choice = choice;
    route.live = Some(Live {
        device,
        failed,
        _sink: sink,
    });
    Ok(())
}

#[tauri::command]
pub async fn list_audio_output_devices() -> Result<Vec<Endpoint>, String> {
    Ok(enumerate()?.into_iter().map(|(e, _)| e).collect())
}
#[tauri::command]
pub async fn get_audio_output_state() -> OutputState {
    ROUTE.lock().state()
}
#[tauri::command]
pub async fn set_audio_output_device(
    app: tauri::AppHandle,
    paths: tauri::State<'_, AppPaths>,
    device_id: Option<String>,
) -> Result<OutputState, String> {
    let mut route = ROUTE
        .try_lock()
        .ok_or("출력 장치 변경 중입니다. 잠시 후 다시 시도해 주세요.")?;
    switch(
        &mut route,
        device_id.as_deref(),
        enumerate()?,
        Some(&paths.root),
    )?;
    let state = route.state();
    let _ = app.emit("audio-output-changed", &state);
    Ok(state)
}

fn disconnect(route: &mut Route) {
    ACTIVE.store(0, SeqCst);
    INTERRUPT.fetch_add(1, SeqCst);
    route.live = None;
    if let Ok(h) = AUDIO_HANDLER.as_ref() {
        h.controller.lock().pause();
        h.state.lock().is_playing = false;
        crate::bgm_commands::output_lost(h);
    }
}

pub fn start(app: tauri::AppHandle, root: PathBuf) {
    let config = AppConfig::read(&root);
    let choice = config.as_ref().ok().and_then(|c| c.audio_output.clone());
    let mut route = ROUTE.lock();
    route.choice = choice.clone();
    if let (Ok(_), Ok(devices)) = (config, enumerate()) {
        let _ = switch(
            &mut route,
            choice.as_ref().map(|s| s.id.as_str()),
            devices,
            None,
        );
    }
    drop(route);
    // Player::clear waits for its queue to drain. Keep processing control
    // messages silently even when Windows has no available endpoint.
    std::thread::spawn(|| {
        let Ok(h) = AUDIO_HANDLER.as_ref() else {
            return;
        };
        loop {
            if ACTIVE.load(SeqCst) == 0 {
                let mut bus = h.mixer.lock();
                if ACTIVE.load(SeqCst) == 0 {
                    for _ in 0..960 {
                        bus.next();
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(if ACTIVE.load(SeqCst) == 0 {
                10
            } else {
                100
            }));
        }
    });
    std::thread::spawn(move || {
        let mut last = Vec::new();
        loop {
            std::thread::sleep(Duration::from_secs(1));
            let generation = ACTIVE.load(SeqCst);
            let devices = enumerate();
            let list: Vec<_> = devices
                .as_ref()
                .map(|v| v.iter().map(|(e, _)| e.clone()).collect())
                .unwrap_or_default();
            let mut route = ROUTE.lock();
            if generation != ACTIVE.load(SeqCst) {
                continue;
            }
            let mut notify = list != last;
            last = list;
            if let Some(live) = route.live.as_ref() {
                let id = route.choice.as_ref().map(|s| s.id.as_str());
                let target = last.iter().find(|e| matches(e, id));
                let failed = live.failed.load(SeqCst);
                let missing = !last.iter().any(|e| e.id == live.device.id);
                let moved = id.is_none() && target.is_some_and(|e| e.id != live.device.id);
                if failed || (devices.is_ok() && missing) || moved {
                    let changed = moved
                        && switch(&mut route, None, devices.unwrap_or_default(), None).is_ok();
                    if !changed && (failed || missing) {
                        disconnect(&mut route);
                        let _ = app.emit(
                            "playback-status",
                            crate::PlaybackStatus {
                                status: crate::Status::Paused,
                                message: "output-lost".into(),
                            },
                        );
                    }
                    notify = true;
                }
            }
            if notify {
                let _ = app.emit("audio-output-changed", route.state());
            }
        }
    });
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    static TEST_LOCK: Mutex<()> = Mutex::new(());

    pub(crate) fn with_default_output(test: impl FnOnce()) {
        let _lock = TEST_LOCK.lock();
        let mut route = Route { choice: None, live: None };
        switch(&mut route, None, enumerate().unwrap(), None).unwrap();
        test();
        ACTIVE.store(0, SeqCst);
    }

    #[test]
    fn pinned_id_never_matches_another_default_with_the_same_name() {
        let e = Endpoint {
            id: "a".into(),
            name: "USB".into(),
            sample_rate: 48000,
            channels: 2,
            is_default: true,
        };
        assert!(matches(&e, None));
        assert!(matches(&e, Some("a")));
        assert!(!matches(&e, Some("b")));
        let other = Endpoint {
            id: "b".into(),
            is_default: false,
            ..e
        };
        assert!(!matches(&other, None));
        assert!(matches(&other, Some("b")));
    }

    #[test]
    fn legacy_settings_and_selection_round_trip() {
        let mut cfg: AppConfig =
            serde_json::from_str(r#"{"overlay_allow_lan":true,"mr_separated_path":"music"}"#)
                .unwrap();
        assert_eq!(cfg.audio_output, None);
        cfg.audio_output = Some(Selection {
            id: "123".into(),
            name: "USB".into(),
        });
        let saved: AppConfig = serde_json::from_slice(&serde_json::to_vec(&cfg).unwrap()).unwrap();
        assert_eq!(cfg.audio_output, saved.audio_output);
        assert_eq!(saved.mr_separated_path.as_deref(), Some("music"));
        assert!(saved.overlay_allow_lan);
    }

    #[test]
    fn inactive_output_is_silent_and_switch_continues_both_sources() {
        let _lock = TEST_LOCK.lock();
        let (m, bus) = rodio::mixer::mixer(CHANNELS.try_into().unwrap(), RATE.try_into().unwrap());
        let bus = Arc::new(Mutex::new(bus));
        for gain in [0.1, 0.2] {
            m.add(rodio::buffer::SamplesBuffer::new(
                CHANNELS.try_into().unwrap(),
                RATE.try_into().unwrap(),
                (0..BLOCK * 2)
                    .map(|i| if i < BLOCK { gain } else { gain * 2.0 })
                    .collect::<Vec<f32>>(),
            ));
        }
        let tap = |token| Tap {
            bus: bus.clone(),
            ready: None,
            token,
            samples: [0.; BLOCK],
            offset: BLOCK,
        };
        let mut a = tap(1);
        let mut b = tap(2);
        ACTIVE.store(1, SeqCst);
        let epoch = ticket().unwrap();
        assert!(b.by_ref().take(BLOCK).all(|x| x == 0.0));
        assert!(a.by_ref().take(BLOCK).all(|x| (x - 0.3).abs() < 0.00001));
        ACTIVE.store(2, SeqCst);
        assert!(check(epoch).is_ok());
        assert!(a.by_ref().take(BLOCK).all(|x| x == 0.0));
        assert!(b.by_ref().take(BLOCK).all(|x| (x - 0.6).abs() < 0.00001));
        ACTIVE.store(0, SeqCst);
        INTERRUPT.fetch_add(1, SeqCst);
        assert!(ticket().is_err());
        ACTIVE.store(3, SeqCst);
        assert!(check(epoch).is_err());
        ACTIVE.store(0, SeqCst);
    }

    #[test]
    #[ignore = "requires physical output devices; uses silent audio only"]
    fn silent_device_switch() {
        let _lock = TEST_LOCK.lock();
        let mut route = Route {
            choice: None,
            live: None,
        };
        let ids: Vec<_> = enumerate()
            .unwrap()
            .into_iter()
            .map(|(d, _)| d.id)
            .collect();
        println!("available endpoints: {}", ids.len());
        switch(&mut route, None, enumerate().unwrap(), None).unwrap();
        let h = AUDIO_HANDLER.as_ref().unwrap();
        for player in [&h.controller, &h.bgm_controller] {
            let p = player.lock();
            p.append(rodio::buffer::SamplesBuffer::new(
                CHANNELS.try_into().unwrap(),
                RATE.try_into().unwrap(),
                vec![0f32; RATE as usize * 60],
            ));
            p.play();
        }
        for id in ids.iter().take(3).cycle().take(6) {
            let before = h.controller.lock().get_pos();
            let bgm_before = h.bgm_controller.lock().get_pos();
            switch(&mut route, Some(id), enumerate().unwrap(), None).unwrap();
            std::thread::sleep(Duration::from_millis(200));
            assert!(h.controller.lock().get_pos() > before);
            assert!(h.bgm_controller.lock().get_pos() > bgm_before);
            let active = route.state().active.unwrap();
            println!("active {}Hz {}ch", active.sample_rate, active.channels);
            assert_eq!(&active.id, id);
        }
        h.controller.lock().pause();
        switch(&mut route, None, enumerate().unwrap(), None).unwrap();
        assert!(h.controller.lock().is_paused());
        let previous = ACTIVE.load(SeqCst);
        assert!(switch(&mut route, Some("missing"), enumerate().unwrap(), None).is_err());
        assert_eq!(ACTIVE.load(SeqCst), previous);
        h.controller.lock().play();
        let epoch = ticket().unwrap();
        disconnect(&mut route);
        assert!(ticket().is_err());
        assert!(h.controller.lock().is_paused() && h.bgm_controller.lock().is_paused());
        switch(&mut route, None, enumerate().unwrap(), None).unwrap();
        assert!(check(epoch).is_err());
        assert!(h.controller.lock().is_paused() && h.bgm_controller.lock().is_paused());
        ACTIVE.store(0, SeqCst);
    }
}
