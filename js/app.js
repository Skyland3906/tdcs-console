/**
 * 爱君仪 MBM-IV101 个人控制台主控制器
 */

import {
  DEVICE_SPEC,
  DOWNLINK_CMD,
  DOWNLINK_CMD_LABELS,
  DOWNLINK_DEVICE_ID,
  DOWNLINK_DEVICE_LABELS,
  UplinkFrameAssembler,
  buildPrescriptionFrame,
  formatDurationMMSS,
  hexToBytes,
  splitIntoBlePackets,
  validatePrescription,
} from './protocol.js';
import {
  BleManager,
  parseCustomServiceUuids,
  shortUuid,
} from './ble.js';
import {
  DEFAULT_PRESETS,
  addHistoryRecord,
  clearHistory,
  deleteHistoryRecord,
  exportHistoryToCsv,
  loadHistory,
  loadPresets,
  loadSettings,
  savePresets,
  saveSettings,
} from './storage.js';
import { TelemetryChart } from './chart.js';

const $ = (id) => document.getElementById(id);

const state = {
  settings: loadSettings(),
  presets: loadPresets(),
  history: loadHistory(),
  connected: false,
  mode: 'disconnected', // 'disconnected' | 'real' | 'simulator'
  deviceName: '',
  services: [],
  txUuid: null,
  rxUuid: null,

  // 表单当前参数
  deviceId: DOWNLINK_DEVICE_ID.TDCS,
  currentUa: 1000,
  durationSec: 1200,

  // 实时遥测与本地会话状态
  frameCount: 0,
  lastFrame: null,
  session: null,
  pendingConfirmAction: null,
  lastBeepAt: 0,
  logLines: [],
};

let ble = null;
let assembler = null;
let chart = null;
let localTimerId = null;
let wakeLockSentinel = null;

// ============================================================
//  初始化
// ============================================================

function init() {
  chart = new TelemetryChart($('telemetryCanvas'));

  assembler = new UplinkFrameAssembler((parsed, raw) => {
    if (parsed) {
      handleParsedFrame(parsed);
    } else {
      appendConsole('rx', `未匹配标准上行格式: ${raw}`);
    }
  }, 2000);

  ble = new BleManager({
    onStateChange: handleBleStateChange,
    onData: handleBleData,
    onLog: (level, msg) => appendConsole(level, msg),
    onServicesDiscovered: handleServicesDiscovered,
  });

  ble.setWriteMode(state.settings.writeMode);

  checkEnvironment();
  applySettingsToInputs();
  bindEvents();
  updateQuickReconnectButton();
  renderQuickPresets();
  renderPresetsGrid();
  renderHistoryTable();
  updatePrescriptionPreview();
  updateTimerDisplay();
  registerServiceWorker();

  appendConsole(
    'info',
    BleManager.isNativeCapacitor()
      ? '爱君仪 MBM-IV101 安卓原生客户端已就绪（原生 BLE 通道）。点“连接蓝牙”即可扫描 DEV7。'
      : '爱君仪 MBM-IV101 个人控制台已就绪。可点击“连接蓝牙”连接真机，或点“仿真演练”预览完整流程。'
  );
}

function checkEnvironment() {
  const banner = $('envBanner');
  const text = $('envBannerText');
  if (BleManager.isNativeCapacitor()) {
    // 安卓原生 App 通过 MainActivity FLAG_KEEP_SCREEN_ON 原生防休眠
    $('wakeLockBadge').classList.add('active');
    return;
  }
  if (!BleManager.isSecureContext()) {
    const origin = window.location.origin;
    banner.classList.remove('hidden');
    text.innerHTML =
      `<strong>当前地址 (${escapeHtml(origin)}) 非 HTTPS，浏览器暂禁用了蓝牙 API</strong>：` +
      '手机局域网调试请在 Chrome 地址栏打开 <code>chrome://flags/#unsafely-treat-insecure-origin-as-secure</code>，将 ' +
      `<code>${escapeHtml(origin)}</code> 填进去并设为 Enabled 后重启 Chrome；或后续打包为安卓 App / 部署到 HTTPS 即可免配置使用。`;
  } else if (!BleManager.isSupported()) {
    banner.classList.remove('hidden');
    text.innerHTML =
      '<strong>当前浏览器不支持 Web Bluetooth</strong>：请在电脑或安卓手机上使用 <strong>Chrome</strong> 或 <strong>Edge</strong> 浏览器打开（微信内置浏览器和系统自带部分浏览器不支持）。你仍可先点“调试 → 仿真演练”预览界面。';
  }
}

function registerServiceWorker() {
  if (BleManager.isNativeCapacitor()) return;
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('./sw.js').catch(() => {
      // 本地开发或不支持 SW 时静默忽略
    });
  }
}

// ============================================================
//  事件绑定
// ============================================================

function bindEvents() {
  // 标签页切换（桌面顶部 + 手机底部导航同步）
  document.querySelectorAll('.tab-btn, .mobile-nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  $('btnGoDebug').addEventListener('click', () => switchTab('debug'));

  // 连接控制
  $('btnQuickReconnect').addEventListener('click', handleQuickReconnectNative);
  $('btnConnectBle').addEventListener('click', handleConnectReal);
  $('btnConnectSim').addEventListener('click', handleConnectSim);
  $('btnConnectSimDebug').addEventListener('click', handleConnectSim);
  $('btnDisconnect').addEventListener('click', handleDisconnect);

  // 仿真器故障测试按钮
  $('btnSimNormal').addEventListener('click', () => ble.setSimulatorFault('normal'));
  $('btnSimHighImp').addEventListener('click', () => ble.setSimulatorFault('high_impedance'));
  $('btnSimOpenCircuit').addEventListener('click', () => ble.setSimulatorFault('open_circuit'));

  // 紧急告警条 & 手机底部浮动停止按钮
  $('btnAlertStop').addEventListener('click', () => sendPrescriptionCommand(DOWNLINK_CMD.STOP, false));
  $('btnDockStop').addEventListener('click', () => sendPrescriptionCommand(DOWNLINK_CMD.STOP, false));

  // 页面重新切回前台时自动续签 Wake Lock
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.connected && state.settings.keepScreenAwake) {
      acquireWakeLock();
    }
  });

  // 电流参数联动
  $('inputCurrentUa').addEventListener('input', (e) => {
    const val = Number(e.target.value);
    if (Number.isFinite(val)) {
      state.currentUa = clampCurrent(Math.round(val));
      $('sliderCurrentUa').value = String(state.currentUa);
      syncCurrentLabels();
      updatePrescriptionPreview();
    }
  });
  $('inputCurrentUa').addEventListener('blur', () => {
    $('inputCurrentUa').value = String(state.currentUa);
  });

  $('sliderCurrentUa').addEventListener('input', (e) => {
    state.currentUa = clampCurrent(Number(e.target.value));
    $('inputCurrentUa').value = String(state.currentUa);
    syncCurrentLabels();
    updatePrescriptionPreview();
  });

  document.querySelectorAll('[data-cur-delta]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const delta = Number(btn.dataset.curDelta);
      setCurrentUa(state.currentUa + delta);
    });
  });

  // 时长参数联动
  $('inputDurationMin').addEventListener('input', (e) => {
    const min = Number(e.target.value);
    if (Number.isFinite(min) && min >= 1 && min <= 60) {
      setDurationSec(Math.round(min * 60), false);
    }
  });
  $('inputDurationMin').addEventListener('blur', () => {
    $('inputDurationMin').value = String(Math.max(1, Math.round(state.durationSec / 60)));
  });

  $('inputDurationSec').addEventListener('input', (e) => {
    const sec = Number(e.target.value);
    if (Number.isFinite(sec)) {
      setDurationSec(clampDuration(Math.round(sec)), true);
    }
  });
  $('inputDurationSec').addEventListener('blur', () => {
    $('inputDurationSec').value = String(state.durationSec);
  });

  document.querySelectorAll('[data-dur-sec]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setDurationSec(Number(btn.dataset.durSec), true);
    });
  });

  $('selectDeviceId').addEventListener('change', (e) => {
    state.deviceId = Number(e.target.value);
    $('badgeWave').textContent = DOWNLINK_DEVICE_LABELS[state.deviceId] || 'tDCS';
    updatePrescriptionPreview();
  });

  // 下发控制按钮
  $('btnSendNormal').addEventListener('click', () => requestCommand(DOWNLINK_CMD.NORMAL));
  $('btnSendAutoStart').addEventListener('click', () => requestCommand(DOWNLINK_CMD.AUTO_START));
  $('btnSendModify').addEventListener('click', () => requestCommand(DOWNLINK_CMD.MODIFY));
  $('btnSendImpedance').addEventListener('click', () => sendPrescriptionCommand(DOWNLINK_CMD.IMPEDANCE, false));
  $('btnSendStop').addEventListener('click', () => sendPrescriptionCommand(DOWNLINK_CMD.STOP, false));

  // 保存为电子处方
  $('btnSaveAsPreset').addEventListener('click', () => {
    switchTab('presets');
    $('presetEditId').value = '';
    $('presetName').value = `tDCS ${state.currentUa}μA · ${Math.round(state.durationSec / 60)}分钟`;
    $('presetCurrent').value = String(state.currentUa);
    $('presetMinutes').value = String(Math.max(1, Math.round(state.durationSec / 60)));
    $('presetNote').value = '';
    $('btnPresetSubmit').textContent = '保存处方';
    $('btnPresetCancel').style.display = 'none';
    $('presetName').focus();
  });

  // 曲线与会话记录
  $('btnClearChart').addEventListener('click', () => {
    chart.clear();
    toast('已清空曲线显示', 'info');
  });
  $('btnManualSaveSession').addEventListener('click', () => {
    if (!state.session) {
      // 即使未运行也允许手工登记一次
      const rec = {
        startedAt: Date.now(),
        endedAt: Date.now(),
        modeLabel: DOWNLINK_DEVICE_LABELS[state.deviceId] || 'tDCS',
        targetCurrentUa: state.currentUa,
        avgCurrentUa: state.lastFrame?.currentUa ?? null,
        maxCurrentUa: state.lastFrame?.currentUa ?? null,
        avgImpedanceKohm: state.lastFrame?.impedanceKohm ?? null,
        maxImpedanceKohm: state.lastFrame?.impedanceKohm ?? null,
        targetDurationSec: state.durationSec,
        actualDurationSec: 0,
        deviceSerial: state.lastFrame?.mNumber || '--',
        isSimulated: state.mode === 'simulator',
        note: '手动记录',
      };
      state.history = addHistoryRecord(rec);
      renderHistoryTable();
      toast('已手动保存一条历史记录', 'success');
      return;
    }
    finalizeActiveSession('手动保存');
  });

  // 电子处方表单
  $('presetForm').addEventListener('submit', handlePresetSubmit);
  $('btnPresetCancel').addEventListener('click', resetPresetForm);
  $('btnResetPresets').addEventListener('click', () => {
    state.presets = DEFAULT_PRESETS.map((p) => ({ ...p }));
    savePresets(state.presets);
    renderQuickPresets();
    renderPresetsGrid();
    toast('已恢复默认示例处方', 'info');
  });

  // 历史记录导出与清空
  $('btnExportCsv').addEventListener('click', handleExportCsv);
  $('btnExportJson').addEventListener('click', handleExportJson);
  $('btnClearHistory').addEventListener('click', () => {
    if (state.history.length === 0) return;
    if (window.confirm('确定清空全部本地刺激历史记录吗？此操作不可恢复。')) {
      state.history = clearHistory();
      renderHistoryTable();
      toast('历史记录已清空', 'info');
    }
  });

  // 蓝牙调试与协议设置
  $('inputCustomServices').addEventListener('change', (e) => {
    updateSetting('customServiceUuidsText', e.target.value);
    toast('已保存自定义服务 UUID，重新连接蓝牙后生效', 'info');
  });
  $('inputNamePrefix').addEventListener('change', (e) => {
    updateSetting('namePrefix', e.target.value.trim());
  });
  $('selectTxChar').addEventListener('change', async (e) => {
    const uuid = e.target.value;
    if (!uuid || !ble.isConnected) return;
    try {
      await ble.selectTxCharacteristic(uuid);
      toast(`已切换写入特征: ${shortUuid(uuid)}`, 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  $('selectRxChar').addEventListener('change', async (e) => {
    const uuid = e.target.value;
    if (!uuid || !ble.isConnected) return;
    try {
      await ble.selectRxCharacteristic(uuid);
      toast(`已订阅通知特征: ${shortUuid(uuid)}`, 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  $('selectWriteMode').addEventListener('change', (e) => {
    updateSetting('writeMode', e.target.value);
    ble.setWriteMode(e.target.value);
  });
  $('btnRememberChars').addEventListener('click', () => {
    const tx = $('selectTxChar').value;
    const rx = $('selectRxChar').value;
    updateSetting('preferredTxUuid', tx);
    updateSetting('preferredRxUuid', rx);
    toast('已记住当前 TX / RX 特征配置，下次连接自动匹配', 'success');
  });
  $('btnReadSelectedChar').addEventListener('click', async () => {
    const uuid = $('selectTxChar').value || $('selectRxChar').value;
    if (!ble.isConnected || !uuid) {
      toast('请先连接设备并选择特征值', 'warn');
      return;
    }
    try {
      const res = await ble.readCharacteristic(uuid);
      appendConsole('rx', `读取 [${shortUuid(uuid)}]: ${res.text}  (HEX: ${res.hex})`);
      toast('特征值读取成功，结果已显示在终端', 'success');
    } catch (err) {
      appendConsole('error', `读取特征失败: ${err.message}`);
      toast(err.message, 'error');
    }
  });

  $('selectTerminator').addEventListener('change', (e) => {
    updateSetting('terminator', e.target.value);
    updatePrescriptionPreview();
  });
  $('selectPadLength').addEventListener('change', (e) => {
    updateSetting('padLength', Number(e.target.value));
    updatePrescriptionPreview();
  });
  $('inputMaxPacketBytes').addEventListener('change', (e) => {
    const val = Math.max(10, Math.min(240, Number(e.target.value) || 20));
    e.target.value = String(val);
    updateSetting('maxPacketBytes', val);
    updatePrescriptionPreview();
  });
  $('inputPacketDelay').addEventListener('change', (e) => {
    const val = Math.max(0, Math.min(500, Number(e.target.value) || 60));
    e.target.value = String(val);
    updateSetting('packetDelayMs', val);
  });
  $('chkKeepScreenAwake').addEventListener('change', (e) => {
    updateSetting('keepScreenAwake', e.target.checked);
    if (e.target.checked && state.connected) {
      acquireWakeLock();
    } else {
      releaseWakeLock();
    }
  });
  $('chkConfirmBeforeSend').addEventListener('change', (e) => {
    updateSetting('confirmBeforeSend', e.target.checked);
  });
  $('chkHighImpSound').addEventListener('change', (e) => {
    updateSetting('highImpedanceSound', e.target.checked);
  });
  $('chkAllowOtherModes').addEventListener('change', (e) => {
    updateSetting('allowOtherModes', e.target.checked);
    $('modeFieldGroup').style.display = e.target.checked ? 'block' : 'none';
    if (!e.target.checked) {
      state.deviceId = DOWNLINK_DEVICE_ID.TDCS;
      $('selectDeviceId').value = '1';
      $('badgeWave').textContent = 'tDCS';
      updatePrescriptionPreview();
    }
  });

  // 原始终端快捷测试
  $('btnTestBleGuiPreset').addEventListener('click', async () => {
    const sample = '0,1,1,450,0000,0000,1260,14:31:02,12/16/2024,/r/n';
    await sendRawTextWithFeedback(sample, true, 'ble_gui 示例 3 包');
  });
  $('btnSendIntoDebug').addEventListener('click', () => sendRawTextWithFeedback('INTO_DEBUG', false, 'INTO_DEBUG'));
  $('btnSendTestStr').addEventListener('click', () => sendRawTextWithFeedback('TEST', false, 'TEST'));
  $('btnRawSend').addEventListener('click', handleRawSend);
  $('inputRawSend').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') handleRawSend();
  });
  $('btnClearLog').addEventListener('click', () => {
    state.logLines = [];
    $('consoleBox').innerHTML = '';
  });
  $('btnCopyLog').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(state.logLines.join('\n'));
      toast('已复制全部终端日志到剪贴板', 'success');
    } catch {
      toast('复制失败，请手动选中终端内容复制', 'warn');
    }
  });

  // 二次确认弹窗
  $('btnModalClose').addEventListener('click', closeConfirmModal);
  $('btnModalCancel').addEventListener('click', closeConfirmModal);
  $('confirmModal').addEventListener('click', (e) => {
    if (e.target === $('confirmModal')) closeConfirmModal();
  });
  $('btnModalConfirm').addEventListener('click', async () => {
    const fn = state.pendingConfirmAction;
    closeConfirmModal();
    if (fn) await fn();
  });
}

function switchTab(tabName) {
  document.querySelectorAll('.tab-btn, .mobile-nav-btn').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    if (btn.hasAttribute('aria-selected')) {
      btn.setAttribute('aria-selected', String(active));
    }
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });
  if (tabName === 'control' && chart) {
    requestAnimationFrame(() => chart.draw());
  }
  window.scrollTo({ top: 0, behavior: 'instant' });
}

function applySettingsToInputs() {
  const s = state.settings;
  $('inputCustomServices').value = s.customServiceUuidsText || '';
  $('inputNamePrefix').value = s.namePrefix || '';
  $('selectWriteMode').value = s.writeMode || 'auto';
  $('selectTerminator').value = s.terminator || 'literal';
  $('selectPadLength').value = String(s.padLength || 4);
  $('inputMaxPacketBytes').value = String(s.maxPacketBytes || 20);
  $('inputPacketDelay').value = String(s.packetDelayMs ?? 60);
  $('chkKeepScreenAwake').checked = s.keepScreenAwake !== false;
  $('chkConfirmBeforeSend').checked = Boolean(s.confirmBeforeSend);
  $('chkHighImpSound').checked = Boolean(s.highImpedanceSound);
  $('chkAllowOtherModes').checked = Boolean(s.allowOtherModes);
  $('modeFieldGroup').style.display = s.allowOtherModes ? 'block' : 'none';
}

async function acquireWakeLock() {
  if (!state.settings.keepScreenAwake) return;
  if (!('wakeLock' in navigator)) return;
  if (wakeLockSentinel && !wakeLockSentinel.released) return;
  try {
    wakeLockSentinel = await navigator.wakeLock.request('screen');
    $('wakeLockBadge').classList.add('active');
    wakeLockSentinel.addEventListener('release', () => {
      $('wakeLockBadge').classList.remove('active');
    });
  } catch {
    // 省电模式或权限限制时静默降级
  }
}

async function releaseWakeLock() {
  if (wakeLockSentinel) {
    try {
      await wakeLockSentinel.release();
    } catch {
      // ignore
    }
    wakeLockSentinel = null;
  }
  $('wakeLockBadge').classList.remove('active');
}

function updateSetting(key, value) {
  state.settings = { ...state.settings, [key]: value };
  saveSettings(state.settings);
}

// ============================================================
//  连接与服务管理
// ============================================================

function updateQuickReconnectButton() {
  const btn = $('btnQuickReconnect');
  const canQuick =
    BleManager.isNativeCapacitor() &&
    !state.connected &&
    Boolean(state.settings.lastNativeDeviceId);

  if (canQuick) {
    const label = state.settings.lastNativeDeviceName || 'DEV7';
    btn.textContent = `回连 ${label}`;
    btn.style.display = 'inline-flex';
    $('btnConnectBle').textContent = '扫描';
    $('btnConnectBle').className = 'btn btn-outline';
  } else {
    btn.style.display = 'none';
    $('btnConnectBle').textContent = '连接蓝牙';
    $('btnConnectBle').className = 'btn btn-primary';
  }
}

async function handleConnectReal() {
  try {
    const customServiceUuids = parseCustomServiceUuids(state.settings.customServiceUuidsText);
    const res = await ble.connectReal({
      customServiceUuids,
      namePrefix: state.settings.namePrefix || '',
      preferredTxUuid: state.settings.preferredTxUuid || '',
      preferredRxUuid: state.settings.preferredRxUuid || '',
    });
    if (BleManager.isNativeCapacitor() && res?.deviceId) {
      updateSetting('lastNativeDeviceId', res.deviceId);
      updateSetting('lastNativeDeviceName', res.deviceName || res.deviceId);
    }
    toast(`已连接设备：${ble.deviceName}`, 'success');
  } catch (err) {
    const msg = String(err?.message || err || '');
    if (err?.name === 'NotFoundError' || /cancel/i.test(msg)) {
      appendConsole('info', '已取消蓝牙设备选择');
      return;
    }
    appendConsole('error', `蓝牙连接失败: ${msg}`);
    toast(msg || '蓝牙连接失败', 'error');
  }
}

async function handleQuickReconnectNative() {
  const deviceId = state.settings.lastNativeDeviceId;
  const deviceName = state.settings.lastNativeDeviceName;
  if (!deviceId) return handleConnectReal();
  try {
    toast(`正在直连 ${deviceName || deviceId}...`, 'info');
    await ble.connectRememberedNative({
      deviceId,
      deviceName,
      preferredTxUuid: state.settings.preferredTxUuid || '',
      preferredRxUuid: state.settings.preferredRxUuid || '',
    });
    toast(`已回连设备：${ble.deviceName}`, 'success');
  } catch (err) {
    const msg = String(err?.message || err || '');
    appendConsole('error', `一键回连失败: ${msg}，可点“扫描”重新搜索设备`);
    toast(`回连失败，请确认主机已开机或点“扫描”重试`, 'error');
  }
}

async function handleConnectSim() {
  try {
    await ble.connectSimulator();
    toast('已启动 MBM-IV101 仿真演练模式', 'warn');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function handleDisconnect() {
  if (state.session) {
    finalizeActiveSession('连接断开自动保存');
  }
  await ble.disconnect();
  assembler.reset();
  toast('已断开设备连接', 'info');
}

function handleBleStateChange(info) {
  state.connected = info.connected;
  state.mode = info.mode;
  state.deviceName = info.deviceName || '';
  state.txUuid = info.txUuid || null;
  state.rxUuid = info.rxUuid || null;

  const pill = $('connStatusPill');
  const txt = $('connStatusText');
  pill.classList.remove('connected', 'simulator');

  if (info.connected && info.mode === 'real') {
    pill.classList.add('connected');
    txt.textContent = `${state.deviceName}`;
    acquireWakeLock();
  } else if (info.connected && info.mode === 'simulator') {
    pill.classList.add('simulator');
    txt.textContent = `仿真模式`;
  } else {
    txt.textContent = '未连接';
    $('impedanceAlertBanner').classList.add('hidden');
    $('mobileRunningDock').classList.remove('visible');
    releaseWakeLock();
    stopLocalTimer();
    $('badgeRunState').textContent = '离线';
    $('badgeRunState').className = 'badge';
  }

  $('simBanner').classList.toggle('hidden', info.mode !== 'simulator');
  $('btnConnectBle').style.display = info.connected ? 'none' : 'inline-flex';
  $('btnDisconnect').style.display = info.connected ? 'inline-flex' : 'none';
  $('btnDisconnect').disabled = !info.connected;
  updateQuickReconnectButton();

  const canSend = info.connected && (info.mode === 'simulator' || Boolean(info.txUuid));
  [
    'btnSendNormal',
    'btnSendAutoStart',
    'btnSendModify',
    'btnSendImpedance',
    'btnSendStop',
    'btnTestBleGuiPreset',
    'btnSendIntoDebug',
    'btnSendTestStr',
    'btnRawSend',
  ].forEach((id) => {
    $(id).disabled = !canSend;
  });
}

function handleServicesDiscovered(services, txUuid, rxUuid) {
  state.services = services;
  state.txUuid = txUuid;
  state.rxUuid = rxUuid;

  const tree = $('serviceTree');
  const txSelect = $('selectTxChar');
  const rxSelect = $('selectRxChar');

  txSelect.innerHTML = '';
  rxSelect.innerHTML = '';

  if (!services || services.length === 0) {
    tree.textContent = state.connected
      ? '未能获取到任何 GATT 服务。请在上方填入该设备的自定义 Service UUID 后重新连接。'
      : '尚未连接设备。';
    return;
  }

  const fragment = document.createDocumentFragment();
  const txOptions = [];
  const rxOptions = [];

  for (const svc of services) {
    const svcDiv = document.createElement('div');
    svcDiv.className = 'svc-item';

    const svcName = document.createElement('div');
    svcName.className = 'svc-name';
    svcName.textContent = `${svc.label}  (${svc.uuid})`;
    svcDiv.appendChild(svcName);

    for (const ch of svc.characteristics) {
      const chDiv = document.createElement('div');
      chDiv.className = 'char-item';
      chDiv.textContent = `└ ${ch.label}  [${ch.propsText}]  ${ch.uuid}`;
      svcDiv.appendChild(chDiv);

      const optionLabel = `[${ch.propsText}] ${shortUuid(ch.uuid)} · ${ch.label}`;
      if (ch.properties.write || ch.properties.writeWithoutResponse) {
        txOptions.push({ uuid: ch.uuid, label: optionLabel });
      }
      if (ch.properties.notify || ch.properties.indicate) {
        rxOptions.push({ uuid: ch.uuid, label: optionLabel });
      }
    }
    fragment.appendChild(svcDiv);
  }

  tree.innerHTML = '';
  tree.appendChild(fragment);

  const fillSelect = (selectEl, items, selectedUuid, emptyText) => {
    if (items.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = emptyText;
      selectEl.appendChild(opt);
      return;
    }
    for (const item of items) {
      const opt = document.createElement('option');
      opt.value = item.uuid;
      opt.textContent = item.label;
      if (item.uuid === selectedUuid) opt.selected = true;
      selectEl.appendChild(opt);
    }
  };

  fillSelect(txSelect, txOptions, txUuid, '无可用写入特征');
  fillSelect(rxSelect, rxOptions, rxUuid, '无可用通知特征');
}

// ============================================================
//  下行处方校验、预览与发送
// ============================================================

function clampCurrent(val) {
  return Math.max(DEVICE_SPEC.minCurrentUa, Math.min(DEVICE_SPEC.maxCurrentUa, val));
}

function clampDuration(val) {
  return Math.max(DEVICE_SPEC.minDurationSec, Math.min(DEVICE_SPEC.maxDurationSec, val));
}

function setCurrentUa(val) {
  state.currentUa = clampCurrent(Math.round(val));
  $('inputCurrentUa').value = String(state.currentUa);
  $('sliderCurrentUa').value = String(state.currentUa);
  syncCurrentLabels();
  updatePrescriptionPreview();
}

function syncCurrentLabels() {
  $('valCurrentMa').textContent = `${(state.currentUa / 1000).toFixed(3)} mA`;
  $('valTargetCurrent').textContent = String(state.currentUa);
}

function setDurationSec(sec, syncMinutes = true) {
  state.durationSec = clampDuration(Math.round(sec));
  $('inputDurationSec').value = String(state.durationSec);
  if (syncMinutes) {
    $('inputDurationMin').value = String(Math.max(1, Math.round(state.durationSec / 60)));
  }
  document.querySelectorAll('[data-dur-sec]').forEach((chip) => {
    chip.classList.toggle('active', Number(chip.dataset.durSec) === state.durationSec);
  });
  updatePrescriptionPreview();
  if (!state.session) {
    updateTimerDisplay();
  }
}

function buildCurrentFrame(cmd) {
  return buildPrescriptionFrame(
    {
      cmd,
      deviceId: state.deviceId,
      currentUa: state.currentUa,
      durationSec: state.durationSec,
      freq: 0,
      offset: 0,
    },
    {
      terminator: state.settings.terminator,
      padLength: state.settings.padLength,
      padTime: true,
    },
    new Date()
  );
}

function updatePrescriptionPreview() {
  try {
    const frame = buildCurrentFrame(DOWNLINK_CMD.NORMAL);
    const packets = splitIntoBlePackets(frame, state.settings.maxPacketBytes || 20);
    $('previewPktCount').textContent = String(packets.length);
    $('previewFullFrame').textContent = frame.replace(/\r/g, '\\r').replace(/\n/g, '\\n');

    const list = $('previewPacketList');
    list.innerHTML = '';
    for (const pkt of packets) {
      const row = document.createElement('div');
      row.className = 'packet-item';
      const escaped = pkt.text.replace(/\r/g, '\\r').replace(/\n/g, '\\n');
      row.innerHTML = `<span>#${pkt.index} &nbsp;${escapeHtml(escaped)}</span><span style="color: var(--text-muted);">${pkt.byteLength} B</span>`;
      list.appendChild(row);
    }
  } catch (err) {
    $('previewFullFrame').textContent = err.message;
  }
}

function requestCommand(cmd) {
  if (!ble.isConnected) {
    toast('请先连接蓝牙设备', 'warn');
    return;
  }
  const check = validatePrescription({
    cmd,
    deviceId: state.deviceId,
    currentUa: state.currentUa,
    durationSec: state.durationSec,
  });
  if (!check.valid) {
    toast(check.errors.join('；'), 'error');
    return;
  }
  if (check.warnings.length > 0) {
    toast(check.warnings.join('；'), 'warn');
  }

  if (state.settings.confirmBeforeSend) {
    openConfirmModal(cmd, () => sendPrescriptionCommand(cmd, true));
  } else {
    sendPrescriptionCommand(cmd, true);
  }
}

function openConfirmModal(cmd, onConfirm) {
  state.pendingConfirmAction = onConfirm;
  $('confirmCmd').textContent = DOWNLINK_CMD_LABELS[cmd] || `0,${cmd}`;
  $('confirmMode').textContent = DOWNLINK_DEVICE_LABELS[state.deviceId] || 'tDCS';
  $('confirmCurrent').textContent = `${state.currentUa} μA (${(state.currentUa / 1000).toFixed(3)} mA)`;
  $('confirmDuration').textContent = `${formatDurationMMSS(state.durationSec)} (${state.durationSec}s)`;
  $('confirmSubtitle').textContent =
    state.mode === 'simulator'
      ? '当前连接的是内置仿真设备，确认后将模拟分包下发与刺激曲线。'
      : `将向真实设备「${state.deviceName}」按 ≤${state.settings.maxPacketBytes || 20} 字节分包发送以下参数：`;
  $('confirmModal').classList.add('open');
}

function closeConfirmModal() {
  state.pendingConfirmAction = null;
  $('confirmModal').classList.remove('open');
}

async function sendPrescriptionCommand(cmd, trackSession) {
  if (!ble.isConnected) {
    toast('请先连接设备', 'warn');
    return;
  }
  try {
    const frame = buildCurrentFrame(cmd);
    const packets = splitIntoBlePackets(frame, state.settings.maxPacketBytes || 20);
    await ble.sendPackets(packets, state.settings.packetDelayMs ?? 60);

    const cmdLabel = DOWNLINK_CMD_LABELS[cmd] || `cmd=${cmd}`;
    toast(`已发送 ${cmdLabel}（共 ${packets.length} 包）`, 'success');

    if (cmd === DOWNLINK_CMD.STOP) {
      if (state.session) {
        finalizeActiveSession('手动停止');
      }
      stopLocalTimer();
    } else if (trackSession && (cmd === DOWNLINK_CMD.NORMAL || cmd === DOWNLINK_CMD.AUTO_START)) {
      startOrResetSession();
    } else if (cmd === DOWNLINK_CMD.MODIFY && state.session) {
      state.session.targetCurrentUa = state.currentUa;
      state.session.targetDurationSec = state.durationSec;
      updateTimerDisplay();
    }
  } catch (err) {
    appendConsole('error', `发送指令失败: ${err.message}`);
    toast(`发送失败: ${err.message}`, 'error');
  }
}

async function sendRawTextWithFeedback(text, autoSplit, label) {
  if (!ble.isConnected) {
    toast('请先连接设备', 'warn');
    return;
  }
  try {
    const maxBytes = autoSplit ? (state.settings.maxPacketBytes || 20) : 512;
    await ble.sendText(text, { maxPacketBytes: maxBytes, packetDelayMs: state.settings.packetDelayMs ?? 60 });
    toast(`已发送 ${label || text}`, 'success');
  } catch (err) {
    appendConsole('error', `发送失败: ${err.message}`);
    toast(`发送失败: ${err.message}`, 'error');
  }
}

async function handleRawSend() {
  const raw = $('inputRawSend').value;
  if (!raw.trim()) return;
  if (!ble.isConnected) {
    toast('请先连接设备', 'warn');
    return;
  }
  const isHex = $('chkRawHex').checked;
  const autoSplit = $('chkRawAutoSplit').checked;
  const maxPacketBytes = autoSplit ? (state.settings.maxPacketBytes || 20) : 512;
  const packetDelayMs = state.settings.packetDelayMs ?? 60;

  try {
    if (isHex) {
      const bytes = hexToBytes(raw);
      await ble.sendRawBytes(bytes, { maxPacketBytes, packetDelayMs });
    } else {
      // 允许用户输入字面 \r\n 转真实控制字符
      const unescaped = raw.replace(/\\r/g, '\r').replace(/\\n/g, '\n');
      await ble.sendText(unescaped, { maxPacketBytes, packetDelayMs });
    }
    $('inputRawSend').value = '';
  } catch (err) {
    appendConsole('error', `发送失败: ${err.message}`);
    toast(err.message, 'error');
  }
}

// ============================================================
//  上行数据接收、遥测渲染与本地会话统计
// ============================================================

function handleBleData({ text, hex }) {
  const safeDisplay = text.replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\0/g, '\\0');
  appendConsole('rx', `${safeDisplay}  (${hex})`);
  assembler.push(text);
}

function handleParsedFrame(frame) {
  state.frameCount += 1;
  state.lastFrame = frame;
  $('statFrameCount').textContent = `${state.frameCount} 帧`;

  appendConsole(
    'parsed',
    `状态=${frame.runState.label}(${frame.runState.code}) 型号=${frame.mType.label} 设备号=${frame.mNumber} 电压=${frame.voltage.display}` +
      (frame.isFullFrame
        ? ` 电流=${frame.currentUa ?? '--'}μA 阻抗=${frame.impedanceKohm ?? '--'}kΩ 设备计时=${frame.deviceElapsedSec ?? '--'}s`
        : ' (空闲短帧)')
  );

  // 更新设备信息卡
  $('valVoltage').textContent = frame.voltage.display;
  $('valSerial').textContent = frame.mNumber || '--';
  if (frame.firmwareVersion) {
    $('valFirmware').textContent = frame.firmwareVersion;
  }
  if (frame.waveLabel) {
    $('badgeWave').textContent = frame.waveLabel;
  } else if (frame.mType?.label) {
    $('badgeWave').textContent = frame.mType.label;
  }

  const runBadge = $('badgeRunState');
  runBadge.textContent = frame.runState.label;
  runBadge.className = 'badge';
  if (frame.runState.code === 1) runBadge.classList.add('badge-good');
  else if (frame.runState.code === 2) runBadge.classList.add('badge-info');
  else if (frame.runState.code === 4) runBadge.classList.add('badge-danger');

  const cardDev = $('cardDevice');
  cardDev.classList.toggle('state-active', frame.runState.code === 1);
  cardDev.classList.toggle('state-danger', frame.runState.code === 4);

  // 电流显示
  if (frame.currentUa !== null) {
    $('valCurrent').textContent = String(Math.round(frame.currentUa));
    $('dockCurrent').textContent = `${Math.round(frame.currentUa)} μA`;
    const pct = Math.min(100, Math.max(0, (frame.currentUa / DEVICE_SPEC.maxCurrentUa) * 100));
    $('barCurrent').style.width = `${pct.toFixed(1)}%`;
  } else if (frame.runState.code === 0) {
    $('valCurrent').textContent = '0';
    $('dockCurrent').textContent = '0 μA';
    $('barCurrent').style.width = '0%';
  }

  // 手机端底部运行中浮动停止条（当设备在运行或高阻抗提醒时常驻显示）
  const isRunningOnDevice = frame.runState.code === 1 || frame.runState.code === 2 || frame.runState.code === 4;
  $('mobileRunningDock').classList.toggle('visible', state.connected && isRunningOnDevice);

  // 阻抗显示与异常检测
  const impBadge = $('badgeImpedance');
  const impBar = $('barImpedance');
  const cardImp = $('cardImpedance');
  const alertBanner = $('impedanceAlertBanner');

  if (frame.impedanceKohm !== null) {
    const isIdleZero = frame.impedanceStatus.level === 'idle';
    $('valImpedance').textContent = isIdleZero
      ? '--'
      : frame.impedanceKohm >= 99
        ? '99+'
        : frame.impedanceKohm.toFixed(1);
    $('valImpedanceHint').textContent = frame.impedanceStatus.detail;
    impBadge.textContent = frame.impedanceStatus.label;
    impBadge.className = 'badge';
    impBar.className = 'progress-fill';

    const pct = isIdleZero ? 0 : Math.min(100, (Math.min(50, frame.impedanceKohm) / 50) * 100);
    impBar.style.width = `${pct.toFixed(1)}%`;

    if (frame.impedanceStatus.level === 'idle' || frame.impedanceStatus.level === 'unknown') {
      // 待机保持中性灰
    } else if (frame.impedanceStatus.level === 'good') {
      impBadge.classList.add('badge-good');
      impBar.classList.add('good');
    } else if (frame.impedanceStatus.level === 'warn') {
      impBadge.classList.add('badge-warn');
      impBar.classList.add('warn');
    } else {
      impBadge.classList.add('badge-danger');
      impBar.classList.add('danger');
    }
  }

  const isImpedanceAlarm =
    frame.runState.code === 4 ||
    (frame.impedanceKohm !== null && (frame.impedanceKohm >= 99 || frame.impedanceKohm > DEVICE_SPEC.impedanceMaxKohm));

  cardImp.classList.toggle('state-danger', isImpedanceAlarm);
  if (isImpedanceAlarm) {
    alertBanner.classList.remove('hidden');
    $('impedanceAlertDetail').textContent =
      frame.impedanceKohm >= 99
        ? '设备上报阻抗 99 kΩ（未插刺激线或电极脱落），请检查电极线插头与海绵贴合情况。'
        : `当前阻抗 ${frame.impedanceKohm ?? '--'} kΩ（状态码 ${frame.runState.code}），超过 40 kΩ 安全检测范围，请重新润湿海绵并压紧电极。`;
    playWarningBeep();
  } else {
    alertBanner.classList.add('hidden');
  }

  // 设备上报时间（原文档提示固件可能不更新）
  if (frame.deviceElapsedSec !== null) {
    $('valDeviceTime').textContent = String(Math.round(frame.deviceElapsedSec));
  }

  // 会话状态机自动联动
  if (frame.runState.code === 1 || frame.runState.code === 2) {
    if (!state.session) {
      startOrResetSession(frame.mNumber);
    } else if (!state.session.seenRunningFrame) {
      // 若此前是 0,1 下发后等待用户按主机实体启动键，则以首次收到运行帧的时刻重新校准本地计时起点
      state.session.startedAt = Date.now();
    }
    if (state.session) {
      state.session.seenRunningFrame = true;
      state.session.deviceSerial = frame.mNumber || state.session.deviceSerial;
      if (frame.currentUa !== null) state.session.currentSamples.push(frame.currentUa);
      if (frame.impedanceKohm !== null && frame.impedanceKohm < 99) {
        state.session.impedanceSamples.push(frame.impedanceKohm);
      }
      updateSessionStats();
      updateTimerDisplay();
    }
  } else if (frame.runState.code === 0 && state.session) {
    const elapsed = Math.floor((Date.now() - state.session.startedAt) / 1000);
    // 防止刚下发后还没切状态时收到的上一包空闲帧误判结束（给 4 秒缓冲）
    if (elapsed >= 4 && state.session.seenRunningFrame) {
      finalizeActiveSession('刺激完成');
    }
  }

  if (state.session && frame.runState.code === 4) {
    state.session.seenRunningFrame = true;
  }

  // 推送图表采样点（仅在非空闲或有实际电流/阻抗数值时绘制，避免待机全 0 占满曲线）
  const hasActiveTelemetry =
    frame.runState.code !== 0 ||
    (frame.currentUa !== null && frame.currentUa > 0) ||
    (frame.impedanceKohm !== null && frame.impedanceKohm > 0);
  if (frame.isFullFrame && hasActiveTelemetry) {
    const elapsedSec = state.session
      ? (Date.now() - state.session.startedAt) / 1000
      : state.frameCount;
    chart.push({
      t: elapsedSec,
      currentUa: frame.currentUa,
      impedanceKohm: frame.impedanceKohm,
    });
  }
}

function startOrResetSession(serial = '') {
  chart.clear();
  state.session = {
    startedAt: Date.now(),
    modeLabel: DOWNLINK_DEVICE_LABELS[state.deviceId] || 'tDCS',
    targetCurrentUa: state.currentUa,
    targetDurationSec: state.durationSec,
    deviceSerial: serial || state.lastFrame?.mNumber || '--',
    isSimulated: state.mode === 'simulator',
    currentSamples: [],
    impedanceSamples: [],
    seenRunningFrame: false,
  };
  startLocalTimer();
  updateSessionStats();
}

function finalizeActiveSession(note = '') {
  if (!state.session) return;
  const s = state.session;
  const endedAt = Date.now();
  const actualDurationSec = Math.max(0, Math.round((endedAt - s.startedAt) / 1000));

  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  const max = (arr) => (arr.length ? Math.max(...arr) : null);

  const avgCur = avg(s.currentSamples);
  const maxCur = max(s.currentSamples);
  const avgImp = avg(s.impedanceSamples);
  const maxImp = max(s.impedanceSamples);

  state.history = addHistoryRecord({
    startedAt: s.startedAt,
    endedAt,
    modeLabel: s.modeLabel,
    targetCurrentUa: s.targetCurrentUa,
    avgCurrentUa: avgCur !== null ? Math.round(avgCur) : null,
    maxCurrentUa: maxCur !== null ? Math.round(maxCur) : null,
    avgImpedanceKohm: avgImp !== null ? Number(avgImp.toFixed(1)) : null,
    maxImpedanceKohm: maxImp !== null ? Number(maxImp.toFixed(1)) : null,
    targetDurationSec: s.targetDurationSec,
    actualDurationSec,
    deviceSerial: s.deviceSerial,
    isSimulated: s.isSimulated,
    note,
  });

  state.session = null;
  stopLocalTimer();
  renderHistoryTable();
  toast('本次刺激已自动保存到历史记录', 'success');
}

function updateSessionStats() {
  if (!state.session) {
    $('statAvgCur').textContent = '-- μA';
    $('statMaxCur').textContent = '-- μA';
    $('statAvgImp').textContent = '-- kΩ';
    return;
  }
  const c = state.session.currentSamples;
  const r = state.session.impedanceSamples;
  $('statAvgCur').textContent = c.length ? `${Math.round(c.reduce((a, b) => a + b, 0) / c.length)} μA` : '-- μA';
  $('statMaxCur').textContent = c.length ? `${Math.round(Math.max(...c))} μA` : '-- μA';
  $('statAvgImp').textContent = r.length ? `${(r.reduce((a, b) => a + b, 0) / r.length).toFixed(1)} kΩ` : '-- kΩ';
}

function startLocalTimer() {
  stopLocalTimer();
  updateTimerDisplay();
  localTimerId = setInterval(updateTimerDisplay, 500);
}

function stopLocalTimer() {
  if (localTimerId) {
    clearInterval(localTimerId);
    localTimerId = null;
  }
  updateTimerDisplay();
}

function updateTimerDisplay() {
  const badge = $('badgeTimerMode');
  const card = $('cardTimer');
  if (!state.session) {
    $('valTimerRemain').textContent = formatDurationMMSS(state.durationSec);
    $('valTimerElapsed').textContent = '00:00';
    $('barTimer').style.width = '0%';
    badge.textContent = '待启动';
    badge.className = 'badge';
    card.classList.remove('state-active');
    return;
  }

  const elapsed = Math.floor((Date.now() - state.session.startedAt) / 1000);
  const target = state.session.targetDurationSec;
  const remain = Math.max(0, target - elapsed);
  const pct = target > 0 ? Math.min(100, (elapsed / target) * 100) : 0;

  const remainText = formatDurationMMSS(remain);
  $('valTimerRemain').textContent = remainText;
  $('dockTimer').textContent = `剩 ${remainText}`;
  $('valTimerElapsed').textContent = formatDurationMMSS(elapsed);
  $('barTimer').style.width = `${pct.toFixed(1)}%`;
  badge.textContent = remain === 0 ? '计时已满' : '计时中';
  badge.className = 'badge badge-good';
  card.classList.add('state-active');
}

function playWarningBeep() {
  if (!state.settings.highImpedanceSound) return;
  const now = Date.now();
  if (now - state.lastBeepAt < 4000) return;
  state.lastBeepAt = now;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.26);
    osc.onended = () => ctx.close();
  } catch {
    // 浏览器未交互前可能禁止自动发声
  }
}

// ============================================================
//  电子处方管理
// ============================================================

function renderQuickPresets() {
  const strip = $('quickPresetStrip');
  strip.innerHTML = '';
  for (const p of state.presets) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip';
    btn.textContent = `${p.name} · ${p.currentUa}μA / ${Math.round(p.durationSec / 60)}分`;
    btn.addEventListener('click', () => {
      applyPreset(p);
      toast(`已载入处方「${p.name}」`, 'info');
    });
    strip.appendChild(btn);
  }
}

function applyPreset(preset) {
  setCurrentUa(preset.currentUa);
  setDurationSec(preset.durationSec, true);
  if (state.settings.allowOtherModes && preset.deviceId) {
    state.deviceId = preset.deviceId;
    $('selectDeviceId').value = String(preset.deviceId);
  }
  updatePrescriptionPreview();
}

function renderPresetsGrid() {
  const grid = $('presetsGrid');
  grid.innerHTML = '';
  if (state.presets.length === 0) {
    grid.innerHTML = '<div class="empty-state">暂无保存的电子处方，可在上方新增。</div>';
    return;
  }

  for (const p of state.presets) {
    const card = document.createElement('div');
    card.className = 'preset-card';
    card.innerHTML = `
      <div>
        <div class="preset-card-title">${escapeHtml(p.name)}</div>
        <div class="preset-card-specs mono">${p.currentUa} μA (${(p.currentUa / 1000).toFixed(2)} mA) · ${Math.round(p.durationSec / 60)} 分钟 (${p.durationSec}s)</div>
        <div class="preset-card-note" style="margin-top: 6px;">${escapeHtml(p.note || '无备注')}</div>
      </div>
      <div class="conn-actions">
        <button class="btn btn-sm btn-primary" data-act="use" type="button">载入使用</button>
        <button class="btn btn-sm btn-outline" data-act="edit" type="button">编辑</button>
        <button class="btn btn-sm btn-ghost" data-act="del" type="button">删除</button>
      </div>
    `;

    card.querySelector('[data-act="use"]').addEventListener('click', () => {
      applyPreset(p);
      switchTab('control');
      toast(`已载入处方「${p.name}」`, 'success');
    });
    card.querySelector('[data-act="edit"]').addEventListener('click', () => {
      $('presetEditId').value = p.id;
      $('presetName').value = p.name;
      $('presetCurrent').value = String(p.currentUa);
      $('presetMinutes').value = String(Math.max(1, Math.round(p.durationSec / 60)));
      $('presetNote').value = p.note || '';
      $('btnPresetSubmit').textContent = '更新处方';
      $('btnPresetCancel').style.display = 'inline-flex';
      $('presetName').focus();
    });
    card.querySelector('[data-act="del"]').addEventListener('click', () => {
      state.presets = state.presets.filter((item) => item.id !== p.id);
      savePresets(state.presets);
      renderQuickPresets();
      renderPresetsGrid();
      toast(`已删除处方「${p.name}」`, 'info');
    });

    grid.appendChild(card);
  }
}

function handlePresetSubmit(e) {
  e.preventDefault();
  const editId = $('presetEditId').value;
  const name = $('presetName').value.trim();
  const currentUa = clampCurrent(Math.round(Number($('presetCurrent').value)));
  const durationSec = clampDuration(Math.round(Number($('presetMinutes').value) * 60));
  const note = $('presetNote').value.trim();

  if (!name) return;

  if (editId) {
    state.presets = state.presets.map((p) =>
      p.id === editId ? { ...p, name, currentUa, durationSec, note } : p
    );
    toast(`已更新处方「${name}」`, 'success');
  } else {
    state.presets.push({
      id: `preset-${Date.now()}`,
      name,
      deviceId: DOWNLINK_DEVICE_ID.TDCS,
      currentUa,
      durationSec,
      note,
    });
    toast(`已新增处方「${name}」`, 'success');
  }

  savePresets(state.presets);
  resetPresetForm();
  renderQuickPresets();
  renderPresetsGrid();
}

function resetPresetForm() {
  $('presetEditId').value = '';
  $('presetName').value = '';
  $('presetCurrent').value = '1000';
  $('presetMinutes').value = '20';
  $('presetNote').value = '';
  $('btnPresetSubmit').textContent = '保存处方';
  $('btnPresetCancel').style.display = 'none';
}

// ============================================================
//  历史记录与导出
// ============================================================

function renderHistoryTable() {
  const tbody = $('historyTableBody');
  const cardList = $('historyCardList');
  const empty = $('historyEmpty');
  const summary = $('historySummary');
  tbody.innerHTML = '';
  cardList.innerHTML = '';

  const totalMin = Math.round(
    state.history.reduce((sum, r) => sum + (Number(r.actualDurationSec) || 0), 0) / 60
  );
  summary.textContent = `共 ${state.history.length} 次记录 · 累计运行约 ${totalMin} 分钟`;

  if (state.history.length === 0) {
    empty.style.display = 'block';
    return;
  }
  empty.style.display = 'none';

  for (const r of state.history) {
    const startStr = r.startedAt ? new Date(r.startedAt).toLocaleString('zh-CN') : '--';
    const simBadge = r.isSimulated ? ' <span class="badge badge-warn">仿真</span>' : '';
    const avgCurStr = r.avgCurrentUa !== null && r.avgCurrentUa !== undefined ? `${r.avgCurrentUa}` : '--';
    const impStr =
      r.avgImpedanceKohm !== null && r.avgImpedanceKohm !== undefined
        ? `${r.avgImpedanceKohm} / ${r.maxImpedanceKohm ?? '--'} kΩ`
        : '--';
    const durStr = `${formatDurationMMSS(r.actualDurationSec)} / ${formatDurationMMSS(r.targetDurationSec)}`;

    // 桌面端表格行
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="mono">${escapeHtml(startStr)}${simBadge}</td>
      <td>${escapeHtml(r.modeLabel || 'tDCS')}</td>
      <td class="mono">${r.targetCurrentUa ?? '--'} / ${avgCurStr} μA</td>
      <td class="mono">${escapeHtml(impStr)}</td>
      <td class="mono">${escapeHtml(durStr)}</td>
      <td class="mono">${escapeHtml(r.deviceSerial || '--')}</td>
      <td>${escapeHtml(r.note || '')}</td>
      <td><button class="btn btn-sm btn-ghost" type="button">删除</button></td>
    `;
    tr.querySelector('button').addEventListener('click', () => {
      state.history = deleteHistoryRecord(r.id);
      renderHistoryTable();
    });
    tbody.appendChild(tr);

    // 手机端卡片项
    const card = document.createElement('div');
    card.className = 'history-card';
    card.innerHTML = `
      <div class="history-card-top">
        <div>
          <strong class="mono" style="font-size: 12px;">${escapeHtml(startStr)}</strong>${simBadge}
          <span class="badge" style="margin-left: 4px;">${escapeHtml(r.modeLabel || 'tDCS')}</span>
        </div>
        <button class="btn btn-sm btn-ghost" type="button">删除</button>
      </div>
      <div class="history-card-grid">
        <div class="history-kv"><span>设定/均值电流</span><strong class="mono">${r.targetCurrentUa ?? '--'}/${avgCurStr} μA</strong></div>
        <div class="history-kv"><span>平均/最高阻抗</span><strong class="mono">${escapeHtml(impStr)}</strong></div>
        <div class="history-kv"><span>实际/设定时长</span><strong class="mono">${escapeHtml(durStr)}</strong></div>
      </div>
      <div style="font-size: 12px; color: var(--text-muted); display: flex; justify-content: space-between; gap: 8px;">
        <span>设备号：<span class="mono">${escapeHtml(r.deviceSerial || '--')}</span></span>
        <span>${escapeHtml(r.note || '')}</span>
      </div>
    `;
    card.querySelector('button').addEventListener('click', () => {
      state.history = deleteHistoryRecord(r.id);
      renderHistoryTable();
    });
    cardList.appendChild(card);
  }
}

function handleExportCsv() {
  if (state.history.length === 0) {
    toast('当前没有可导出的历史记录', 'warn');
    return;
  }
  const csv = exportHistoryToCsv(state.history);
  downloadBlob(csv, `tDCS_MBM-IV101_历史记录_${dateStamp()}.csv`, 'text/csv;charset=utf-8');
  toast('已导出 CSV 文件', 'success');
}

function handleExportJson() {
  if (state.history.length === 0) {
    toast('当前没有可导出的历史记录', 'warn');
    return;
  }
  const json = JSON.stringify(state.history, null, 2);
  downloadBlob(json, `tDCS_MBM-IV101_历史记录_${dateStamp()}.json`, 'application/json;charset=utf-8');
  toast('已导出 JSON 文件', 'success');
}

async function downloadBlob(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType });

  // 安卓原生 WebView 优先调用系统分享面板或剪贴板兜底，避免 <a download> 静默无响应
  if (BleManager.isNativeCapacitor()) {
    try {
      const file = new File([blob], filename, { type: mimeType });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: filename });
        return;
      }
    } catch (err) {
      if (err?.name === 'AbortError') return;
    }
    try {
      await navigator.clipboard.writeText(content);
      toast(`已复制 ${filename} 内容到剪贴板，可粘贴保存`, 'success');
      return;
    } catch {
      // 继续尝试标准下载链接
    }
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function dateStamp() {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

// ============================================================
//  终端日志与 Toast
// ============================================================

function appendConsole(level, message) {
  const ts = new Date().toTimeString().slice(0, 8);
  const prefixMap = {
    tx: '→ TX',
    rx: '← RX',
    parsed: '◆ 解析',
    info: '· 信息',
    warn: '! 提醒',
    error: '✕ 错误',
  };
  const prefix = prefixMap[level] || '·';
  const plain = `[${ts}] ${prefix} ${message}`;
  state.logLines.push(plain);
  if (state.logLines.length > 500) {
    state.logLines.shift();
  }

  const box = $('consoleBox');
  if (!box) return;
  const line = document.createElement('div');
  line.className = 'log-line';
  line.innerHTML = `<span class="log-time">[${ts}]</span><span class="log-${level}">${escapeHtml(prefix)} ${escapeHtml(message)}</span>`;
  box.appendChild(line);

  while (box.childElementCount > 400) {
    box.removeChild(box.firstChild);
  }
  box.scrollTop = box.scrollHeight;
}

function toast(message, type = 'info') {
  const container = $('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s';
    setTimeout(() => el.remove(), 260);
  }, 3000);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

document.addEventListener('DOMContentLoaded', init);
