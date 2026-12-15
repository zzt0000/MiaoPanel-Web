(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const otaService = '0000221f-0000-1000-8000-00805f9b34fb';
  const timeService = '00001f10-0000-1000-8000-00805f9b34fb';
  const timeWrite = '00001f1f-0000-1000-8000-00805f9b34fb';
  const bundledVersion = document.documentElement.dataset.firmwareVersion;
  const asset = 'MiaoPanel-clock-calendar-v' + bundledVersion + '.bin';
  const maxBytes = 472 * 1024;
  let view = 'clock';
  let firmware = null;
  let firmwareName = '';
  let selection = 0;
  let loading = false;
  let operation = '';
  let choosing = false;
  let device = null;
  function status(id, message, error = false) {
    $(id).textContent = message;
    $(id).dataset.error = String(error);
  }

  function selectView(name) {
    view = name;
    const screen = name === 'clock';
    $('screen').hidden = !screen;
    $('deviceInfo').hidden = !screen;
    $('firmwarePicker').hidden = screen;
    $('serial').hidden = name !== 'serial';
    document.querySelectorAll('[data-view]').forEach(button => {
      button.setAttribute('aria-pressed', String(button.dataset.view === view));
    });

  }

  function controls() {
    const unavailable = !navigator.bluetooth || !window.isSecureContext;
    const linked = !!device?.gatt.connected;
    $('linkState').textContent = linked ? '蓝牙已连接 · ' + (device.name || '墨水屏') : '蓝牙未连接';
    $('unlink').hidden = !linked;
    $('unlink').disabled = choosing || !!operation;
    $('syncTime').disabled = unavailable || choosing || !!operation;
    $('firmware').disabled = !!operation;
    $('useBundled').disabled = !!operation || loading;
    publishPreviewConnection();
  }

  function setOperation(name) {
    operation = name;
    controls();
    document.dispatchEvent(new Event('miaopanel-operation'));
  }

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function inspect(buffer) {
    const bytes = new Uint8Array(buffer);
    if (bytes.length < 4096 || bytes.length > maxBytes) throw new Error('固件文件须介于 4 KiB 与 472 KiB。');
    const header = new DataView(buffer);
    if (header.getUint32(8, true) !== 0x544c4e4b || header.getUint32(0x18, true) !== bytes.length - 4) {
      throw new Error('文件头格式不符，请选择 MiaoPanel 原始构建产物。');
    }
    const bodySize = bytes.length - 4;
    if (crc32(bytes.subarray(0, bodySize)) !== header.getUint32(bodySize)) throw new Error('固件文件 CRC32 校验失败。');
    return bytes;
  }

  window.MiaoFirmware = {
    inspect, setOperation,
    get operation() { return operation; },
    get name() { return firmwareName; }
  };

  function setFirmware(value, name = '') {
    firmware = value;
    firmwareName = name;
    controls();
    document.dispatchEvent(new CustomEvent('miaopanel-firmware', { detail: value?.buffer || null }));
  }

  async function loadFirmware(name, read) {
    const token = ++selection;
    loading = true;
    setFirmware(null);
    status('firmwareStatus', '校验固件…');
    try {
      const buffer = await read();
      if (token !== selection) return;
      const bytes = inspect(buffer);
      setFirmware(bytes, name);
      status('firmwareStatus', `${name} · ${bytes.length.toLocaleString()} 字节 · CRC32 校验通过`);
    } catch (error) {
      if (token === selection) status('firmwareStatus', error.message, true);
    } finally {
      if (token === selection) loading = false;
      controls();
    }
  }

  function disconnect(event) {
    if (event.target !== device || event.target.gatt.connected) return;
    event.target.removeEventListener('gattserverdisconnected', disconnect);
    device = null;
    controls();
  }

  async function selectBluetoothDevice() {
    return device?.gatt.connected ? device : navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: 'MPP' }, { namePrefix: 'MiaoPanel' }, { services: [otaService] }],
      optionalServices: [otaService, timeService]
    });
  }

  async function connectDevice(selected) {
    const target = selected || await selectBluetoothDevice();
    device = target;
    target.addEventListener('gattserverdisconnected', disconnect);
    try {
      return target.gatt.connected ? target.gatt : await target.gatt.connect();
    } catch (error) {
      target.removeEventListener('gattserverdisconnected', disconnect);
      if (device === target) device = null;
      throw error;
    }
  }

  async function writeDeviceTime(characteristic) {
    const now = new Date();
    const seconds = Math.floor(now.getTime() / 1000) - now.getTimezoneOffset() * 60;
    const packet = new Uint8Array(10);
    const fields = new DataView(packet.buffer);
    packet[0] = 0xdd;
    fields.setUint32(1, seconds);
    fields.setUint16(5, now.getFullYear());
    packet.set([now.getMonth() + 1, now.getDate(), now.getDay() || 7], 7);
    await characteristic.writeValueWithResponse(packet);
    return now;
  }

  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

  async function runDeviceAction(field, action) {
    if (operation || choosing) return;
    choosing = true;
    controls();

    let target, phase = '选择设备';
    const report = message => { phase = message; status(field, message + '…'); };
    try {
      report(phase);
      target = await selectBluetoothDevice();
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          report('连接 ' + (target.name || '墨水屏') + '（' + (attempt + 1) + '/3）');
          const fresh = !target.gatt.connected;
          const gatt = await connectDevice(target);
          if (fresh) {
            report('等待蓝牙连接稳定');
            await delay([700, 1600, 3200][attempt]);
          }
          if (!gatt.connected) throw new DOMException('设备已断开', 'NetworkError');
          report('查找蓝牙服务 1F10');
          const service = await gatt.getPrimaryService(timeService);
          report('查找通信通道 1F1F');
          const channel = await service.getCharacteristic(timeWrite);
          await action(target, channel, report);
          return;
        } catch (e) {
          const transient = e.name === 'NetworkError' || e.name === 'InvalidStateError' ||
            e.name === 'NotFoundError' || /disconnect|GATT operation failed/i.test(e.message);
          if (!transient || attempt === 2 || operation) throw e;
          status(field, phase + '失败，正在重连同一台设备…');
          if (target.gatt.connected) target.gatt.disconnect();
          await delay(1200 * (attempt + 1));
        }
      }
    } catch (e) {
      status(field, !target && e.name === 'NotFoundError' ? '未选择蓝牙设备' :
        phase + '失败 · ' + e.name + ' · ' + e.message, true);
    } finally {
      // Keep GATT open across successful actions.
      choosing = false;
      controls();
    }
  }

  async function syncTime() {
    await runDeviceAction('clockStatus', async (target, channel, report) => {
      report('发送校时指令');
      const now = await writeDeviceTime(channel);
      status('clockStatus', '已发送校时 · ' + now.toLocaleString('zh-CN', { hour12: false }));
    });
  }

  document.querySelectorAll('[data-view]').forEach(button => {
    button.addEventListener('click', () => selectView(button.dataset.view));
  });
  $('chargePreview').addEventListener('click', event => {
    const button = event.currentTarget;
    const charging = button.getAttribute('aria-pressed') !== 'true';
    button.setAttribute('aria-pressed',String(charging));
    button.textContent = charging ? '停止模拟充电' : '模拟充电';
    preview.contentWindow.postMessage({charging},previewOrigin);
  });
  const preview = $('preview');
  const previewOrigin = location.origin === 'null' ? '*' : location.origin;
  function previewKey(key) {
    preview.contentWindow.postMessage({ previewKey: key }, previewOrigin);
  }
  function publishPreviewConnection() {
    $('preview').contentWindow?.postMessage({ previewConnected: !!device?.gatt.connected },
      location.origin === 'null' ? '*' : location.origin);
  }
  preview.addEventListener('load', publishPreviewConnection);
  window.addEventListener('message', event => {
    if (event.source !== preview.contentWindow || event.origin !== location.origin) return;
    const label = event.data?.previewLabel;
    if (['时钟', '日历', '夜间日历', '日历 · 日期选择', '设置'].includes(label)) $('previewLabel').textContent = label;
    if (typeof event.data?.previewHint === 'string') $('previewHint').textContent = event.data.previewHint;
  });

  function bindPreviewButton(id, shortKey, longKey) {
    const button = $(id);
    let held = false;
    let timer;
    let started;
    const stop = () => { clearTimeout(timer); started = undefined; };
    button.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      button.setPointerCapture(event.pointerId);
      held = false;
      started = performance.now();
      timer = setTimeout(() => { held = true; previewKey(longKey); }, 1000);
    });
    button.addEventListener('pointercancel', stop);
    button.addEventListener('pointerup', () => {
      if (!held && started !== undefined && performance.now() - started >= 1000) {
        held = true;
        previewKey(longKey);
      }
      stop();
    });
    button.addEventListener('click', () => {
      if (!held) previewKey(shortKey);
      held = false;
    });
  }
  bindPreviewButton('previewA', 'left', 'back');
  bindPreviewButton('previewConfirm', 'confirm', 'settings');
  bindPreviewButton('previewB', 'right', 'full');
  $('screen').addEventListener('keydown', event => {
    const key = { Escape: 'back', ArrowLeft: 'left', ArrowRight: 'right' }[event.key];
    if (key || (event.key === 'Enter' && event.shiftKey)) {
      event.preventDefault();
      previewKey(key || 'settings');
    }
  });
  $('unlink').addEventListener('click',()=>device?.gatt.disconnect());
  $('syncTime').addEventListener('click', syncTime);
  $('firmware').addEventListener('change', event => {
    const file = event.target.files[0];
    if (file) loadFirmware(file.name, () => file.arrayBuffer());
  });
  $('useBundled').addEventListener('click', () => {
    $('firmware').value = '';
    loadFirmware(asset, async () => {
      const manifestResponse = await fetch('firmware-release.json?v=' + bundledVersion, { cache: 'no-store' });
      if (!manifestResponse.ok) throw new Error('当前页面没有找到 v' + bundledVersion + ' 发布清单。');
      const manifest = await manifestResponse.json();
      if (manifest.version !== bundledVersion || manifest.file !== asset ||
          !Number.isInteger(manifest.bytes) || manifest.bytes < 4096 || manifest.bytes > maxBytes ||
          !/^[a-f0-9]{64}$/.test(manifest.sha256 || ''))
        throw new Error('网页版本与固件发布清单不匹配，请从最新成品入口打开。');
      const response = await fetch(asset, { cache: 'no-store' });
      if (!response.ok) throw new Error('未找到随包固件 ' + asset + '。');
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength !== manifest.bytes) throw new Error('随包固件大小与发布清单不一致。');
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
      const hash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
      if (hash !== manifest.sha256) throw new Error('随包固件 SHA-256 不匹配，已阻止使用。');
      return buffer;
    });
  });

  const local = ['127.0.0.1', 'localhost'].includes(location.hostname);
  $('originStatus').textContent = local ? `${location.host} · 本机` : (location.protocol === 'https:' ? 'HTTPS' : '请打开 HTTPS 网页');
  if (!navigator.bluetooth || !window.isSecureContext) {
    status('clockStatus', '蓝牙校时需要在 Edge 或 Chrome 中打开 HTTPS 网页。', true);
  }
  controls();
})();
