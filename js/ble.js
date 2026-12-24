/**
 * Web Bluetooth 连接管理 + 内置 MBM-IV101 仿真设备
 *
 * 解决首次联调痛点：
 * 1. 内置常见 BLE 串口透传服务 UUID（Nordic NUS、HM-10/JDY/HC-08 FFE0/FFF0、有人物联网、Microchip ISSC 等），
 *    并允许用户输入/保存厂商自定义 128-bit 服务 UUID。
 * 2. 连接后自动枚举服务与特征值，智能匹配 TX/RX，同时支持在界面随时切换 TX/RX 与写入模式。
 * 3. 严格串行发送队列，确保 20 字节分包按顺序发送且不并发冲突。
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    this.device = null;
    this.server = null;
    this.services = []; // [{ uuid, label, characteristics: [{ uuid, label, properties, charRef, serviceUuid }] }]
    this.txChar = null;
    this.rxChar = null;
    this.writeMode = 'auto'; // 'auto' | 'withoutResponse' | 'withResponse'
    this._writeChain = Promise.resolve();
    this._notifyHandler = null;
    this._disconnectHandler = null;
    this._sim = null;
    this._decoder = new TextDecoder('utf-8', { fatal: false });
  }

  static isSupported() {
    return typeof navigator !== 'undefined' && 'bluetooth' in navigator;
  }

  static isSecureContext() {
    return typeof window !== 'undefined' && window.isSecureContext;
  }

  get isConnected() {
    if (this.mode === 'simulator') return Boolean(this._sim && this._sim.connected);
    return Boolean(this.mode === 'real' && this.device && this.device.gatt && this.device.gatt.connected);
  }

  get deviceName() {
    if (this.mode === 'simulator') return 'MBM-IV101 (仿真设备)';
    return this.device?.name || this.device?.id || '未命名蓝牙设备';
  }

  /**
   * 发起真实 Web Bluetooth 扫描与连接
   */
  async connectReal({ customServiceUuids = [], namePrefix = '', preferredTxUuid = '', preferredRxUuid = '' } = {}) {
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
      if (this.mode === 'real') {
        this.callbacks.onLog('warn', `蓝牙连接已断开: ${this.deviceName}`);
        this._cleanupRealRefs();
        this.mode = 'disconnected';
        this.callbacks.onStateChange({ connected: false, mode: 'disconnected', deviceName: '' });
      }
    };
    device.addEventListener('gattserverdisconnected', this._disconnectHandler);

    this.callbacks.onLog('info', `正在连接 GATT 服务: ${device.name || device.id}...`);
    const server = await device.gatt.connect();
    this.server = server;
    this.mode = 'real';

    await this._discoverServices({ preferredTxUuid, preferredRxUuid });

    this.callbacks.onStateChange({
      connected: true,
      mode: 'real',
      deviceName: this.deviceName,
      txUuid: this.txChar?.uuid || null,
      rxUuid: this.rxChar?.uuid || null,
    });

    return {
      deviceName: this.deviceName,
      services: this.services,
      txUuid: this.txChar?.uuid || null,
      rxUuid: this.rxChar?.uuid || null,
    };
  }

  async _discoverServices({ preferredTxUuid = '', preferredRxUuid = '' } = {}) {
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

    // 智能选择 TX（写入）和 RX（通知接收）
    const prefTx = normalizeUuid(preferredTxUuid);
    const prefRx = normalizeUuid(preferredRxUuid);

    const writableChars = allChars.filter((c) => c.properties.write || c.properties.writeWithoutResponse);
    const notifyChars = allChars.filter((c) => c.properties.notify || c.properties.indicate);

    const pickByPriority = (candidates, priorityUuids) => {
      for (const u of priorityUuids) {
        if (!u) continue;
        const found = candidates.find((c) => c.uuid === u);
        if (found) return found;
      }
      return candidates[0] || null;
    };

    const selectedTx = pickByPriority(writableChars, [
      prefTx,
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
    ]);

    const selectedRx = pickByPriority(notifyChars, [
      prefRx,
      '0000ff01-0000-1000-8000-00805f9b34fb',
      '0000ff02-0000-1000-8000-00805f9b34fb',
      NUS_RX_CHAR_UUID,
      '0000ffe1-0000-1000-8000-00805f9b34fb',
      '0000fff1-0000-1000-8000-00805f9b34fb',
      '0000fff4-0000-1000-8000-00805f9b34fb',
      '0003cdd1-0000-1000-8000-00805f9b34fb',
      '49535343-1e4d-4bd9-ba61-23c647249616',
    ]);

    this.txChar = selectedTx ? selectedTx.charRef : null;
    if (selectedTx) {
      this.callbacks.onLog('info', `已选定写入特征 (TX): ${selectedTx.uuid} [${selectedTx.propsText}]`);
    } else {
      this.callbacks.onLog('warn', '未自动找到可写入特征值，请在“蓝牙特征与协议调试”中检查。');
    }

    if (selectedRx) {
      await this.selectRxCharacteristic(selectedRx.uuid);
    } else {
      this.callbacks.onLog('warn', '未自动找到可订阅通知特征值，可能无法接收设备主动上报。');
    }

    this.callbacks.onServicesDiscovered(this.services, this.txChar?.uuid || null, this.rxChar?.uuid || null);
  }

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
    this.txChar = entry.charRef;
    this.callbacks.onLog('info', `已切换写入特征 (TX): ${entry.uuid} [${entry.propsText}]`);
    this.callbacks.onStateChange({
      connected: this.isConnected,
      mode: this.mode,
      deviceName: this.deviceName,
      txUuid: this.txChar?.uuid || null,
      rxUuid: this.rxChar?.uuid || null,
    });
  }

  async selectRxCharacteristic(uuid) {
    if (this.mode === 'simulator') return;
    const entry = this._findCharEntryByUuid(uuid);
    if (!entry) throw new Error(`未找到特征值 ${uuid}`);

    // 先取消旧订阅
    if (this.rxChar && this._notifyHandler) {
      try {
        this.rxChar.removeEventListener('characteristicvaluechanged', this._notifyHandler);
        await this.rxChar.stopNotifications();
      } catch {
        // 忽略断开或不支持停止的异常
      }
    }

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

    this.callbacks.onStateChange({
      connected: this.isConnected,
      mode: this.mode,
      deviceName: this.deviceName,
      txUuid: this.txChar?.uuid || null,
      rxUuid: this.rxChar?.uuid || null,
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

      if (!this.txChar) {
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
    const props = this.txChar.properties;
    const useWithoutResponse =
      this.writeMode === 'withoutResponse' ||
      (this.writeMode === 'auto' && props.writeWithoutResponse && !props.write) ||
      (this.writeMode === 'auto' && props.writeWithoutResponse && typeof this.txChar.writeValueWithoutResponse === 'function');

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
        uuid: NUS_SERVICE_UUID,
        label: 'Nordic UART 服务 (仿真)',
        characteristics: [
          {
            uuid: NUS_TX_CHAR_UUID,
            serviceUuid: NUS_SERVICE_UUID,
            label: 'NUS TX (写入 · 仿真)',
            properties: { read: false, write: true, writeWithoutResponse: true, notify: false, indicate: false },
            propsText: '写/无响应写',
            charRef: null,
          },
          {
            uuid: NUS_RX_CHAR_UUID,
            serviceUuid: NUS_SERVICE_UUID,
            label: 'NUS RX (通知 · 仿真)',
            properties: { read: false, write: false, writeWithoutResponse: false, notify: true, indicate: false },
            propsText: '通知',
            charRef: null,
          },
        ],
      },
    ];

    this._sim.start();
    this.callbacks.onServicesDiscovered(this.services, NUS_TX_CHAR_UUID, NUS_RX_CHAR_UUID);
    this.callbacks.onStateChange({
      connected: true,
      mode: 'simulator',
      deviceName: this.deviceName,
      txUuid: NUS_TX_CHAR_UUID,
      rxUuid: NUS_RX_CHAR_UUID,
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

    if (this.mode === 'real') {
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
      this._cleanupRealRefs();
    }

    this.mode = 'disconnected';
    this.services = [];
    this.callbacks.onServicesDiscovered([], null, null);
    this.callbacks.onStateChange({ connected: false, mode: 'disconnected', deviceName: '' });
  }

  _cleanupRealRefs() {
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
        // 缓升电流至目标值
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
      const idleFrame = `0,71Wh,54,${this.serial},0,1,-${this.batteryV.toFixed(2)},\r\n\0`;
      this._pushFrame(idleFrame);
    } else {
      this._emitFullFrame(this.runState, false);
    }
  }

  _emitFullFrame(stateCode, isImpedanceProbe) {
    const imp = this._currentImpedance();
    const cur = isImpedanceProbe && stateCode === 0 ? 100 : Math.max(0, this.actualCurrentUa);
    // V = I(uA) * R(kOhm) = mV，受 25V 限幅
    const outMv = Math.min(25000, Math.round(cur * (imp >= 99 ? 250 : imp)));
    const now = new Date();
    const timeStr = now.toTimeString().slice(0, 8);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const dateStr = `${months[now.getMonth()]} ${String(now.getDate()).padStart(2, '0')} ${now.getFullYear()}`;

    // 刻意保留文档描述的真实特征（设备上报完整 17 字段）
    const frame = `0,71Wh,54,${this.serial},${stateCode},1,${outMv},1,${cur},0,0,${this.elapsedSec.toFixed(1)},${imp},${timeStr},${dateStr},V1.0,\r\n\0`;
    this._pushFrame(frame);
  }

  _pushFrame(frameText) {
    // 模拟真实 BLE 20 字节分包推送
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
