/**
 * 双端蓝牙连接管理（Web Bluetooth + Capacitor 原生 Android BLE）+ 内置 MBM-IV101 仿真设备
 *
 * 自动检测运行环境：
 * - 安卓 App（Capacitor）：自动调用 @capacitor-community/bluetooth-le 原生 BLE API，
 *   支持 Android 12+ 无定位蓝牙权限、一键直连已记住的 DEV7、原生分包写入与通知监听。
 * - 浏览器（Chrome / Edge）：走 Web Bluetooth API（内置 0x00FF 与常见透传服务 UUID）。
 */

import { bytesToHex, splitIntoBlePackets } from './protocol.js';

export const MBM_SERVICE_UUID = '000000ff-0000-1000-8000-00805f9b34fb';
export const NUS_SERVICE_UUID = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
export const NUS_TX_CHAR_UUID = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
export const NUS_RX_CHAR_UUID = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';

/** 国内医用/透传 BLE 模块常见服务 UUID 集合（均小写规范化） */
export const COMMON_OPTIONAL_SERVICES = [
  MBM_SERVICE_UUID,                       // 爱君仪 MBM-IV101 (DEV7) 实测主通信服务 (0x00FF)
  NUS_SERVICE_UUID,
  '0000ffe0-0000-1000-8000-00805f9b34fb', // HM-10 / JDY / HC-08 / CC2541
  '0000ffe5-0000-1000-8000-00805f9b34fb', // 双通道常见写服务
  '0000fff0-0000-1000-8000-00805f9b34fb', // 常见国产 BLE 透传
  '0000ff00-0000-1000-8000-00805f9b34fb',
  '0000ff12-0000-1000-8000-00805f9b34fb',
  '0000fe00-0000-1000-8000-00805f9b34fb',
  '0000fee0-0000-1000-8000-00805f9b34fb',
  '0000fee7-0000-1000-8000-00805f9b34fb', // 微信 AirSync
  '0000ae00-0000-1000-8000-00805f9b34fb', // 杰理 / 常见透传
  '0000ae30-0000-1000-8000-00805f9b34fb',
  '0000abf0-0000-1000-8000-00805f9b34fb', // ESP32 SPP
  '000018f0-0000-1000-8000-00805f9b34fb',
  '0000cdd0-0000-1000-8000-00805f9b34fb',
  '0003cdd0-0000-1000-8000-00805f9b34fb', // 有人物联网 USR-BLE
  '0000f000-0000-1000-8000-00805f9b34fb',
  '0000ffa0-0000-1000-8000-00805f9b34fb',
  '0000ffb0-0000-1000-8000-00805f9b34fb',
  '0000ffd0-0000-1000-8000-00805f9b34fb',
  '0000ffd5-0000-1000-8000-00805f9b34fb',
  '00001910-0000-1000-8000-00805f9b34fb',
  '49535343-fe7d-4ae5-8fa9-9fafd205e455', // Microchip / ISSC Transparent UART
  '0783b03e-8535-b5a0-7140-a304d2495cb7', // Dialog / Renesas SPS
  '0000180a-0000-1000-8000-00805f9b34fb', // Device Information
  '0000180f-0000-1000-8000-00805f9b34fb', // Battery Service
];

export const KNOWN_UUID_LABELS = {
  [MBM_SERVICE_UUID]: 'MBM-IV101 主通信服务 (0x00FF)',
  '0000ff01-0000-1000-8000-00805f9b34fb': 'MBM-IV101 通信特征 (0xFF01)',
  '0000ff02-0000-1000-8000-00805f9b34fb': 'MBM-IV101 通信特征 (0xFF02)',
  [NUS_SERVICE_UUID]: 'Nordic UART 服务 (NUS)',
  [NUS_TX_CHAR_UUID]: 'NUS TX (写入)',
  [NUS_RX_CHAR_UUID]: 'NUS RX (通知接收)',
  '0000ffe0-0000-1000-8000-00805f9b34fb': '串口透传服务 (FFE0)',
  '0000ffe1-0000-1000-8000-00805f9b34fb': '透传特征 (FFE1)',
  '0000ffe2-0000-1000-8000-00805f9b34fb': '透传特征 (FFE2)',
  '0000ffe5-0000-1000-8000-00805f9b34fb': '透传写服务 (FFE5)',
  '0000ffe9-0000-1000-8000-00805f9b34fb': '透传写特征 (FFE9)',
  '0000fff0-0000-1000-8000-00805f9b34fb': '透传服务 (FFF0)',
  '0000fff1-0000-1000-8000-00805f9b34fb': '透传特征 (FFF1)',
  '0000fff2-0000-1000-8000-00805f9b34fb': '透传特征 (FFF2)',
  '0000180a-0000-1000-8000-00805f9b34fb': '设备信息 (Device Info)',
  '0000180f-0000-1000-8000-00805f9b34fb': '电池服务 (Battery)',
  '00002a19-0000-1000-8000-00805f9b34fb': '电池电量',
};

const TX_PRIORITY_UUIDS = [
  '0000ff01-0000-1000-8000-00805f9b34fb',
  '0000ff02-0000-1000-8000-00805f9b34fb',
  NUS_TX_CHAR_UUID,
  '0000ffe1-0000-1000-8000-00805f9b34fb',
  '0000ffe2-0000-1000-8000-00805f9b34fb',
  '0000ffe9-0000-1000-8000-00805f9b34fb',
  '0000fff2-0000-1000-8000-00805f9b34fb',
  '0000fff1-0000-1000-8000-00805f9b34fb',
  '0003cdd2-0000-1000-8000-00805f9b34fb',
  '49535343-8841-43f4-a8d4-ecbe34729bb3',
];

const RX_PRIORITY_UUIDS = [
  '0000ff01-0000-1000-8000-00805f9b34fb',
  '0000ff02-0000-1000-8000-00805f9b34fb',
  NUS_RX_CHAR_UUID,
  '0000ffe1-0000-1000-8000-00805f9b34fb',
  '0000fff1-0000-1000-8000-00805f9b34fb',
  '0000fff4-0000-1000-8000-00805f9b34fb',
  '0003cdd1-0000-1000-8000-00805f9b34fb',
  '49535343-1e4d-4bd9-ba61-23c647249616',
];

const FULL_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHORT_UUID_REGEX = /^(?:0x)?([0-9a-f]{4})$/;

/**
 * 规范化用户输入的 UUID（支持 FFE0、0xFFE0 或标准 128-bit UUID）
 */
export function normalizeUuid(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim().toLowerCase();
  if (FULL_UUID_REGEX.test(trimmed)) return trimmed;
  const shortMatch = trimmed.match(SHORT_UUID_REGEX);
  if (shortMatch) {
    return `0000${shortMatch[1]}-0000-1000-8000-00805f9b34fb`;
  }
  return null;
}

/**
 * 解析逗号/换行/空格分隔的自定义服务 UUID 列表
 */
export function parseCustomServiceUuids(rawText) {
  if (!rawText || typeof rawText !== 'string') return [];
  const tokens = rawText.split(/[\s,;]+/).filter(Boolean);
  const valid = [];
  for (const t of tokens) {
    const norm = normalizeUuid(t);
    if (norm && !valid.includes(norm)) {
      valid.push(norm);
    }
  }
  return valid;
}

export function describeCharacteristicProperties(props) {
  const list = [];
  if (props.read) list.push('读');
  if (props.write) list.push('写');
  if (props.writeWithoutResponse) list.push('无响应写');
  if (props.notify) list.push('通知');
  if (props.indicate) list.push('指示');
  return list.join('/') || '无';
}

export function shortUuid(uuid) {
  if (!uuid) return '';
  const lower = uuid.toLowerCase();
  if (lower.endsWith('-0000-1000-8000-00805f9b34fb') && lower.startsWith('0000')) {
    return `0x${lower.slice(4, 8).toUpperCase()}`;
  }
  return lower.length > 16 ? `${lower.slice(0, 8)}...${lower.slice(-4)}` : lower;
}

/** 原生 Capacitor BluetoothLe 要求无空格紧凑十六进制字符串 */
export function bytesToCompactHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function compactHexToBytes(hexStr) {
  if (!hexStr || typeof hexStr !== 'string') return new Uint8Array(0);
  const cleaned = hexStr.replace(/[^0-9a-fA-F]/g, '');
  if (cleaned.length < 2) return new Uint8Array(0);
  const len = Math.floor(cleaned.length / 2);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pickByPriority(candidates, priorityUuids) {
  for (const u of priorityUuids) {
    if (!u) continue;
    const found = candidates.find((c) => c.uuid === u);
    if (found) return found;
  }
  return candidates[0] || null;
}

export class BleManager {
  constructor(callbacks = {}) {
    this.callbacks = {
      onStateChange: callbacks.onStateChange || (() => {}),
      onData: callbacks.onData || (() => {}),
      onLog: callbacks.onLog || (() => {}),
      onServicesDiscovered: callbacks.onServicesDiscovered || (() => {}),
    };

    this.mode = 'disconnected'; // 'disconnected' | 'real' | 'simulator'
    this.transport = 'none'; // 'none' | 'web' | 'capacitor' | 'simulator'
    this.device = null;
    this.server = null;
    this.services = [];
    this.txChar = null;
    this.rxChar = null;
    this.txEntry = null;
    this.rxEntry = null;
    this.writeMode = 'auto'; // 'auto' | 'withoutResponse' | 'withResponse'
    this._writeChain = Promise.resolve();
    this._notifyHandler = null;
    this._disconnectHandler = null;
    this._sim = null;
    this._decoder = new TextDecoder('utf-8', { fatal: false });

    // Capacitor 原生蓝牙状态
    this._nativeInitialized = false;
    this.nativeDeviceId = null;
    this.nativeDeviceName = '';
    this._nativeConnected = false;
    this._nativeDisconnectHandle = null;
    this._nativeNotifyHandle = null;
  }

  static getNativePlugin() {
    if (typeof globalThis === 'undefined') return null;
    const cap = globalThis.Capacitor;
    if (!cap || typeof cap.isNativePlatform !== 'function' || !cap.isNativePlatform()) {
      return null;
    }
    return cap.Plugins?.BluetoothLe || null;
  }

  static isNativeCapacitor() {
    return Boolean(BleManager.getNativePlugin());
  }

  static isSupported() {
    if (BleManager.isNativeCapacitor()) return true;
    return typeof navigator !== 'undefined' && 'bluetooth' in navigator;
  }

  static isSecureContext() {
    if (BleManager.isNativeCapacitor()) return true;
    return typeof window !== 'undefined' && window.isSecureContext;
  }

  get isConnected() {
    if (this.mode === 'simulator') return Boolean(this._sim && this._sim.connected);
    if (this.transport === 'capacitor') return Boolean(this.mode === 'real' && this._nativeConnected && this.nativeDeviceId);
    return Boolean(this.mode === 'real' && this.device && this.device.gatt && this.device.gatt.connected);
  }

  get deviceName() {
    if (this.mode === 'simulator') return 'MBM-IV101 (仿真设备)';
    if (this.transport === 'capacitor') return this.nativeDeviceName || this.nativeDeviceId || '未命名蓝牙设备';
    return this.device?.name || this.device?.id || '未命名蓝牙设备';
  }

  /**
   * 发起真实蓝牙扫描与连接（自动在安卓原生 BLE 与浏览器 Web Bluetooth 间切换）
   */
  async connectReal(options = {}) {
    if (BleManager.isNativeCapacitor()) {
      return this._connectNative(options);
    }
    return this._connectWebBluetooth(options);
  }

  /**
   * 安卓原生 App 专属：按已记住的设备蓝牙地址直接重连（无需弹出扫描框）
   */
  async connectRememberedNative({ deviceId, deviceName = '', preferredTxUuid = '', preferredRxUuid = '' } = {}) {
    if (!BleManager.isNativeCapacitor()) {
      throw new Error('仅安卓 App 模式支持按设备地址一键直连');
    }
    if (!deviceId) {
      throw new Error('没有已记住的设备地址');
    }
    return this._connectNative({
      directDeviceId: deviceId,
      directDeviceName: deviceName,
      preferredTxUuid,
      preferredRxUuid,
    });
  }

  // ============================================================
  //  Capacitor 原生 Android BLE 传输实现
  // ============================================================

  async _ensureNativeReady(plugin) {
    if (!this._nativeInitialized) {
      this.callbacks.onLog('info', '正在初始化安卓原生 BLE 并申请蓝牙权限...');
      await plugin.initialize({ androidNeverForLocation: true });
      this._nativeInitialized = true;
    }

    const enabledRes = await plugin.isEnabled();
    if (!enabledRes?.value) {
      this.callbacks.onLog('warn', '系统蓝牙未开启，正在请求打开蓝牙...');
      await plugin.requestEnable();
    }
  }

  async _connectNative({
    namePrefix = '',
    preferredTxUuid = '',
    preferredRxUuid = '',
    directDeviceId = '',
    directDeviceName = '',
  } = {}) {
    const plugin = BleManager.getNativePlugin();
    if (!plugin) {
      throw new Error('未检测到安卓原生蓝牙插件 (BluetoothLe)');
    }

    await this.disconnect();
    await this._ensureNativeReady(plugin);

    let deviceId = directDeviceId;
    let deviceName = directDeviceName;

    if (!deviceId) {
      const reqOptions = {};
      if (namePrefix && namePrefix.trim()) {
        reqOptions.namePrefix = namePrefix.trim();
      }
      this.callbacks.onLog('info', '正在打开原生蓝牙设备扫描列表...');
      const picked = await plugin.requestDevice(reqOptions);
      if (!picked || !picked.deviceId) {
        const err = new Error('未选择蓝牙设备');
        err.name = 'NotFoundError';
        throw err;
      }
      deviceId = picked.deviceId;
      deviceName = picked.name || picked.deviceId;
    } else {
      this.callbacks.onLog('info', `正在直连已记住设备: ${deviceName || deviceId} (${deviceId})...`);
    }

    this.nativeDeviceId = deviceId;
    this.nativeDeviceName = deviceName || deviceId;

    // 先监听意外断连事件
    this._nativeDisconnectHandle = await plugin.addListener(`disconnected|${deviceId}`, () => {
      if (this.transport === 'capacitor' && this.nativeDeviceId === deviceId) {
        this.callbacks.onLog('warn', `蓝牙连接已断开: ${this.deviceName}`);
        this._cleanupNativeRefs();
        this.mode = 'disconnected';
        this.transport = 'none';
        this.services = [];
        this.callbacks.onServicesDiscovered([], null, null);
        this.callbacks.onStateChange({ connected: false, mode: 'disconnected', transport: 'none', deviceName: '' });
      }
    });

    this.callbacks.onLog('info', `正在建立原生 GATT 连接: ${this.nativeDeviceName}...`);
    try {
      await plugin.connect({ deviceId, timeout: 15000 });
    } catch (err) {
      await this._cleanupNativeListeners();
      this._cleanupNativeRefs();
      throw err;
    }

    this.mode = 'real';
    this.transport = 'capacitor';
    this._nativeConnected = true;

    await this._discoverNativeServices(plugin, { preferredTxUuid, preferredRxUuid });

    this.callbacks.onStateChange({
      connected: true,
      mode: 'real',
      transport: 'capacitor',
      deviceName: this.deviceName,
      deviceId: this.nativeDeviceId,
      txUuid: this.txEntry?.uuid || null,
      rxUuid: this.rxEntry?.uuid || null,
    });

    return {
      deviceName: this.deviceName,
      deviceId: this.nativeDeviceId,
      services: this.services,
      txUuid: this.txEntry?.uuid || null,
      rxUuid: this.rxEntry?.uuid || null,
    };
  }

  async _discoverNativeServices(plugin, { preferredTxUuid = '', preferredRxUuid = '' } = {}) {
    this.services = [];
    const res = await plugin.getServices({ deviceId: this.nativeDeviceId });
    const rawServices = Array.isArray(res?.services) ? res.services : [];

    const allChars = [];
    for (const svc of rawServices) {
      const svcUuid = String(svc.uuid || '').toLowerCase();
      // 跳过系统基础 GAP/GATT 服务以免误选特征
      const svcEntry = {
        uuid: svcUuid,
        label: KNOWN_UUID_LABELS[svcUuid] || `服务 ${shortUuid(svcUuid)}`,
        characteristics: [],
      };
      const chars = Array.isArray(svc.characteristics) ? svc.characteristics : [];
      for (const ch of chars) {
        const chUuid = String(ch.uuid || '').toLowerCase();
        const props = {
          read: Boolean(ch.properties?.read),
          write: Boolean(ch.properties?.write),
          writeWithoutResponse: Boolean(ch.properties?.writeWithoutResponse),
          notify: Boolean(ch.properties?.notify),
          indicate: Boolean(ch.properties?.indicate),
        };
        const charEntry = {
          uuid: chUuid,
          serviceUuid: svcUuid,
          label: KNOWN_UUID_LABELS[chUuid] || `特征 ${shortUuid(chUuid)}`,
          properties: props,
          propsText: describeCharacteristicProperties(props),
          charRef: null,
        };
        svcEntry.characteristics.push(charEntry);
        allChars.push(charEntry);
      }
      this.services.push(svcEntry);
    }

    this.callbacks.onLog(
      'info',
      `原生服务发现完成：共 ${this.services.length} 个服务、${allChars.length} 个特征值`
    );

    const prefTx = normalizeUuid(preferredTxUuid);
    const prefRx = normalizeUuid(preferredRxUuid);

    // 优先过滤掉标准 1800/1801 服务中的特征，优先选择业务服务（00FF 等）
    const appChars = allChars.filter(
      (c) =>
        c.serviceUuid !== '00001800-0000-1000-8000-00805f9b34fb' &&
        c.serviceUuid !== '00001801-0000-1000-8000-00805f9b34fb'
    );
    const pool = appChars.length > 0 ? appChars : allChars;

    const writableChars = pool.filter((c) => c.properties.write || c.properties.writeWithoutResponse);
    const notifyChars = pool.filter((c) => c.properties.notify || c.properties.indicate);

    const selectedTx = pickByPriority(writableChars, [prefTx, ...TX_PRIORITY_UUIDS]);
    const selectedRx = pickByPriority(notifyChars, [prefRx, ...RX_PRIORITY_UUIDS]);

    this.txEntry = selectedTx || null;
    if (selectedTx) {
      this.callbacks.onLog('info', `已选定写入特征 (TX): ${selectedTx.uuid} [${selectedTx.propsText}]`);
    } else {
      this.callbacks.onLog('warn', '未自动找到可写入特征值，请在“蓝牙调试与设置”中检查。');
    }

    if (selectedRx) {
      await this.selectRxCharacteristic(selectedRx.uuid);
    } else {
      this.callbacks.onLog('warn', '未自动找到可订阅通知特征值，可能无法接收设备主动上报。');
    }

    this.callbacks.onServicesDiscovered(this.services, this.txEntry?.uuid || null, this.rxEntry?.uuid || null);
  }

  // ============================================================
  //  浏览器 Web Bluetooth 传输实现
  // ============================================================

  async _connectWebBluetooth({ customServiceUuids = [], namePrefix = '', preferredTxUuid = '', preferredRxUuid = '' } = {}) {
    if (!BleManager.isSupported()) {
      throw new Error('当前浏览器不支持 Web Bluetooth，请在电脑或安卓手机上使用 Chrome / Edge 浏览器。');
    }
    if (!BleManager.isSecureContext()) {
      throw new Error('Web Bluetooth 需要安全上下文（HTTPS 或 http://localhost）。');
    }

    await this.disconnect();

    const optionalServices = Array.from(
      new Set([
        ...COMMON_OPTIONAL_SERVICES,
        ...customServiceUuids.map(normalizeUuid).filter(Boolean),
      ])
    );

    const requestOptions = namePrefix.trim()
      ? { filters: [{ namePrefix: namePrefix.trim() }], optionalServices }
      : { acceptAllDevices: true, optionalServices };

    this.callbacks.onLog('info', `正在打开蓝牙设备选择器（已载入 ${optionalServices.length} 个可选服务 UUID）...`);
    const device = await navigator.bluetooth.requestDevice(requestOptions);

    this.device = device;
    this._disconnectHandler = () => {
      if (this.mode === 'real' && this.transport === 'web') {
        this.callbacks.onLog('warn', `蓝牙连接已断开: ${this.deviceName}`);
        this._cleanupWebRefs();
        this.mode = 'disconnected';
        this.transport = 'none';
        this.callbacks.onStateChange({ connected: false, mode: 'disconnected', transport: 'none', deviceName: '' });
      }
    };
    device.addEventListener('gattserverdisconnected', this._disconnectHandler);

    this.callbacks.onLog('info', `正在连接 GATT 服务: ${device.name || device.id}...`);
    const server = await device.gatt.connect();
    this.server = server;
    this.mode = 'real';
    this.transport = 'web';

    await this._discoverWebServices({ preferredTxUuid, preferredRxUuid });

    this.callbacks.onStateChange({
      connected: true,
      mode: 'real',
      transport: 'web',
      deviceName: this.deviceName,
      txUuid: this.txEntry?.uuid || null,
      rxUuid: this.rxEntry?.uuid || null,
    });

    return {
      deviceName: this.deviceName,
      services: this.services,
      txUuid: this.txEntry?.uuid || null,
      rxUuid: this.rxEntry?.uuid || null,
    };
  }

  async _discoverWebServices({ preferredTxUuid = '', preferredRxUuid = '' } = {}) {
    this.services = [];
    let primaryServices = [];
    try {
      primaryServices = await this.server.getPrimaryServices();
    } catch (err) {
      this.callbacks.onLog('error', `无法获取主服务列表: ${err.message}`);
      this.callbacks.onLog(
        'warn',
        '若设备使用了未列出的自定义 128-bit 服务 UUID，请先用 ble_gui.py 或 chrome://bluetooth-internals 查看并填入“自定义服务 UUID”。'
      );
      this.callbacks.onServicesDiscovered([], null, null);
      return;
    }

    const allChars = [];
    for (const svc of primaryServices) {
      const svcUuid = svc.uuid.toLowerCase();
      const svcEntry = {
        uuid: svcUuid,
        label: KNOWN_UUID_LABELS[svcUuid] || `服务 ${shortUuid(svcUuid)}`,
        characteristics: [],
      };
      try {
        const chars = await svc.getCharacteristics();
        for (const ch of chars) {
          const chUuid = ch.uuid.toLowerCase();
          const charEntry = {
            uuid: chUuid,
            serviceUuid: svcUuid,
            label: KNOWN_UUID_LABELS[chUuid] || `特征 ${shortUuid(chUuid)}`,
            properties: {
              read: Boolean(ch.properties.read),
              write: Boolean(ch.properties.write),
              writeWithoutResponse: Boolean(ch.properties.writeWithoutResponse),
              notify: Boolean(ch.properties.notify),
              indicate: Boolean(ch.properties.indicate),
            },
            propsText: describeCharacteristicProperties(ch.properties),
            charRef: ch,
          };
          svcEntry.characteristics.push(charEntry);
          allChars.push(charEntry);
        }
      } catch (err) {
        this.callbacks.onLog('warn', `读取服务 ${shortUuid(svcUuid)} 特征失败: ${err.message}`);
      }
      this.services.push(svcEntry);
    }

    this.callbacks.onLog(
      'info',
      `服务发现完成：共 ${this.services.length} 个服务、${allChars.length} 个特征值`
    );

    const prefTx = normalizeUuid(preferredTxUuid);
    const prefRx = normalizeUuid(preferredRxUuid);

    const writableChars = allChars.filter((c) => c.properties.write || c.properties.writeWithoutResponse);
    const notifyChars = allChars.filter((c) => c.properties.notify || c.properties.indicate);

    const selectedTx = pickByPriority(writableChars, [prefTx, ...TX_PRIORITY_UUIDS]);
    const selectedRx = pickByPriority(notifyChars, [prefRx, ...RX_PRIORITY_UUIDS]);

    this.txEntry = selectedTx || null;
    this.txChar = selectedTx ? selectedTx.charRef : null;
    if (selectedTx) {
      this.callbacks.onLog('info', `已选定写入特征 (TX): ${selectedTx.uuid} [${selectedTx.propsText}]`);
    } else {
      this.callbacks.onLog('warn', '未自动找到可写入特征值，请在“蓝牙调试与设置”中检查。');
    }

    if (selectedRx) {
      await this.selectRxCharacteristic(selectedRx.uuid);
    } else {
      this.callbacks.onLog('warn', '未自动找到可订阅通知特征值，可能无法接收设备主动上报。');
    }

    this.callbacks.onServicesDiscovered(this.services, this.txEntry?.uuid || null, this.rxEntry?.uuid || null);
  }

  // ============================================================
  //  通用特征切换、读写与分包串行队列
  // ============================================================

  _findCharEntryByUuid(uuid) {
    const target = uuid?.toLowerCase();
    for (const svc of this.services) {
      for (const ch of svc.characteristics) {
        if (ch.uuid === target) return ch;
      }
    }
    return null;
  }

  async selectTxCharacteristic(uuid) {
    if (this.mode === 'simulator') return;
    const entry = this._findCharEntryByUuid(uuid);
    if (!entry) throw new Error(`未找到特征值 ${uuid}`);
    this.txEntry = entry;
    this.txChar = entry.charRef || null;
    this.callbacks.onLog('info', `已切换写入特征 (TX): ${entry.uuid} [${entry.propsText}]`);
    this.callbacks.onStateChange({
      connected: this.isConnected,
      mode: this.mode,
      transport: this.transport,
      deviceName: this.deviceName,
      deviceId: this.nativeDeviceId,
      txUuid: this.txEntry?.uuid || null,
      rxUuid: this.rxEntry?.uuid || null,
    });
  }

  async selectRxCharacteristic(uuid) {
    if (this.mode === 'simulator') return;
    const entry = this._findCharEntryByUuid(uuid);
    if (!entry) throw new Error(`未找到特征值 ${uuid}`);

    if (this.transport === 'capacitor') {
      const plugin = BleManager.getNativePlugin();
      if (!plugin) throw new Error('原生蓝牙插件不可用');

      // 取消旧订阅
      if (this._nativeNotifyHandle) {
        try {
          await this._nativeNotifyHandle.remove();
        } catch {
          // ignore
        }
        this._nativeNotifyHandle = null;
      }
      if (this.rxEntry && this._nativeConnected) {
        try {
          await plugin.stopNotifications({
            deviceId: this.nativeDeviceId,
            service: this.rxEntry.serviceUuid,
            characteristic: this.rxEntry.uuid,
          });
        } catch {
          // ignore
        }
      }

      this.rxEntry = entry;
      const key = `notification|${this.nativeDeviceId}|${entry.serviceUuid}|${entry.uuid}`;
      this._nativeNotifyHandle = await plugin.addListener(key, (event) => {
        const bytes = compactHexToBytes(event?.value || '');
        if (bytes.length === 0) return;
        const text = this._decoder.decode(bytes);
        this.callbacks.onData({ bytes, text, hex: bytesToHex(bytes) });
      });

      try {
        await plugin.startNotifications({
          deviceId: this.nativeDeviceId,
          service: entry.serviceUuid,
          characteristic: entry.uuid,
        });
        this.callbacks.onLog('info', `已订阅原生通知特征 (RX): ${entry.uuid} [${entry.propsText}]`);
      } catch (err) {
        this.callbacks.onLog('error', `订阅原生通知失败 [${shortUuid(entry.uuid)}]: ${err.message}`);
        throw err;
      }
    } else {
      // Web Bluetooth
      if (this.rxChar && this._notifyHandler) {
        try {
          this.rxChar.removeEventListener('characteristicvaluechanged', this._notifyHandler);
          await this.rxChar.stopNotifications();
        } catch {
          // ignore
        }
      }

      this.rxEntry = entry;
      this.rxChar = entry.charRef;
      this._notifyHandler = (event) => {
        const value = event.target.value;
        const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        const text = this._decoder.decode(bytes);
        this.callbacks.onData({ bytes, text, hex: bytesToHex(bytes) });
      };

      try {
        await this.rxChar.startNotifications();
        this.rxChar.addEventListener('characteristicvaluechanged', this._notifyHandler);
        this.callbacks.onLog('info', `已订阅通知特征 (RX): ${entry.uuid} [${entry.propsText}]`);
      } catch (err) {
        this.callbacks.onLog('error', `订阅通知失败 [${shortUuid(entry.uuid)}]: ${err.message}`);
        throw err;
      }
    }

    this.callbacks.onStateChange({
      connected: this.isConnected,
      mode: this.mode,
      transport: this.transport,
      deviceName: this.deviceName,
      deviceId: this.nativeDeviceId,
      txUuid: this.txEntry?.uuid || null,
      rxUuid: this.rxEntry?.uuid || null,
    });
  }

  setWriteMode(mode) {
    this.writeMode = mode;
  }

  /**
   * 串行写入一帧数据（自动按 20 字节分包发送）
   */
  sendText(text, { maxPacketBytes = 20, packetDelayMs = 60 } = {}) {
    const packets = splitIntoBlePackets(text, maxPacketBytes);
    return this.sendPackets(packets, packetDelayMs);
  }

  /**
   * 串行写入原始字节（若超过单包上限亦自动切分）
   */
  sendRawBytes(bytes, { maxPacketBytes = 20, packetDelayMs = 60 } = {}) {
    const limit = Math.max(1, Number(maxPacketBytes) || 20);
    const packets = [];
    let idx = 1;
    for (let i = 0; i < bytes.length; i += limit) {
      const slice = bytes.slice(i, i + limit);
      packets.push({
        index: idx++,
        bytes: slice,
        byteLength: slice.length,
        text: this._decoder.decode(slice),
      });
    }
    return this.sendPackets(packets, packetDelayMs);
  }

  sendPackets(packets, packetDelayMs = 60) {
    const task = async () => {
      if (!this.isConnected) {
        throw new Error('尚未连接设备');
      }

      if (this.mode === 'simulator') {
        for (let i = 0; i < packets.length; i++) {
          const pkt = packets[i];
          this.callbacks.onLog('tx', `[包 ${pkt.index}/${packets.length} · ${pkt.byteLength}B] ${pkt.text}`);
          this._sim.receivePacket(pkt.text);
          if (i < packets.length - 1 && packetDelayMs > 0) {
            await sleep(packetDelayMs);
          }
        }
        return packets;
      }

      if (!this.txEntry) {
        throw new Error('未选择写入特征值 (TX)');
      }

      for (let i = 0; i < packets.length; i++) {
        const pkt = packets[i];
        await this._writeSinglePacket(pkt.bytes);
        this.callbacks.onLog(
          'tx',
          `[包 ${pkt.index}/${packets.length} · ${pkt.byteLength}B] ${pkt.text}  (${bytesToHex(pkt.bytes)})`
        );
        if (i < packets.length - 1 && packetDelayMs > 0) {
          await sleep(packetDelayMs);
        }
      }
      return packets;
    };

    // 严格串行化所有写操作，防止并发分包交错
    this._writeChain = this._writeChain.then(task, task);
    return this._writeChain;
  }

  async _writeSinglePacket(bytes) {
    const props = this.txEntry.properties;
    const useWithoutResponse =
      this.writeMode === 'withoutResponse' ||
      (this.writeMode === 'auto' && props.writeWithoutResponse);

    if (this.transport === 'capacitor') {
      const plugin = BleManager.getNativePlugin();
      const payload = {
        deviceId: this.nativeDeviceId,
        service: this.txEntry.serviceUuid,
        characteristic: this.txEntry.uuid,
        value: bytesToCompactHex(bytes),
      };
      if (useWithoutResponse) {
        await plugin.writeWithoutResponse(payload);
      } else {
        await plugin.write(payload);
      }
      return;
    }

    if (useWithoutResponse && typeof this.txChar.writeValueWithoutResponse === 'function') {
      await this.txChar.writeValueWithoutResponse(bytes);
    } else if (typeof this.txChar.writeValueWithResponse === 'function') {
      await this.txChar.writeValueWithResponse(bytes);
    } else {
      await this.txChar.writeValue(bytes);
    }
  }

  async readCharacteristic(uuid) {
    if (this.mode === 'simulator') {
      const text = 'MBM-IV101-SIM';
      const bytes = new TextEncoder().encode(text);
      return { bytes, text, hex: bytesToHex(bytes) };
    }
    const entry = this._findCharEntryByUuid(uuid);
    if (!entry) throw new Error(`未找到特征值 ${uuid}`);
    if (!entry.properties.read) throw new Error('该特征值不支持读取');

    if (this.transport === 'capacitor') {
      const plugin = BleManager.getNativePlugin();
      const res = await plugin.read({
        deviceId: this.nativeDeviceId,
        service: entry.serviceUuid,
        characteristic: entry.uuid,
      });
      const bytes = compactHexToBytes(res?.value || '');
      return { bytes, text: this._decoder.decode(bytes), hex: bytesToHex(bytes) };
    }

    const dv = await entry.charRef.readValue();
    const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
    return { bytes, text: this._decoder.decode(bytes), hex: bytesToHex(bytes) };
  }

  /**
   * 启动内置 MBM-IV101 仿真设备（无需真实硬件即可体验完整流程与测试告警）
   */
  async connectSimulator() {
    await this.disconnect();
    this.mode = 'simulator';
    this.transport = 'simulator';
    this._sim = new MbmSimulator((chunkBytes, chunkText) => {
      this.callbacks.onData({
        bytes: chunkBytes,
        text: chunkText,
        hex: bytesToHex(chunkBytes),
      });
    }, (level, msg) => {
      this.callbacks.onLog(level, msg);
    });

    this.services = [
      {
        uuid: MBM_SERVICE_UUID,
        label: 'MBM-IV101 主通信服务 (仿真 0x00FF)',
        characteristics: [
          {
            uuid: '0000ff01-0000-1000-8000-00805f9b34fb',
            serviceUuid: MBM_SERVICE_UUID,
            label: 'MBM-IV101 通信特征 (仿真 0xFF01)',
            properties: { read: true, write: true, writeWithoutResponse: true, notify: true, indicate: false },
            propsText: '读/写/无响应写/通知',
            charRef: null,
          },
        ],
      },
    ];

    this._sim.start();
    const simCharUuid = '0000ff01-0000-1000-8000-00805f9b34fb';
    this.callbacks.onServicesDiscovered(this.services, simCharUuid, simCharUuid);
    this.callbacks.onStateChange({
      connected: true,
      mode: 'simulator',
      transport: 'simulator',
      deviceName: this.deviceName,
      txUuid: simCharUuid,
      rxUuid: simCharUuid,
    });
    this.callbacks.onLog('info', '已连接内置 MBM-IV101 仿真设备（仅用于界面演练，非真实硬件）');
  }

  /** 仿真器控制钩子：手动触发/恢复高阻抗或开路测试 */
  setSimulatorFault(faultMode) {
    if (this.mode === 'simulator' && this._sim) {
      this._sim.setFaultMode(faultMode);
    }
  }

  async disconnect() {
    if (this._sim) {
      this._sim.stop();
      this._sim = null;
    }

    if (this.mode === 'real' && this.transport === 'capacitor') {
      const plugin = BleManager.getNativePlugin();
      const devId = this.nativeDeviceId;
      const rxEntry = this.rxEntry;
      await this._cleanupNativeListeners();
      if (plugin && devId && this._nativeConnected) {
        if (rxEntry) {
          try {
            await plugin.stopNotifications({
              deviceId: devId,
              service: rxEntry.serviceUuid,
              characteristic: rxEntry.uuid,
            });
          } catch {
            // ignore
          }
        }
        try {
          await plugin.disconnect({ deviceId: devId });
        } catch {
          // ignore
        }
      }
      this._cleanupNativeRefs();
    } else if (this.mode === 'real' && this.transport === 'web') {
      if (this.rxChar && this._notifyHandler) {
        try {
          this.rxChar.removeEventListener('characteristicvaluechanged', this._notifyHandler);
          if (this.device?.gatt?.connected) {
            await this.rxChar.stopNotifications();
          }
        } catch {
          // ignore
        }
      }
      if (this.device && this._disconnectHandler) {
        this.device.removeEventListener('gattserverdisconnected', this._disconnectHandler);
      }
      if (this.device?.gatt?.connected) {
        try {
          this.device.gatt.disconnect();
        } catch {
          // ignore
        }
      }
      this._cleanupWebRefs();
    }

    this.mode = 'disconnected';
    this.transport = 'none';
    this.services = [];
    this.callbacks.onServicesDiscovered([], null, null);
    this.callbacks.onStateChange({ connected: false, mode: 'disconnected', transport: 'none', deviceName: '' });
  }

  async _cleanupNativeListeners() {
    if (this._nativeNotifyHandle) {
      try {
        await this._nativeNotifyHandle.remove();
      } catch {
        // ignore
      }
      this._nativeNotifyHandle = null;
    }
    if (this._nativeDisconnectHandle) {
      try {
        await this._nativeDisconnectHandle.remove();
      } catch {
        // ignore
      }
      this._nativeDisconnectHandle = null;
    }
  }

  _cleanupNativeRefs() {
    this._nativeConnected = false;
    this.nativeDeviceId = null;
    this.nativeDeviceName = '';
    this.txEntry = null;
    this.rxEntry = null;
    this.txChar = null;
    this.rxChar = null;
  }

  _cleanupWebRefs() {
    this.txEntry = null;
    this.rxEntry = null;
    this.txChar = null;
    this.rxChar = null;
    this.server = null;
    this.device = null;
    this._notifyHandler = null;
    this._disconnectHandler = null;
  }
}

/**
 * 逼真的 MBM-IV101 固件协议模拟器
 * 按 20 字节分包接收下行处方，按 1 Hz 节拍分片推送上行状态帧
 */
class MbmSimulator {
  constructor(onNotifyChunk, onLog) {
    this.onNotifyChunk = onNotifyChunk;
    this.onLog = onLog;
    this.connected = false;
    this._rxBuffer = '';
    this._timer = null;

    this.serial = 'SIM000001';
    this.runState = 0; // 0=空闲, 1=运行, 4=阻抗过高
    this.targetCurrentUa = 1000;
    this.actualCurrentUa = 0;
    this.durationSec = 1200;
    this.elapsedSec = 0;
    this.batteryV = 8.15;
    this.baseImpedanceKohm = 11.8;
    this.faultMode = 'normal'; // 'normal' | 'high_impedance' | 'open_circuit'
    this._encoder = new TextEncoder();
  }

  start() {
    this.connected = true;
    this._emitStatusFrame();
    this._timer = setInterval(() => this._tick(), 1000);
  }

  stop() {
    this.connected = false;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  setFaultMode(mode) {
    this.faultMode = mode;
    if (mode === 'high_impedance') {
      this.onLog('warn', '[仿真] 模拟电极阻抗升高至 ~48 kΩ（触发状态 4 提醒）');
    } else if (mode === 'open_circuit') {
      this.onLog('warn', '[仿真] 模拟电极线脱落开路（上报阻抗 99 kΩ）');
    } else {
      this.onLog('info', '[仿真] 电极接触已恢复正常');
      if (this.runState === 4) {
        this.runState = 1;
      }
    }
    this._emitStatusFrame();
  }

  receivePacket(chunkText) {
    this._rxBuffer += chunkText;

    if (this._rxBuffer.includes('INTO_DEBUG')) {
      this._rxBuffer = '';
      this.onLog('info', '[仿真设备] 收到 INTO_DEBUG，已进入调试状态');
      this._pushFrame('DEBUG_OK\r\n');
      return;
    }

    const endMatch = this._rxBuffer.match(/(?:\/r\/n|\r\n|\n)/);
    if (!endMatch) return;

    const fullCmd = this._rxBuffer.slice(0, endMatch.index);
    this._rxBuffer = this._rxBuffer.slice(endMatch.index + endMatch[0].length);
    this._handleCommand(fullCmd);
  }

  _handleCommand(cmdLine) {
    const parts = cmdLine.split(',').map((s) => s.trim());
    if (parts.length < 7 || parts[0] !== '0') {
      this.onLog('warn', `[仿真设备] 未识别的命令: ${cmdLine}`);
      return;
    }

    const cmd = Number(parts[1]);
    const current = Number(parts[3]);
    const duration = Number(parts[6]);

    if (cmd === 1 || cmd === 2 || cmd === 4) {
      this.targetCurrentUa = Math.max(100, Math.min(1300, current || 500));
      this.durationSec = Math.max(60, Math.min(3600, duration || 1200));
      if (cmd !== 4) {
        this.elapsedSec = 0;
        this.actualCurrentUa = Math.min(200, this.targetCurrentUa);
      }
      this.runState = this.faultMode === 'normal' ? 1 : 4;
      this.onLog(
        'info',
        `[仿真设备] 已接收处方 (cmd=${cmd}): tDCS ${this.targetCurrentUa} μA / ${this.durationSec}s`
      );
      this._emitStatusFrame();
    } else if (cmd === 3) {
      this.runState = 0;
      this.actualCurrentUa = 0;
      this.onLog('info', '[仿真设备] 已收到停止指令 (0,3)，返回空闲状态');
      this._emitStatusFrame();
    } else if (cmd === 5) {
      this.onLog('info', '[仿真设备] 执行阻抗检测 (0,5)');
      this._emitFullFrame(this.runState, true);
    }
  }

  _tick() {
    if (!this.connected) return;
    if (this.runState === 1 || this.runState === 4) {
      if (this.faultMode !== 'normal') {
        this.runState = 4;
        this.actualCurrentUa = 0;
      } else {
        this.runState = 1;
        const diff = this.targetCurrentUa - this.actualCurrentUa;
        if (Math.abs(diff) <= 120) {
          this.actualCurrentUa = this.targetCurrentUa + Math.round((Math.random() - 0.5) * 4);
        } else {
          this.actualCurrentUa += Math.sign(diff) * 120;
        }
        this.elapsedSec += 1;
        this.batteryV = Math.max(6.8, this.batteryV - 0.0004);
        if (this.elapsedSec >= this.durationSec) {
          this.runState = 0;
          this.actualCurrentUa = 0;
          this.onLog('info', '[仿真设备] 处方倒计时结束，自动停止');
        }
      }
    }
    this._emitStatusFrame();
  }

  _currentImpedance() {
    if (this.faultMode === 'open_circuit') return 99;
    if (this.faultMode === 'high_impedance') return Number((47.5 + (Math.random() - 0.5) * 3).toFixed(1));
    return Number((this.baseImpedanceKohm + (Math.random() - 0.5) * 0.8).toFixed(1));
  }

  _emitStatusFrame() {
    if (this.runState === 0) {
      const idleFrame = `0,71Wh,54,${this.serial},0,1,-${this.batteryV.toFixed(2)},0,0,0,0,0,0.0,10:41:30,May 27 2025,V1.0,\r\n\0`;
      this._pushFrame(idleFrame);
    } else {
      this._emitFullFrame(this.runState, false);
    }
  }

  _emitFullFrame(stateCode, isImpedanceProbe) {
    const imp = this._currentImpedance();
    const cur = isImpedanceProbe && stateCode === 0 ? 100 : Math.max(0, this.actualCurrentUa);
    const outMv = Math.min(25000, Math.round(cur * (imp >= 99 ? 250 : imp)));
    const now = new Date();
    const timeStr = now.toTimeString().slice(0, 8);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const dateStr = `${months[now.getMonth()]} ${String(now.getDate()).padStart(2, '0')} ${now.getFullYear()}`;

    const frame = `0,71Wh,54,${this.serial},${stateCode},1,${outMv},1,${cur},0,0,${this.elapsedSec.toFixed(1)},${imp},${timeStr},${dateStr},V1.0,\r\n\0`;
    this._pushFrame(frame);
  }

  _pushFrame(frameText) {
    const chunks = splitIntoBlePackets(frameText, 20);
    chunks.forEach((pkt, idx) => {
      setTimeout(() => {
        if (this.connected) {
          this.onNotifyChunk(pkt.bytes, pkt.text);
        }
      }, idx * 12);
    });
  }
}
