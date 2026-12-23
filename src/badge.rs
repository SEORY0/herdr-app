//! The badge on the app's icon (the Dock on macOS), which mods set with
//! `setBadge`: only the app's own process can draw it. Other platforms keep
//! no badge for now; the call is accepted and does nothing there.
//! And on macOS the icon itself, for an app that was started outside its bundle.

use std::cell::RefCell;

thread_local! {
    static SHOWN: RefCell<Option<String>> = const { RefCell::new(None) };
}

/// Shows `text` on the app icon; `None` or blank clears it. Runs on the UI thread.
pub fn set(text: Option<&str>) {
    let text = text.map(str::trim).filter(|t| !t.is_empty()).map(str::to_owned);
    let changed = SHOWN.with_borrow_mut(|shown| {
        if *shown == text {
            return false;
        }
        shown.clone_from(&text);
        true
    });
    if changed {
        platform::set(text.as_deref());
    }
}

#[cfg(target_os = "macos")]
pub use platform::icon;

#[cfg(target_os = "macos")]
mod platform {
    use objc2::rc::Retained;
    use objc2::{AnyThread, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSImage};
    use objc2_foundation::{NSBundle, NSData, NSString};

    /// Started through the link in `~/.local/bin`, or from `target`, the app is in no
    /// bundle for macOS, and would have the Dock's picture for any command. A bundle
    /// keeps its own icon, which macOS draws with a light at its edge. Runs on the UI thread.
    pub fn icon() {
        let Some(mtm) = MainThreadMarker::new() else { return };
        if NSBundle::mainBundle().bundleIdentifier().is_some() {
            return;
        }
        if let Some(picture) = picture() {
            // SAFETY: only `None` might not be allowed.
            unsafe { NSApplication::sharedApplication(mtm).setApplicationIconImage(Some(&picture)) };
        }
    }

    pub fn picture() -> Option<Retained<NSImage>> {
        NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(crate::setup::ICON))
    }

    pub fn set(text: Option<&str>) {
        let Some(mtm) = MainThreadMarker::new() else {
            tracing::warn!("setBadge off the main thread");
            return;
        };
        let tile = NSApplication::sharedApplication(mtm).dockTile();
        tile.setBadgeLabel(text.map(NSString::from_str).as_deref());
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    pub fn set(_text: Option<&str>) {}
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    /// One that macOS cannot read would leave the picture of any command.
    #[test]
    fn macos_reads_the_icon() {
        let size = super::platform::picture().expect("a picture").size();
        assert_eq!((size.width, size.height), (1024.0, 1024.0));
    }
}
