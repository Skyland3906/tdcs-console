/**
 * 爱君仪 MBM-IV101 经颅直流电刺激仪 (tDCS 家用版) BLE 通信协议引擎
 *
 * 依据《蓝牙通信_II版.doc》《蓝牙通信协议说明.md》及 MBM-IV101 出厂检验报告：
 * - 单通道 tDCS：下行 ID=1，上行 mType=54，wave=1
 * - 电流范围：100 ~ 1300 μA，步进 1 μA（最大输出电流 1300 μA ± 5 μA）
 * - 处方时长：60 ~ 3600 秒
 * - 阻抗检测范围：5 ~ 40 kΩ ± 10%（未插电极线时设备上报 99）
 * - 下行 BLE 分包：每包严格不超过 20 字节（UTF-8）
 */

export const DEVICE_SPEC = Object.freeze({
  model: 'MBM-IV101',
  brand: '爱君仪 (华恒京兴)',
  minCurrentUa: 100,
  maxCurrentUa: 1300,
  currentStepUa: 1,
  minDurationSec: 60,
  maxDurationSec: 3600,
  maxOutputVoltageV: 25,
  impedanceMinKohm: 5,
  impedanceMaxKohm: 40,
  impedanceOpenCircuit: 99,
  maxBlePacketBytes: 20,
});

/** 下行控制码（第 2 位）—— 出于安全考虑刻意不包含 6 (OTA 升级) */
export const DOWNLINK_CMD = Object.freeze({
  NORMAL: 1,       // 0,1 普通处方
  AUTO_START: 2,   // 0,2 自动启动
  STOP: 3,         // 0,3 停止
  MODIFY: 4,       // 0,4 修改
  IMPEDANCE: 5,    // 0,5 阻抗检测
});

export const DOWNLINK_CMD_LABELS = Object.freeze({
  1: '普通下发 (0,1)',
  2: '自动启动 (0,2)',
  3: '停止刺激 (0,3)',
  4: '修改参数 (0,4)',
  5: '阻抗检测 (0,5)',
});

/** 下行设备类型 ID（第 3 位） */
export const DOWNLINK_DEVICE_ID = Object.freeze({
  TDCS: 1,
  TACS: 3,
  CES: 4,
});

export const DOWNLINK_DEVICE_LABELS = Object.freeze({
  1: 'tDCS (直流)',
  3: 'tACS (交流)',
  4: 'CES',
});

/** 上行设备模式 mType（第 3 位，注意与下行 ID 编码不同） */
export const UPLINK_TYPE_MAP = Object.freeze({
  54: { code: 54, key: 'TDCS', label: 'tDCS (直流)' },
  55: { code: 55, key: 'CES', label: 'CES' },
  56: { code: 56, key: 'TACS', label: 'tACS (交流)' },
});

/** 上行运行状态（第 5 位） */
export const RUN_STATE_MAP = Object.freeze({
  0: { code: 0, key: 'idle', label: '空闲待机', severity: 'neutral' },
  1: { code: 1, key: 'running', label: '刺激运行中', severity: 'active' },
  2: { code: 2, key: 'resumed', label: '用户按下继续', severity: 'info' },
  4: { code: 4, key: 'high_impedance', label: '阻抗过高提醒', severity: 'danger' },
});

/** 上行波形类型（第 8 位） */
export const WAVE_TYPE_MAP = Object.freeze({
  0: '其他',
  1: '直流 (DC)',
  3: '交流 (AC)',
  4: 'CES',
});

export const DEFAULT_PROTOCOL_OPTIONS = Object.freeze({
  terminator: 'literal',   // 'literal' => '/r/n', 'crlf' => '\r\n'
  padLength: 4,            // 4 => '0000' (与 ble_gui.py / 示例一致), 3 => '000'
  padTime: true,           // true => '14:31:02', false => '14:31:2'
  maxPacketBytes: 20,      // BLE 单包最大字节数
  packetDelayMs: 60,       // 分包间延时 (ms)
});

function padNumber(value, width) {
  const n = Math.max(0, Math.round(Number(value) || 0));
  return String(n).padStart(width, '0');
}

/**
 * 格式化日期与时间为协议要求的字符串
 * - 时间: HH:mm:ss 或 H:m:s
 * - 日期: MM/DD/YYYY
 */
export function formatProtocolDateTime(date = new Date(), padTime = true) {
  const d = date instanceof Date ? date : new Date(date);
  const hh = padTime ? String(d.getHours()).padStart(2, '0') : String(d.getHours());
  const mm = padTime ? String(d.getMinutes()).padStart(2, '0') : String(d.getMinutes());
  const ss = padTime ? String(d.getSeconds()).padStart(2, '0') : String(d.getSeconds());

  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const year = String(d.getFullYear());

  return {
    timeStr: `${hh}:${mm}:${ss}`,
    dateStr: `${month}/${day}/${year}`,
  };
}

/**
 * 校验并限幅处方参数（严格遵守 MBM-IV101 出厂指标）
 */
export function validatePrescription(params = {}) {
  const errors = [];
  const warnings = [];

  const cmd = Number(params.cmd ?? DOWNLINK_CMD.NORMAL);
  if (![1, 2, 3, 4, 5].includes(cmd)) {
    errors.push(`不支持或已禁用的控制码: ${params.cmd}`);
  }

  const deviceId = Number(params.deviceId ?? DOWNLINK_DEVICE_ID.TDCS);
  if (![1, 3, 4].includes(deviceId)) {
    errors.push(`无效设备类型 ID: ${params.deviceId}`);
  }

  const rawCurrent = Number(params.currentUa);
  if (!Number.isFinite(rawCurrent)) {
    errors.push('请输入有效的电流值 (μA)');
  }
  const currentUa = Number.isFinite(rawCurrent)
    ? Math.round(rawCurrent)
    : DEVICE_SPEC.minCurrentUa;

  if (Number.isFinite(rawCurrent)) {
    if (currentUa < DEVICE_SPEC.minCurrentUa || currentUa > DEVICE_SPEC.maxCurrentUa) {
      errors.push(
        `电流超出 MBM-IV101 允许范围 (${DEVICE_SPEC.minCurrentUa} ~ ${DEVICE_SPEC.maxCurrentUa} μA)`
      );
    }
    if (deviceId === DOWNLINK_DEVICE_ID.CES && currentUa > 500) {
      warnings.push('CES 模式文档建议电流不超过 500 μA，请确认设备支持');
    }
  }

  const rawDuration = Number(params.durationSec);
  if (!Number.isFinite(rawDuration)) {
    errors.push('请输入有效的处方时长 (秒)');
  }
  const durationSec = Number.isFinite(rawDuration)
    ? Math.round(rawDuration)
    : 1200;

  if (Number.isFinite(rawDuration)) {
    if (durationSec < DEVICE_SPEC.minDurationSec || durationSec > DEVICE_SPEC.maxDurationSec) {
      errors.push(
        `时长超出允许范围 (${DEVICE_SPEC.minDurationSec} ~ ${DEVICE_SPEC.maxDurationSec} 秒，即 1 ~ 60 分钟)`
      );
    }
  }

  const freq = Math.max(0, Math.min(9999, Math.round(Number(params.freq ?? 0) || 0)));
  const offset = Math.max(0, Math.min(9999, Math.round(Number(params.offset ?? 0) || 0)));

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    normalized: {
      cmd,
      deviceId,
      currentUa: Math.min(DEVICE_SPEC.maxCurrentUa, Math.max(DEVICE_SPEC.minCurrentUa, currentUa)),
      durationSec: Math.min(DEVICE_SPEC.maxDurationSec, Math.max(DEVICE_SPEC.minDurationSec, durationSec)),
      freq: deviceId === DOWNLINK_DEVICE_ID.TACS ? freq : 0,
      offset: deviceId === DOWNLINK_DEVICE_ID.TACS ? offset : 0,
    },
  };
}

/**
 * 组装下行处方 / 控制指令字符串
 * 示例: 0,1,1,1000,0000,0000,1200,14:31:02,12/24/2026,/r/n
 */
export function buildPrescriptionFrame(params, options = {}, now = new Date()) {
  const opts = { ...DEFAULT_PROTOCOL_OPTIONS, ...options };
  const validation = validatePrescription(params);
  if (!validation.valid) {
    throw new Error(validation.errors.join('；'));
  }

  const { cmd, deviceId, currentUa, durationSec, freq, offset } = validation.normalized;
  const padLen = opts.padLength === 3 ? 3 : 4;
  const freqStr = padNumber(freq, padLen);
  const offsetStr = padNumber(offset, padLen);
  const { timeStr, dateStr } = formatProtocolDateTime(now, opts.padTime !== false);
  const terminator = opts.terminator === 'crlf' ? '\r\n' : '/r/n';

  return `0,${cmd},${deviceId},${currentUa},${freqStr},${offsetStr},${durationSec},${timeStr},${dateStr},${terminator}`;
}

/**
 * 将 UTF-8 字符串按最大字节数安全分包（默认每包 <= 20 字节）
 * 返回数组: [{ index, text, bytes: Uint8Array, byteLength }]
 */
export function splitIntoBlePackets(text, maxBytes = DEVICE_SPEC.maxBlePacketBytes) {
  const limit = Math.max(1, Math.min(512, Number(maxBytes) || DEVICE_SPEC.maxBlePacketBytes));
  const encoder = new TextEncoder();
  const fullBytes = encoder.encode(text);
  const decoder = new TextDecoder('utf-8', { fatal: false });

  const packets = [];
  let offset = 0;
  let index = 1;

  while (offset < fullBytes.length) {
    let end = Math.min(offset + limit, fullBytes.length);
    // 避免切断多字节 UTF-8 字符（续字节格式为 10xxxxxx）
    if (end < fullBytes.length) {
      while (end > offset && (fullBytes[end] & 0xc0) === 0x80) {
        end -= 1;
      }
      if (end === offset) {
        end = Math.min(offset + limit, fullBytes.length);
      }
    }
    const slice = fullBytes.slice(offset, end);
    packets.push({
      index,
      text: decoder.decode(slice),
      bytes: slice,
      byteLength: slice.length,
    });
    offset = end;
    index += 1;
  }

  return packets;
}

/**
 * 阻抗状态分类（参考 MBM-IV101 指标: 5kΩ ~ 40kΩ，未插线为 99，空闲上报 0.0）
 */
export function classifyImpedance(kohm, runStateCode = null) {
  if (kohm === null || kohm === undefined || Number.isNaN(kohm)) {
    return { level: 'unknown', label: '待检测', detail: '尚未收到阻抗数据' };
  }
  if (runStateCode === 0 && kohm <= 0) {
    return { level: 'idle', label: '待机未测', detail: '刺激启动或执行阻抗检测后显示' };
  }
  if (kohm >= 99) {
    return { level: 'open', label: '未接电极 / 开路', detail: '上报 99 kΩ，请检查刺激线和电极片连接' };
  }
  if (kohm > DEVICE_SPEC.impedanceMaxKohm) {
    return { level: 'high', label: '阻抗过高', detail: `超过 ${DEVICE_SPEC.impedanceMaxKohm} kΩ，请润湿海绵/压紧电极` };
  }
  if (kohm > 25) {
    return { level: 'warn', label: '阻抗偏高', detail: '可用但建议适当改善接触以提升舒适度' };
  }
  if (kohm < DEVICE_SPEC.impedanceMinKohm) {
    return { level: 'good', label: '接触良好', detail: '低阻抗状态' };
  }
  return { level: 'good', label: '接触良好', detail: '处于 5~40 kΩ 正常检测范围' };
}

/**
 * 解析电压/电池字段 (mBat/vol)
 * 文档说明: 电池电压为负数 (如 -7.9)，运行输出电压为正数 (如 12000)，
 * 但文档示例中空闲/运行也出现过正数 7.91 / 7.81（可能是 2 节锂电约 7.4~8.4V）。
 */
export function parseVoltageField(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    return { raw, value: null, kind: 'unknown', display: '--' };
  }
  if (num < 0) {
    const absV = Math.abs(num);
    return {
      raw,
      value: num,
      batteryV: absV,
      kind: 'battery',
      display: `${absV.toFixed(2)} V (电池)`,
    };
  }
  if (num > 100) {
    // 若为 mV (例如 12000 mV = 12.0 V)
    return {
      raw,
      value: num,
      outputV: num / 1000,
      kind: 'output_mv',
      display: `${(num / 1000).toFixed(2)} V (输出)`,
    };
  }
  return {
    raw,
    value: num,
    batteryV: num,
    kind: 'voltage_v',
    display: `${num.toFixed(2)} V`,
  };
}

/**
 * 解析设备上行 CSV 报文
 *
 * 空闲短帧示例:
 *   0,71Wh,55,19010001,0,1,7.91,
 * 运行完整帧示例:
 *   0,71Wh,55,19010001,1,1,7.81,4,500,0,0,3.0,5.0,10:41:30,May 27 2020,V1.0,
 */
export function parseUplinkFrame(rawLine) {
  if (typeof rawLine !== 'string') return null;
  const cleaned = rawLine.replace(/\0/g, '').replace(/[\r\n]+/g, '').trim();
  if (!cleaned) return null;

  const parts = cleaned.split(',').map((s) => s.trim());
  // 去掉末尾空字段（因为报文最后常以逗号结尾）
  while (parts.length > 0 && parts[parts.length - 1] === '') {
    parts.pop();
  }

  // 最少需要 7 个字段（Tag ~ mBat/vol）
  if (parts.length < 7) {
    return null;
  }

  const tag = parts[0];
  const mID = parts[1];
  const mTypeCode = Number(parts[2]);
  const mNumber = parts[3];
  const runStateCode = Number(parts[4]);
  const runModeCode = Number(parts[5]);
  const voltage = parseVoltageField(parts[6]);

  // 基础合法性检查：Tag 应为 '0'，mType 与 runState 应为数字
  if (tag !== '0' || !Number.isFinite(mTypeCode) || !Number.isFinite(runStateCode)) {
    return null;
  }

  const isFullFrame = parts.length >= 13;
  const waveCode = isFullFrame ? Number(parts[7]) : null;
  const currentUa = isFullFrame && parts[8] !== '' ? Number(parts[8]) : null;
  const freq = isFullFrame && parts[9] !== '' ? Number(parts[9]) : null;
  const offset = isFullFrame && parts[10] !== '' ? Number(parts[10]) : null;
  const deviceElapsedSec = isFullFrame && parts[11] !== '' ? Number(parts[11]) : null;
  const impedanceKohm = isFullFrame && parts[12] !== '' ? Number(parts[12]) : null;
  const deviceTime = parts.length >= 14 ? parts[13] : null;
  const deviceDate = parts.length >= 15 ? parts[14] : null;
  const firmwareVersion = parts.length >= 16 ? parts[15] : null;

  const deviceType = UPLINK_TYPE_MAP[mTypeCode] || {
    code: mTypeCode,
    key: 'UNKNOWN',
    label: `未知类型 (${mTypeCode})`,
  };

  const runState = RUN_STATE_MAP[runStateCode] || {
    code: runStateCode,
    key: 'unknown',
    label: `未知状态 (${runStateCode})`,
    severity: 'neutral',
  };

  const waveLabel = waveCode !== null && Number.isFinite(waveCode)
    ? (WAVE_TYPE_MAP[waveCode] || `波形 ${waveCode}`)
    : null;

  const impedanceStatus = classifyImpedance(
    Number.isFinite(impedanceKohm) ? impedanceKohm : null,
    runStateCode
  );

  return {
    raw: cleaned,
    receivedAt: Date.now(),
    isFullFrame,
    tag,
    mID,
    mType: deviceType,
    mNumber,
    runState,
    runMode: Number.isFinite(runModeCode) ? runModeCode : parts[5],
    voltage,
    waveCode: Number.isFinite(waveCode) ? waveCode : null,
    waveLabel,
    currentUa: Number.isFinite(currentUa) ? currentUa : null,
    freq: Number.isFinite(freq) ? freq : null,
    offset: Number.isFinite(offset) ? offset : null,
    deviceElapsedSec: Number.isFinite(deviceElapsedSec) ? deviceElapsedSec : null,
    impedanceKohm: Number.isFinite(impedanceKohm) ? impedanceKohm : null,
    impedanceStatus,
    deviceTime: deviceTime || null,
    deviceDate: deviceDate || null,
    firmwareVersion: firmwareVersion || null,
  };
}

/**
 * BLE 上行流式拼包缓冲器
 *
 * BLE Notify 单包常被限制在 20 字节以内，而设备完整状态帧约 70+ 字节，
 * 因此会拆成多包通知到达。本缓冲器按终止符（\r\n、\n、\0）切分完整帧，
 * 同时对无换行符的短帧提供超时自动刷出（默认 220ms）。
 */
export class UplinkFrameAssembler {
  constructor(onFrame, flushTimeoutMs = 2000) {
    this.onFrame = onFrame;
    this.flushTimeoutMs = flushTimeoutMs;
    this.buffer = '';
    this._timer = null;
  }

  push(chunkText) {
    if (!chunkText) return;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }

    this.buffer += chunkText;

    // 防止异常数据无限累积
    if (this.buffer.length > 2048) {
      this.buffer = this.buffer.slice(-512);
    }

    // 优先按标准分隔符（\r\n\0、\r\n、\n、\0、或字面 /r/n）切帧
    const delimiterRegex = /(?:\r\n\0?|\n|\0|\/r\/n)/;
    while (delimiterRegex.test(this.buffer)) {
      const match = this.buffer.match(delimiterRegex);
      const frame = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      this._emit(frame);
    }

    // 若因丢包导致两帧粘连（新帧头 0,71Wh, 出现在缓冲中段），自动在帧头处切开重同步
    const nextHeaderIdx = this.buffer.indexOf('0,71Wh,', 1);
    if (nextHeaderIdx > 0) {
      const stale = this.buffer.slice(0, nextHeaderIdx);
      this.buffer = this.buffer.slice(nextHeaderIdx);
      this._emit(stale);
    }

    // 仅在超时较长（默认 2000ms）后刷出无换行符的旧式短帧，避免把正常分片（间隔可达 300~600ms）误拆
    if (this.buffer.replace(/\0/g, '').trim().length > 0 && this.flushTimeoutMs > 0) {
      this._timer = setTimeout(() => {
        this.flush();
      }, this.flushTimeoutMs);
    }
  }

  flush() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    const remaining = this.buffer;
    this.buffer = '';
    if (remaining.trim()) {
      this._emit(remaining);
    }
  }

  reset() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this.buffer = '';
  }

  _emit(rawFrame) {
    const trimmed = rawFrame.trim();
    if (!trimmed) return;
    const parsed = parseUplinkFrame(trimmed);
    if (this.onFrame) {
      this.onFrame(parsed, trimmed);
    }
  }
}

/**
 * 格式化秒数为 MM:SS
 */
export function formatDurationMMSS(totalSec) {
  const sec = Math.max(0, Math.floor(Number(totalSec) || 0));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * 将 Uint8Array 转十六进制字符串
 */
export function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
}

/**
 * 将十六进制字符串解析为 Uint8Array
 */
export function hexToBytes(hexStr) {
  const cleaned = hexStr.replace(/[^0-9a-fA-F]/g, '');
  if (cleaned.length === 0 || cleaned.length % 2 !== 0) {
    throw new Error('请输入有效的偶数位十六进制数据（例如 30 2C 31）');
  }
  const out = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < cleaned.length; i += 2) {
    out[i / 2] = parseInt(cleaned.slice(i, i + 2), 16);
  }
  return out;
}
