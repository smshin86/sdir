use super::{AppModel, Bridge, lifecycle};
use dioxus::desktop::{DesktopContext, WindowCloseBehaviour};
use dioxus::prelude::*;
use sdir::{settings::SettingsWriter, update};
use std::{sync::Arc, time::Duration};

enum State {
    Idle,
    Checking,
    Latest,
    Available(update::Release),
    Downloading,
    Ready(update::Prepared),
    Installing,
    Failed(&'static str),
}

impl State {
    fn busy(&self) -> bool {
        matches!(self, Self::Checking | Self::Downloading | Self::Installing)
    }
}

#[derive(Clone, Copy)]
struct Updater {
    state: Signal<State>,
    enabled: bool,
}

pub(super) fn provide(model: Signal<AppModel>, primary: bool) {
    let enabled = use_hook(move || primary && update::available());
    let state = use_signal(|| State::Idle);
    use_context_provider(|| Updater { state, enabled });
    use_future(move || async move {
        if !enabled {
            return;
        }
        tokio::time::sleep(Duration::from_secs(60)).await;
        loop {
            if model.peek().update_check_enabled
                && matches!(
                    *state.peek(),
                    State::Idle | State::Latest | State::Failed(_)
                )
            {
                check(state, false);
            }
            tokio::time::sleep(Duration::from_secs(24 * 3600)).await;
        }
    });
}

fn check(mut state: Signal<State>, manual: bool) {
    if state.peek().busy() {
        return;
    }
    state.set(State::Checking);
    spawn(async move {
        let next = match tokio::task::spawn_blocking(update::check).await {
            Ok(Ok(Some(release))) => State::Available(release),
            Ok(Ok(None)) => State::Latest,
            Ok(Err(message)) if manual => State::Failed(message),
            Err(_) if manual => State::Failed("업데이트 확인에 실패했습니다."),
            _ => State::Idle,
        };
        state.set(next);
    });
}

fn download(mut state: Signal<State>) {
    let release = match &*state.peek() {
        State::Available(release) => release.clone(),
        _ => return,
    };
    state.set(State::Downloading);
    spawn(async move {
        state.set(
            match tokio::task::spawn_blocking(move || update::download(release)).await {
                Ok(Ok(prepared)) => State::Ready(prepared),
                Ok(Err(message)) => State::Failed(message),
                Err(_) => State::Failed("업데이트 다운로드에 실패했습니다."),
            },
        );
    });
}

fn install(
    mut model: Signal<AppModel>,
    mut state: Signal<State>,
    writer: &SettingsWriter,
    window: &DesktopContext,
    bridge: Arc<Bridge>,
) {
    if model.peek().job.is_some() || model.peek().closing {
        return;
    }
    let State::Ready(prepared) = std::mem::replace(&mut *state.write(), State::Installing) else {
        return;
    };
    let settings = {
        let mut model = model.write();
        if let Some(placement) = lifecycle::observe_placement(window, model.window.as_ref()) {
            model.window = Some(placement);
        }
        model.closing = true;
        model.save_due = None;
        model.settings()
    };
    let saved = writer.flush(settings);
    let window = window.clone();
    spawn(async move {
        let result = tokio::task::spawn_blocking(move || {
            if !matches!(saved.recv(), Ok(Ok(()))) {
                return Err("설정을 저장하지 못했습니다. 업데이트 설치를 중단했습니다.");
            }
            prepared.start()
        })
        .await;
        match result {
            Ok(Ok(())) => {
                bridge.search.cancel();
                window.set_close_behavior(WindowCloseBehaviour::WindowCloses);
                window.close();
            }
            failed => {
                model.write().closing = false;
                let message = failed
                    .ok()
                    .and_then(Result::err)
                    .unwrap_or("업데이트 설치를 시작하지 못했습니다.");
                state.set(State::Failed(message));
                lifecycle::show_window(&window);
            }
        }
    });
}

#[component]
pub(super) fn Notice(mut model: Signal<AppModel>) -> Element {
    let updater = use_context::<Updater>();
    if !updater.enabled || !matches!(*updater.state.read(), State::Available(_) | State::Ready(_)) {
        return rsx! {};
    }
    rsx! { button { class: "update-notice", title: "설정에서 업데이트 확인", onclick: move |_| {
        model.write().preferences_open = true;
    }, "새 버전" } }
}

#[component]
pub(super) fn Preferences(mut model: Signal<AppModel>) -> Element {
    let updater = use_context::<Updater>();
    let writer = use_context::<Arc<SettingsWriter>>();
    let bridge = use_context::<Arc<Bridge>>();
    let window = dioxus::desktop::use_window();
    if !updater.enabled {
        return rsx! {};
    }
    let state = updater.state.read();
    let message = match &*state {
        State::Idle => format!("현재 버전 {}", env!("CARGO_PKG_VERSION")),
        State::Checking => "새 버전을 확인하는 중입니다…".into(),
        State::Latest => "최신 버전입니다.".into(),
        State::Available(release) => format!("SDIR {}을 설치할 수 있습니다.", release.version),
        State::Downloading => "설치 파일을 내려받아 검증하고 있습니다…".into(),
        State::Ready(prepared) => format!("SDIR {} 설치 준비가 끝났습니다.", prepared.version()),
        State::Installing => "설정을 저장하고 설치를 시작합니다…".into(),
        State::Failed(message) => (*message).into(),
    };
    let waiting_for_job = model.read().job.is_some();
    let show_check = matches!(*state, State::Idle | State::Latest | State::Failed(_));
    let can_download = matches!(*state, State::Available(_));
    let can_install = matches!(*state, State::Ready(_));
    rsx! {
        div { class: "preference-section",
            h3 { "업데이트" }
            label { class: "preference-option", span { "새 버전 자동 확인" }
                input { r#type: "checkbox", checked: model.read().update_check_enabled,
                    onchange: move |event: FormEvent| {
                        let mut state = model.write();
                        state.update_check_enabled = event.checked();
                        state.dirty();
                    } }
            }
            p { role: "status", "{message}" }
            if show_check { button { onclick: move |_| check(updater.state, true), "업데이트 확인" } }
            if can_download { button { class: "primary", onclick: move |_| download(updater.state), "업데이트 다운로드" } }
            if can_install {
                button { class: "primary", disabled: waiting_for_job,
                    onclick: move |_| install(model, updater.state, &writer, &window, bridge.clone()),
                    "설치하고 다시 시작"
                }
                if waiting_for_job { p { "파일 작업이 끝나면 업데이트할 수 있습니다." } }
            }
        }
    }
}
