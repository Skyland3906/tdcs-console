/**
 * 本地持久化管理：电子处方预设、历史使用记录、设备与协议设置
 */

import { DEFAULT_PROTOCOL_OPTIONS, DOWNLINK_DEVICE_ID } from './protocol.js';

const KEYS = {
  PRESETS: 'tdcs_mbm_presets_v1',
  HISTORY: 'tdcs_mbm_history_v1',
  SETTINGS: 'tdcs_mbm_settings_v1',
};

export const DEFAULT_PRESETS = [
  {
    id: 'preset-gentle',
    name: '温和适应（示例）',
    deviceId: DOWNLINK_DEVICE_ID.TDCS,
    currentUa: 500,
    durationSec: 1200, // 20 分钟
    note: '低电流适应档，请结合说明书与医嘱调整',
  },
  {
    id: 'preset-standard',
    name: '常规方案（示例）',
    deviceId: DOWNLINK_DEVICE_ID.TDCS,
    currentUa: 1000,
    durationSec: 1200, // 20 分钟
    note: '1.0 mA / 20 分钟标准参考档',
  },
  {
    id: 'preset-focus',
    name: '加强方案（示例）',
    deviceId: DOWNLINK_DEVICE_ID.TDCS,
    currentUa: 1200,
    durationSec: 1200, // 20 分钟
    note: '接近 MBM-IV101 上限 (1300 μA)，注意电极湿润度',
  },
];

export const DEFAULT_SETTINGS = {
  ...DEFAULT_PROTOCOL_OPTIONS,
  customServiceUuidsText: '',
  namePrefix: '',
  preferredTxUuid: '',
  preferredRxUuid: '',
  lastNativeDeviceId: '',
  lastNativeDeviceName: '',
  writeMode: 'auto', // 'auto' | 'withoutResponse' | 'withResponse'
  confirmBeforeSend: true,
  allowOtherModes: false, // 默认锁定 tDCS (ID=1) 防止误切 TACS/CES
  highImpedanceSound: true,
  keepScreenAwake: true,  // 连接/运行时保持手机屏幕常亮，防止锁屏断连蓝牙
};

function safeRead(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function safeWrite(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 忽略无痕模式或配额不足异常
  }
}

export function loadPresets() {
  const list = safeRead(KEYS.PRESETS, null);
  if (!Array.isArray(list) || list.length === 0) {
    return DEFAULT_PRESETS.map((p) => ({ ...p }));
  }
  return list;
}

export function savePresets(presets) {
  safeWrite(KEYS.PRESETS, presets);
}

export function loadHistory() {
  const list = safeRead(KEYS.HISTORY, []);
  return Array.isArray(list) ? list : [];
}

export function saveHistory(history) {
  safeWrite(KEYS.HISTORY, history.slice(0, 500));
}

export function addHistoryRecord(record) {
  const list = loadHistory();
  list.unshift({
    id: `rec-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    ...record,
  });
  saveHistory(list);
  return list;
}

export function deleteHistoryRecord(id) {
  const list = loadHistory().filter((r) => r.id !== id);
  saveHistory(list);
  return list;
}

export function clearHistory() {
  saveHistory([]);
  return [];
}

export function loadSettings() {
  const saved = safeRead(KEYS.SETTINGS, {});
  return { ...DEFAULT_SETTINGS, ...saved };
}

export function saveSettings(settings) {
  safeWrite(KEYS.SETTINGS, { ...DEFAULT_SETTINGS, ...settings });
}

/**
 * 导出历史记录为带 UTF-8 BOM 的 CSV（Excel 打开中文不乱码）
 */
export function exportHistoryToCsv(records) {
  const headers = [
    '开始时间',
    '结束时间',
    '模式',
    '设定电流(μA)',
    '实测均值电流(μA)',
    '实测峰值电流(μA)',
    '平均阻抗(kΩ)',
    '最高阻抗(kΩ)',
    '设定时长(秒)',
    '实际运行(秒)',
    '设备号',
    '连接方式',
    '备注',
  ];

  const escapeCsv = (val) => {
    const s = val === null || val === undefined ? '' : String(val);
    if (/[",\n\r]/.test(s)) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };

  const rows = records.map((r) => [
    r.startedAt ? new Date(r.startedAt).toLocaleString('zh-CN') : '',
    r.endedAt ? new Date(r.endedAt).toLocaleString('zh-CN') : '',
    r.modeLabel || 'tDCS',
    r.targetCurrentUa ?? '',
    r.avgCurrentUa ?? '',
    r.maxCurrentUa ?? '',
    r.avgImpedanceKohm ?? '',
    r.maxImpedanceKohm ?? '',
    r.targetDurationSec ?? '',
    r.actualDurationSec ?? '',
    r.deviceSerial || '',
    r.isSimulated ? '仿真演示' : '真实设备',
    r.note || '',
  ]);

  const csvBody = [headers, ...rows].map((row) => row.map(escapeCsv).join(',')).join('\r\n');
  return `\uFEFF${csvBody}`;
}
