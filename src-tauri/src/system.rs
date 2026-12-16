//! Live system usage for the notch's System panel.
//!
//! Everything here samples on demand: the frontend polls only while the panel
//! is open. CPU and GPU come from PDH counters; memory, disk and network come
//! from the Win32 calls the status widgets already use. No hardware-monitor
//! driver or new dependency is involved.

use serde::Serialize;
use std::sync::{Mutex, OnceLock};

#[derive(Clone, Serialize, Default, Debug)]
pub struct SystemSnapshot {
    pub cpu_percent: u32,
    pub cpu_cores: u32,
    pub memory_used_bytes: u64,
    pub memory_total_bytes: u64,
    pub disk_free_bytes: u64,
    pub disk_total_bytes: u64,
    pub net_down_bps: u64,
    pub net_up_bps: u64,
    /// The busiest GPU engine, the way Task Manager reports overall GPU use.
    /// `None` when Windows exposes no GPU performance counters on this machine.
    pub gpu_percent: Option<u32>,
}

// PDH handles are raw pointers, so keep them as `usize` in the static. Only the
// System panel queries them, and they live for the process lifetime.
#[derive(Default)]
struct PdhCounters {
    query: usize,
    cpu_total: usize,
    gpu: usize,
}

static PDH: Mutex<Option<PdhCounters>> = Mutex::new(None);

fn windows_directory() -> &'static str {
    static DIRECTORY: OnceLock<String> = OnceLock::new();
    DIRECTORY.get_or_init(|| unsafe {
        use windows::Win32::System::SystemInformation::GetWindowsDirectoryW;
        let mut buffer = [0u16; 260];
        let length = GetWindowsDirectoryW(Some(&mut buffer));
        if length == 0 || length as usize >= buffer.len() {
            "C:\\Windows".to_string()
        } else {
            String::from_utf16_lossy(&buffer[..length as usize])
        }
    })
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

unsafe fn add_counter(query: usize, path: &str) -> usize {
    use windows::core::PCWSTR;
    use windows::Win32::System::Performance::{PdhAddEnglishCounterW, PDH_HCOUNTER, PDH_HQUERY};

    let path = wide(path);
    let mut counter = PDH_HCOUNTER::default();
    if PdhAddEnglishCounterW(
        PDH_HQUERY(query as *mut _),
        PCWSTR(path.as_ptr()),
        0,
        &mut counter,
    ) == 0
    {
        counter.0 as usize
    } else {
        0
    }
}

unsafe fn open_pdh() -> PdhCounters {
    use windows::core::PCWSTR;
    use windows::Win32::System::Performance::{PdhOpenQueryW, PDH_HQUERY};

    let mut query = PDH_HQUERY::default();
    if PdhOpenQueryW(PCWSTR::null(), 0, &mut query) != 0 {
        return PdhCounters::default();
    }
    let query = query.0 as usize;

    let mut cpu_total = add_counter(query, r"\Processor Information(_Total)\% Processor Utility");
    if cpu_total == 0 {
        // Older builds only expose the classic processor object.
        cpu_total = add_counter(query, r"\Processor(_Total)\% Processor Time");
    }

    PdhCounters {
        query,
        cpu_total,
        gpu: add_counter(query, r"\GPU Engine(*)\Utilization Percentage"),
    }
}

unsafe fn read_scalar(handle: usize) -> Option<f64> {
    use windows::Win32::System::Performance::{
        PdhGetFormattedCounterValue, PDH_FMT_COUNTERVALUE, PDH_FMT_DOUBLE, PDH_HCOUNTER,
    };

    if handle == 0 {
        return None;
    }
    let mut value = PDH_FMT_COUNTERVALUE::default();
    if PdhGetFormattedCounterValue(
        PDH_HCOUNTER(handle as *mut _),
        PDH_FMT_DOUBLE,
        None,
        &mut value,
    ) != 0
    {
        return None;
    }
    if value.CStatus != 0 && value.CStatus != 1 {
        return None;
    }
    let value = unsafe { value.Anonymous.doubleValue };
    value.is_finite().then_some(value.max(0.0))
}

unsafe fn read_array(handle: usize) -> Vec<(String, f64)> {
    use windows::Win32::System::Performance::{
        PdhGetFormattedCounterArrayW, PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE, PDH_HCOUNTER,
        PDH_MORE_DATA,
    };

    if handle == 0 {
        return Vec::new();
    }

    let mut size = 0u32;
    let mut count = 0u32;
    let status = PdhGetFormattedCounterArrayW(
        PDH_HCOUNTER(handle as *mut _),
        PDH_FMT_DOUBLE,
        &mut size,
        &mut count,
        None,
    );
    if status != PDH_MORE_DATA || size == 0 {
        return Vec::new();
    }

    let item_size = std::mem::size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>();
    let capacity = (size as usize).div_ceil(item_size);
    let mut buffer = vec![PDH_FMT_COUNTERVALUE_ITEM_W::default(); capacity];
    let status = PdhGetFormattedCounterArrayW(
        PDH_HCOUNTER(handle as *mut _),
        PDH_FMT_DOUBLE,
        &mut size,
        &mut count,
        Some(buffer.as_mut_ptr()),
    );
    if status != 0 || count as usize > capacity {
        return Vec::new();
    }

    let items = unsafe { std::slice::from_raw_parts(buffer.as_ptr(), count as usize) };
    items
        .iter()
        .filter_map(|item| {
            let name = unsafe { item.szName.to_string() }.ok()?;
            if item.FmtValue.CStatus != 0 && item.FmtValue.CStatus != 1 {
                return None;
            }
            let value = unsafe { item.FmtValue.Anonymous.doubleValue };
            value.is_finite().then_some((name, value.max(0.0)))
        })
        .collect()
}

fn fallback_cpu_percent() -> u32 {
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::Threading::GetSystemTimes;

    static LAST: Mutex<Option<(u64, u64, u64)>> = Mutex::new(None);

    let mut idle = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    unsafe {
        if GetSystemTimes(Some(&mut idle), Some(&mut kernel), Some(&mut user)).is_err() {
            return 0;
        }
    }
    let ticks = |time: FILETIME| ((time.dwHighDateTime as u64) << 32) | time.dwLowDateTime as u64;
    let current = (ticks(idle), ticks(kernel), ticks(user));
    let mut last = match LAST.lock() {
        Ok(last) => last,
        Err(_) => return 0,
    };
    let Some((idle, kernel, user)) = *last else {
        *last = Some(current);
        return 0;
    };
    *last = Some(current);

    let idle = current.0.saturating_sub(idle);
    let total = current
        .1
        .saturating_sub(kernel)
        .saturating_add(current.2.saturating_sub(user));
    if total == 0 {
        return 0;
    }
    (((total.saturating_sub(idle)) * 100) / total).min(100) as u32
}

fn round_percent(value: f64) -> u32 {
    value.round().clamp(0.0, 100.0) as u32
}

fn sample_metrics() -> SystemSnapshot {
    use windows::Win32::System::Performance::{PdhCollectQueryData, PDH_HQUERY};
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    let mut snapshot = SystemSnapshot::default();

    let (cpu_total, gpu) = {
        let mut guard = match PDH.lock() {
            Ok(guard) => guard,
            Err(_) => return snapshot,
        };
        if guard.is_none() {
            *guard = Some(unsafe { open_pdh() });
        }
        let counters = guard.as_ref().expect("PDH counters were just initialized");
        if counters.query == 0
            || unsafe { PdhCollectQueryData(PDH_HQUERY(counters.query as *mut _)) } != 0
        {
            (None, None)
        } else {
            let cpu_total = unsafe { read_scalar(counters.cpu_total) };
            let gpu = if counters.gpu == 0 {
                None
            } else {
                let busiest = unsafe { read_array(counters.gpu) }
                    .into_iter()
                    .filter(|(name, _)| !name.ends_with("_Total"))
                    .map(|(_, value)| value)
                    .fold(0.0, f64::max);
                Some(round_percent(busiest))
            };
            (cpu_total, gpu)
        }
    };

    snapshot.cpu_percent = cpu_total
        .map(round_percent)
        .unwrap_or_else(fallback_cpu_percent);
    snapshot.cpu_cores = std::thread::available_parallelism()
        .map(|count| count.get() as u32)
        .unwrap_or(1);
    snapshot.gpu_percent = gpu;

    let mut memory = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    if unsafe { GlobalMemoryStatusEx(&mut memory) }.is_ok() {
        snapshot.memory_total_bytes = memory.ullTotalPhys;
        let available = memory.ullAvailPhys.min(memory.ullTotalPhys);
        snapshot.memory_used_bytes = memory.ullTotalPhys.saturating_sub(available);
    }

    let windows = windows_directory();
    let root = format!("{}\\", windows.chars().take(2).collect::<String>());
    let root = wide(&root);
    let mut free = 0u64;
    let mut total = 0u64;
    unsafe {
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
        if GetDiskFreeSpaceExW(
            PCWSTR(root.as_ptr()),
            Some(&mut free),
            Some(&mut total),
            None,
        )
        .is_ok()
        {
            snapshot.disk_free_bytes = free;
            snapshot.disk_total_bytes = total;
        }
    }

    if let Ok((up, down)) = crate::commands::get_network_speed() {
        snapshot.net_up_bps = up;
        snapshot.net_down_bps = down;
    }
    snapshot
}

#[tauri::command]
pub async fn get_system_snapshot() -> Result<SystemSnapshot, String> {
    tauri::async_runtime::spawn_blocking(sample_metrics)
        .await
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn samples_system_usage() {
        let _ = sample_metrics();
        std::thread::sleep(Duration::from_millis(250));
        let snapshot = sample_metrics();

        assert!(snapshot.memory_total_bytes > 0);
        assert!(snapshot.memory_used_bytes <= snapshot.memory_total_bytes);
        assert!(snapshot.disk_total_bytes > 0);
        assert!(snapshot.cpu_cores > 0);
        assert!(snapshot.cpu_percent <= 100);
        if let Some(gpu) = snapshot.gpu_percent {
            assert!(gpu <= 100);
        }
    }
}
