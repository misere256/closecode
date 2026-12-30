//! Screenshots with every application the user didn't approve blacked out.

use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use serde_json::{Value, json};
use windows::Win32::Foundation::{COLORREF, LPARAM, RECT};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::Graphics::Imaging::*;
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, CoCreateInstance, STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_SWITCHDESKTOP, OpenInputDesktop,
};
use windows::Win32::UI::Shell::SHCreateMemStream;
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, IsZoomed, MONITORINFOF_PRIMARY,
};
use windows::core::BOOL;

use crate::apps::{self, Access, Grants};
use crate::requests::Outcome;

/// Large enough to read an interface and small enough that no provider shrinks it, which would shift every click.
const LONG_EDGE: f64 = 1440.0;
const PIXELS: f64 = 1_300_000.0;
/// The see-through edge of a window, in pixels, where what lies behind it shows. Maximized windows have none.
const EDGE: i32 = 6;
/// How much a zoom enlarges a small area.
const ZOOM: f64 = 3.0;

/// Where the latest screenshot was taken, to turn its coordinates into the screen's.
pub struct View {
    area: RECT,
    scale: f64,
}

impl View {
    pub fn to_screen(&self, x: f64, y: f64) -> Outcome<(i32, i32)> {
        let (width, height) = (
            f64::from(width(&self.area)) * self.scale,
            f64::from(height(&self.area)) * self.scale,
        );
        if !(0.0..=width).contains(&x) || !(0.0..=height).contains(&y) {
            return Err(format!(
                "({x}, {y}) is outside the screenshot, which is {width:.0}x{height:.0}."
            ));
        }
        // The middle of the pixel the model named, kept on this screen.
        let place = |value: f64, start: i32, end: i32| {
            (f64::from(start) + (value + 0.5) / self.scale)
                .floor()
                .min(f64::from(end - 1)) as i32
        };
        Ok((
            place(x, self.area.left, self.area.right),
            place(y, self.area.top, self.area.bottom),
        ))
    }
}

fn width(area: &RECT) -> i32 {
    area.right - area.left
}

fn height(area: &RECT) -> i32 {
    area.bottom - area.top
}

/// Fails on the lock screen and while Windows asks for an administrator, where the screen is not the user's desktop.
pub fn unlocked() -> Outcome<()> {
    match unsafe { OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_SWITCHDESKTOP) } {
        Ok(desktop) => {
            let _ = unsafe { CloseDesktop(desktop) };
            Ok(())
        }
        Err(_) => Err("The computer is locked or Windows is asking for an administrator's approval. Only the user can answer that: ask them, then try again.".into()),
    }
}

fn displays() -> Vec<(RECT, bool)> {
    unsafe extern "system" fn add(monitor: HMONITOR, _: HDC, _: *mut RECT, list: LPARAM) -> BOOL {
        let mut info = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if unsafe { GetMonitorInfoW(monitor, &raw mut info) }.as_bool() {
            let primary = info.dwFlags & MONITORINFOF_PRIMARY != 0;
            unsafe { &mut *(list.0 as *mut Vec<(RECT, bool)>) }.push((info.rcMonitor, primary));
        }
        BOOL::from(true)
    }
    let mut list: Vec<(RECT, bool)> = Vec::new();
    let _ = unsafe { EnumDisplayMonitors(None, None, Some(add), LPARAM(&raw mut list as isize)) };
    // The primary screen is 1, then left to right.
    list.sort_by_key(|(area, primary)| (!primary, area.left, area.top));
    list
}

pub fn capture(grants: &Grants, display: Option<u64>) -> Outcome<(Value, View)> {
    let displays = displays();
    let front = unsafe { MonitorFromWindow(GetForegroundWindow(), MONITOR_DEFAULTTOPRIMARY) };
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    let _ = unsafe { GetMonitorInfoW(front, &raw mut info) };
    let index = match display {
        Some(number) => number.saturating_sub(1) as usize,
        None => displays
            .iter()
            .position(|(area, _)| *area == info.rcMonitor)
            .unwrap_or(0),
    };
    let Some((area, _)) = displays.get(index).copied() else {
        return Err(format!(
            "There is no display {}: this computer has {}.",
            index + 1,
            displays.len()
        ));
    };
    let (pixels, hidden) = pixels(grants, &area)?;
    let (mut shot, view) = picture(&pixels, area)?;
    shot["display"] = json!(index + 1);
    shot["displays"] = json!(displays.len());
    shot["hidden"] = json!(hidden);
    shot["front"] = json!(
        apps::of(unsafe { GetForegroundWindow() })
            .filter(|app| grants.of(&app.id) != Access::None)
            .map(|app| app.name)
    );
    Ok((shot, view))
}

/// The image of an area for the model, and what turns its coordinates into the screen's.
pub fn picture(pixels: &[u8], area: RECT) -> Outcome<(Value, View)> {
    let (full_width, full_height) = (f64::from(width(&area)), f64::from(height(&area)));
    let scale = (LONG_EDGE / full_width.max(full_height))
        .min((PIXELS / (full_width * full_height)).sqrt())
        .min(1.0);
    let size = (
        ((full_width * scale).round() as u32).max(1),
        ((full_height * scale).round() as u32).max(1),
    );
    let image = encode(pixels, width(&area) as u32, height(&area) as u32, size)?;
    Ok((
        json!({ "image": image, "width": size.0, "height": size.1 }),
        View { area, scale },
    ))
}

pub fn zoom(grants: &Grants, view: &View, region: [f64; 4]) -> Outcome<Value> {
    let area = part(view, region)?;
    let (pixels, _) = pixels(grants, &area)?;
    enlarged(&pixels, &area)
}

/// [`zoom`] in the pixels the view was made from.
pub fn crop(pixels: &[u8], view: &View, region: [f64; 4]) -> Outcome<Value> {
    let area = part(view, region)?;
    let row = width(&view.area) as usize * 4;
    let (left, right) = (
        (area.left - view.area.left) as usize * 4,
        (area.right - view.area.left) as usize * 4,
    );
    let cut: Vec<u8> = pixels
        .chunks_exact(row)
        .skip((area.top - view.area.top) as usize)
        .take(height(&area) as usize)
        .flat_map(|line| line[left..right].iter().copied())
        .collect();
    enlarged(&cut, &area)
}

fn part(view: &View, [x0, y0, x1, y1]: [f64; 4]) -> Outcome<RECT> {
    if x1 - x0 < 1.0 || y1 - y0 < 1.0 {
        return Err(
            "region needs [x0, y0, x1, y1], the top-left corner then the bottom-right one.".into(),
        );
    }
    let ((left, top), (right, bottom)) = (view.to_screen(x0, y0)?, view.to_screen(x1, y1)?);
    Ok(RECT {
        left,
        top,
        right: right.max(left + 1),
        bottom: bottom.max(top + 1),
    })
}

fn enlarged(pixels: &[u8], area: &RECT) -> Outcome<Value> {
    let (full_width, full_height) = (f64::from(width(area)), f64::from(height(area)));
    let scale = (LONG_EDGE / full_width.max(full_height))
        .min((PIXELS / (full_width * full_height)).sqrt())
        .min(ZOOM);
    let size = (
        ((full_width * scale) as u32).max(1),
        ((full_height * scale) as u32).max(1),
    );
    let image = encode(pixels, width(area) as u32, height(area) as u32, size)?;
    Ok(json!({ "image": image, "width": size.0, "height": size.1 }))
}

/// The pixels of an area, 32 bits each, and the applications blacked out of it. Windows can move while the screen is
/// copied, so the copy only counts when they were in the same place before and after.
fn pixels(grants: &Grants, area: &RECT) -> Outcome<(Vec<u8>, Vec<String>)> {
    for _ in 0..5 {
        let before = apps::windows();
        let copy = copy(grants, area, &before)?;
        if before == apps::windows() {
            return Ok(copy);
        }
        crate::requests::pause(60)?;
    }
    Err(
        "Windows kept moving on screen, so no safe screenshot could be taken. Wait and try again."
            .into(),
    )
}

fn copy(
    grants: &Grants,
    area: &RECT,
    windows: &[(windows::Win32::Foundation::HWND, RECT)],
) -> Outcome<(Vec<u8>, Vec<String>)> {
    let (w, h) = (width(area), height(area));
    let mut hidden: Vec<String> = Vec::new();
    unsafe {
        let screen = GetDC(None);
        let memory = CreateCompatibleDC(Some(screen));
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                // Negative: rows from the top.
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits = std::ptr::null_mut();
        let bitmap = CreateDIBSection(
            Some(memory),
            &raw const info,
            DIB_RGB_COLORS,
            &raw mut bits,
            None,
            0,
        )
        .map_err(|e| format!("cannot capture the screen: {e}"))?;
        let previous = SelectObject(memory, bitmap.into());
        let copied = BitBlt(
            memory,
            0,
            0,
            w,
            h,
            Some(screen),
            area.left,
            area.top,
            SRCCOPY | CAPTUREBLT,
        );

        // What no window in front covers, and what to black out, in the copy's coordinates.
        let left = CreateRectRgn(0, 0, w, h);
        let masked = CreateRectRgn(0, 0, 0, 0);
        for (window, place) in windows {
            let region = CreateRectRgn(
                place.left - area.left,
                place.top - area.top,
                place.right - area.left,
                place.bottom - area.top,
            );
            let shown = CreateRectRgn(0, 0, 0, 0);
            if CombineRgn(Some(shown), Some(left), Some(region), RGN_AND) != NULLREGION {
                let app = apps::of(*window);
                if app
                    .as_ref()
                    .is_none_or(|app| grants.of(&app.id) == Access::None)
                {
                    CombineRgn(Some(masked), Some(masked), Some(shown), RGN_OR);
                    let name =
                        app.map_or_else(|| "an unknown application".to_owned(), |app| app.name);
                    if !hidden.contains(&name) {
                        hidden.push(name);
                    }
                }
                CombineRgn(Some(left), Some(left), Some(region), RGN_DIFF);
                // What shows through the edge can belong to another application.
                if !IsZoomed(*window).as_bool() {
                    let inside = CreateRoundRectRgn(
                        place.left - area.left + EDGE / 3,
                        place.top - area.top + EDGE / 3,
                        place.right - area.left - EDGE / 3,
                        place.bottom - area.top - EDGE,
                        EDGE * 3,
                        EDGE * 3,
                    );
                    CombineRgn(Some(shown), Some(shown), Some(inside), RGN_DIFF);
                    CombineRgn(Some(masked), Some(masked), Some(shown), RGN_OR);
                    let _ = DeleteObject(inside.into());
                }
            }
            let _ = DeleteObject(region.into());
            let _ = DeleteObject(shown.into());
        }
        CombineRgn(Some(masked), Some(masked), Some(left), RGN_OR);
        let brush = CreateSolidBrush(COLORREF(0x0020_2020));
        let covered = FillRgn(memory, masked, brush);
        let _ = GdiFlush();
        let result = if copied.is_ok() && covered.as_bool() {
            Ok(std::slice::from_raw_parts(bits.cast::<u8>(), (w * h * 4) as usize).to_vec())
        } else {
            Err("Windows did not let the screen be captured.".to_owned())
        };
        for object in [brush.into(), masked.into(), left.into()] {
            let _ = DeleteObject(object);
        }
        SelectObject(memory, previous);
        let _ = DeleteObject(bitmap.into());
        let _ = DeleteDC(memory);
        ReleaseDC(None, screen);
        result.map(|pixels| (pixels, hidden))
    }
}

/// A PNG of the pixels at `size`, in base64.
fn encode(pixels: &[u8], w: u32, h: u32, size: (u32, u32)) -> Outcome<String> {
    let encode = || -> windows::core::Result<Vec<u8>> {
        unsafe {
            let factory: IWICImagingFactory =
                CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)?;
            let source = factory.CreateBitmapFromMemory(
                w,
                h,
                &GUID_WICPixelFormat32bppBGR,
                w * 4,
                pixels,
            )?;
            let scaler = factory.CreateBitmapScaler()?;
            scaler.Initialize(&source, size.0, size.1, WICBitmapInterpolationModeFant)?;
            let converter = factory.CreateFormatConverter()?;
            converter.Initialize(
                &scaler,
                &GUID_WICPixelFormat24bppBGR,
                WICBitmapDitherTypeNone,
                None,
                0.0,
                WICBitmapPaletteTypeCustom,
            )?;
            let stream = SHCreateMemStream(None).ok_or_else(windows::core::Error::from_thread)?;
            let encoder = factory.CreateEncoder(&GUID_ContainerFormatPng, std::ptr::null())?;
            encoder.Initialize(&stream, WICBitmapEncoderNoCache)?;
            let mut frame = None;
            encoder.CreateNewFrame(&raw mut frame, std::ptr::null_mut())?;
            let frame = frame.ok_or_else(windows::core::Error::from_thread)?;
            frame.Initialize(None)?;
            frame.SetSize(size.0, size.1)?;
            let mut format = GUID_WICPixelFormat24bppBGR;
            frame.SetPixelFormat(&raw mut format)?;
            frame.WriteSource(&converter, std::ptr::null())?;
            frame.Commit()?;
            encoder.Commit()?;
            let mut stat = STATSTG::default();
            stream.Stat(&raw mut stat, STATFLAG_NONAME)?;
            stream.Seek(0, STREAM_SEEK_SET, None)?;
            let mut data = vec![0u8; stat.cbSize as usize];
            stream
                .Read(data.as_mut_ptr().cast(), data.len() as u32, None)
                .ok()?;
            Ok(data)
        }
    };
    encode()
        .map(|data| BASE64_STANDARD.encode(data))
        .map_err(|e| format!("cannot encode the screenshot: {e}"))
}
