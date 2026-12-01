//! Lo que en Android hay que hacer desde Kotlin (`PasaloPlugin.kt`): tener
//! el `MulticastLock` para recibir los anuncios de la LAN y elegir archivos,
//! que llegan como `content://` y se copian a la caché para enviarlos; y el
//! micrófono y el modo de llamada para la voz.

use std::path::PathBuf;

use serde::Deserialize;
use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
use tauri::{Manager, Wry};

pub struct Android(PluginHandle<Wry>);

pub fn init() -> TauriPlugin<Wry> {
    Builder::new("pasalo")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.fresnohernandez99.pasalo", "PasaloPlugin")?;
            app.manage(Android(handle));
            Ok(())
        })
        .build()
}

#[derive(Deserialize)]
struct Picked {
    paths: Vec<PathBuf>,
}

#[derive(Deserialize)]
struct Granted {
    granted: bool,
}

#[derive(serde::Serialize)]
struct CallAudio {
    on: bool,
    speaker: bool,
}

impl Android {
    /// Pide el permiso del micrófono (si hace falta) y dice si está concedido.
    pub async fn request_audio(&self) -> bool {
        self.0.run_mobile_plugin_async::<Granted>("requestAudio", ()).await.is_ok_and(|g| g.granted)
    }

    /// Modo de llamada de Android: suena por el auricular (o el altavoz) y el
    /// sistema aplica su cancelación de eco.
    /// Sin capturas de pantalla mientras `on` (ver `secure` en PasaloPlugin.kt).
    pub async fn secure(&self, on: bool) {
        #[derive(serde::Serialize)]
        struct Args {
            on: bool,
        }
        let _ = self.0.run_mobile_plugin_async::<serde_json::Value>("secure", Args { on }).await;
    }

    pub fn call_audio(&self, on: bool, speaker: bool) {
        let _ = self.0.run_mobile_plugin::<serde_json::Value>("callAudio", CallAudio { on, speaker });
    }

    /// Servicio en primer plano (con su notificación) para que Android no
    /// mate el proceso: `media` 0 sin llamada, 1 de voz, 2 de vídeo.
    pub fn keep_alive(&self, on: bool, media: u8) {
        #[derive(serde::Serialize)]
        struct Args {
            on: bool,
            media: u8,
        }
        let _ = self.0.run_mobile_plugin::<serde_json::Value>("keepAlive", Args { on, media });
    }

    /// A mission is being travelled to or not (see `guidance` in PasaloPlugin.kt).
    pub fn guidance(&self, on: bool) {
        #[derive(serde::Serialize)]
        struct Args {
            on: bool,
        }
        let _ = self.0.run_mobile_plugin::<serde_json::Value>("guidance", Args { on });
    }

    /// Asks the launcher to add the missions widget; false if it cannot be asked.
    pub async fn pin_missions_widget(&self) -> bool {
        self.0.run_mobile_plugin_async::<Granted>("pinMissionsWidget", ()).await.is_ok_and(|g| g.granted)
    }

    /// Shows `state` on the home-screen widgets and returns how many there are.
    pub async fn missions_widget(&self, state: crate::settings::MissionsWidget) -> u32 {
        #[derive(Deserialize)]
        struct Widgets {
            widgets: u32,
        }
        self.0.run_mobile_plugin_async::<Widgets>("missionsWidget", state).await.map_or(0, |w| w.widgets)
    }

    /// Si hay permiso para la red local (Android 17+); con `ask`, lo pide o
    /// abre los ajustes de la app si ya se negó para siempre.
    pub fn local_network(&self, ask: bool) -> bool {
        #[derive(serde::Serialize)]
        struct Args {
            ask: bool,
        }
        self.0.run_mobile_plugin::<Granted>("localNetwork", Args { ask }).is_ok_and(|g| g.granted)
    }

    /// Abre `dir` en la app de archivos; si no se puede, las descargas.
    pub async fn open_folder(&self, dir: &std::path::Path) -> Result<bool, String> {
        #[derive(serde::Serialize)]
        struct Args {
            path: String,
        }
        let args = Args { path: dir.to_string_lossy().into_owned() };
        let opened: Granted = self.0.run_mobile_plugin_async("openFolder", args).await.map_err(|e| e.to_string())?;
        Ok(opened.granted)
    }

    pub async fn pick_files(&self) -> Result<Vec<PathBuf>, String> {
        let picked: Picked = self.0.run_mobile_plugin_async("pickFiles", ()).await.map_err(|e| e.to_string())?;
        Ok(picked.paths)
    }

    /// Llama a `method` del plugin; si falla, la app sigue sin la notificación.
    pub async fn plugin(&self, method: &str, args: impl serde::Serialize) {
        let _ = self.0.run_mobile_plugin_async::<serde_json::Value>(method, args).await;
    }

    /// Como `plugin`, pero con lo que devuelve.
    pub async fn call<T: serde::de::DeserializeOwned>(&self, method: &str, args: impl serde::Serialize) -> Option<T> {
        self.0.run_mobile_plugin_async(method, args).await.ok()
    }

    pub async fn take_notification(&self) -> crate::notify::Tapped {
        self.0.run_mobile_plugin_async("takeNotification", ()).await.unwrap_or_default()
    }

    /// Lo que llegó por «Compartir» desde otra app (ya copiado), si hay algo.
    pub async fn take_share(&self) -> Result<crate::files::Shared, String> {
        self.0.run_mobile_plugin_async("takeShare", ()).await.map_err(|e| e.to_string())
    }
}

/// El nombre del equipo en Android es siempre "localhost": mejor el modelo.
pub fn device_name() -> String {
    let prop = |name: &str| {
        let out = std::process::Command::new("getprop").arg(name).output().ok()?;
        let value = String::from_utf8_lossy(&out.stdout).trim().to_string();
        (!value.is_empty()).then_some(value)
    };
    match (prop("ro.product.manufacturer"), prop("ro.product.model")) {
        (Some(maker), Some(model)) if !model.to_lowercase().starts_with(&maker.to_lowercase()) => {
            format!("{maker} {model}")
        }
        (_, Some(model)) => model,
        _ => "Android".into(),
    }
}

/// The public folder received files go to, where the user finds them.
pub const PUBLIC_DIR: &str = "/storage/emulated/0/Download/Pasalo";

/// La carpeta pública `Download/Pasalo` se puede escribir sin permisos desde
/// Android 11; before that it needs the storage permission (see
/// `settings::storage_public`), and until it is granted files go to the app's folder.
pub fn receive_dir(preferred: PathBuf, fallback: PathBuf) -> PathBuf {
    let probe = preferred.join(".pasalo-probe");
    let writable = std::fs::create_dir_all(&preferred).is_ok() && std::fs::write(&probe, b"").is_ok();
    let _ = std::fs::remove_file(&probe);
    if writable { preferred } else { fallback }
}
