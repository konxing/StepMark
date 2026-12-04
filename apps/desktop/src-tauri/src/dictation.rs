use std::sync::{
    mpsc::{self, Receiver, Sender},
    Mutex,
};
use tauri::{ipc::Channel, State};

#[derive(Default)]
pub struct Dictation(Mutex<Option<Sender<Signal>>>);

#[derive(serde::Serialize)]
#[serde(tag = "kind", content = "text", rename_all = "snake_case")]
pub enum DictationEvent {
    Ready,
    Interim(String),
    Final(String),
}

enum Signal {
    Stop { discard: bool },
    Speech(DictationEvent),
    Completed(i32),
}

#[tauri::command]
pub async fn start_dictation(
    state: State<'_, Dictation>,
    events: Channel<DictationEvent>,
) -> Result<(), String> {
    let (signals, receiver) = mpsc::channel();
    {
        let mut active = state.0.lock().map_err(|_| "无法启动语音输入")?;
        if active.is_some() {
            return Err("上一段语音还在结束，请稍候。".into());
        }
        *active = Some(signals.clone());
    }
    let result = tauri::async_runtime::spawn_blocking(move || listen(events, signals, receiver)).await;
    *state.0.lock().map_err(|_| "无法结束语音输入")? = None;
    result.map_err(|_| "Windows 语音识别已中断。")?
}

#[tauri::command]
pub fn stop_dictation(state: State<'_, Dictation>, discard: bool) -> Result<(), String> {
    if let Some(active) = state.0.lock().map_err(|_| "无法结束语音输入")?.as_ref() {
        let _ = active.send(Signal::Stop { discard });
    }
    Ok(())
}

#[cfg(not(windows))]
fn listen(_: Channel<DictationEvent>, _: Sender<Signal>, _: Receiver<Signal>) -> Result<(), String> {
    Err("当前系统不支持 StepMark 桌面语音识别。".into())
}

#[cfg(windows)]
fn listen(
    events: Channel<DictationEvent>,
    signals: Sender<Signal>,
    receiver: Receiver<Signal>,
) -> Result<(), String> {
    use std::time::{Duration, Instant};
    use windows::{
        core::HSTRING,
        Foundation::TypedEventHandler,
        Globalization::Language,
        Media::SpeechRecognition::{
            SpeechContinuousRecognitionCompletedEventArgs, SpeechContinuousRecognitionResultGeneratedEventArgs,
            SpeechContinuousRecognitionSession, SpeechRecognitionHypothesisGeneratedEventArgs,
            SpeechRecognitionResultStatus, SpeechRecognitionScenario, SpeechRecognitionTopicConstraint,
            SpeechRecognizer,
        },
        Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED},
    };

    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            // This guard stays on the blocking thread that initialized the apartment.
            unsafe { RoUninitialize() };
        }
    }
    struct Microphone(SpeechRecognizer);
    impl Drop for Microphone {
        fn drop(&mut self) { let _ = self.0.Close(); }
    }
    fn message(error: windows::core::Error) -> String {
        match error.code().0 as u32 {
            0x80070005 => "请在 Windows 隐私设置中允许桌面应用使用麦克风。",
            0x80045509 => "请在 Windows 隐私设置中开启联机语音识别。",
            _ => "Windows 语音识别不可用。可检查麦克风和中文语音包，或按 Win + H 听写。",
        }.into()
    }
    fn recognizer_text(text: HSTRING) -> String {
        let units: &[u16] = &text;
        let end = units.len().min(600);
        let truncated_pair = end < units.len() && (0xd800..=0xdbff).contains(&units[end - 1]);
        String::from_utf16_lossy(&units[..end - usize::from(truncated_pair)])
    }

    // WinRT setup and waits run off the UI thread. The session owns its event handlers.
    unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(message)?;
    let _apartment = Apartment;
    let language = Language::CreateLanguage(&HSTRING::from("zh-CN")).map_err(message)?;
    let microphone = Microphone(SpeechRecognizer::Create(&language).map_err(message)?);
    let recognizer = &microphone.0;
    let constraint = SpeechRecognitionTopicConstraint::Create(
        SpeechRecognitionScenario::Dictation, &HSTRING::new(),
    ).map_err(message)?;
    recognizer.Constraints().and_then(|constraints| constraints.Append(&constraint)).map_err(message)?;
    let compiled = recognizer.CompileConstraintsAsync().and_then(|op| op.join()).map_err(message)?;
    if compiled.Status().map_err(message)? != SpeechRecognitionResultStatus::Success {
        return Err("Windows 中文听写不可用，请检查中文语音包和联机语音设置。".into());
    }
    let session = recognizer.ContinuousRecognitionSession().map_err(message)?;
    let interim = signals.clone();
    recognizer.HypothesisGenerated(&TypedEventHandler::<SpeechRecognizer, SpeechRecognitionHypothesisGeneratedEventArgs>::new(
        move |_, args| {
            if let Some(args) = args.as_ref() {
                let text = recognizer_text(args.Hypothesis()?.Text()?);
                let _ = interim.send(Signal::Speech(DictationEvent::Interim(text)));
            }
            Ok(())
        },
    )).map_err(message)?;
    let final_result = signals.clone();
    session.ResultGenerated(&TypedEventHandler::<SpeechContinuousRecognitionSession, SpeechContinuousRecognitionResultGeneratedEventArgs>::new(
        move |_, args| {
            if let Some(args) = args.as_ref() {
                let result = args.Result()?;
                if result.Status()? == SpeechRecognitionResultStatus::Success {
                    let _ = final_result.send(Signal::Speech(DictationEvent::Final(recognizer_text(result.Text()?))));
                }
            }
            Ok(())
        },
    )).map_err(message)?;
    session.Completed(&TypedEventHandler::<SpeechContinuousRecognitionSession, SpeechContinuousRecognitionCompletedEventArgs>::new(
        move |_, args| {
            if let Some(args) = args.as_ref() {
                let _ = signals.send(Signal::Completed(args.Status()?.0));
            }
            Ok(())
        },
    )).map_err(message)?;

    if let Ok(Signal::Stop { .. }) = receiver.try_recv() { return Ok(()); }
    session.StartAsync().and_then(|op| op.join()).map_err(message)?;
    if events.send(DictationEvent::Ready).is_err() { return Ok(()); }
    let deadline = Instant::now() + Duration::from_secs(120);
    loop {
        match receiver.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(Signal::Speech(update)) => {
                if events.send(update).is_err() { break; }
            }
            Ok(Signal::Completed(status)) => {
                match SpeechRecognitionResultStatus(status) {
                    SpeechRecognitionResultStatus::Success | SpeechRecognitionResultStatus::TimeoutExceeded
                    | SpeechRecognitionResultStatus::UserCanceled => return Ok(()),
                    SpeechRecognitionResultStatus::MicrophoneUnavailable => return Err("Windows 找不到可用的麦克风。".into()),
                    _ => return Err("Windows 语音识别已中断，已转写的文字仍在输入框里。".into()),
                }
            }
            Ok(Signal::Stop { discard: true }) => {
                let _ = session.CancelAsync().and_then(|op| op.join());
                return Ok(());
            }
            Ok(Signal::Stop { discard: false }) | Err(_) => {
                session.StopAsync().and_then(|op| op.join()).map_err(message)?;
                for pending in receiver.try_iter() {
                    if let Signal::Speech(update) = pending { let _ = events.send(update); }
                }
                return Ok(());
            }
        }
    }
    Ok(())
}
