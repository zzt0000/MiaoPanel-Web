(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const otaService = '0000221f-0000-1000-8000-00805f9b34fb';
  const otaWrite = '0000331f-0000-1000-8000-00805f9b34fb';
  const timeService = '00001f10-0000-1000-8000-00805f9b34fb';
  const timeWrite = '00001f1f-0000-1000-8000-00805f9b34fb';
  const command = { begin: 0x60, data: 0x61, end: 0x62, apply: 0x63, status: 0x64, abort: 0x65 };
  const errors = ['成功', '格式或参数错误', '设备状态不符', '分块校验失败', 'Flash 回读校验失败', '整包校验失败', '固件超出范围'];
  const bundledVersion = document.documentElement.dataset.firmwareVersion;
  const asset = 'MiaoPanel-clock-calendar-v' + bundledVersion + '.bin';
  const maxBytes = 128 * 1024;
  let view = 'clock';
  let firmware = null;
  let firmwareName = '';
  let selection = 0;
  let loading = false;
  let operation = '';
  let choosing = false;
  let device = null;
  let ota = null;
  let chunk = 15;
  let pending = null;
  let dataError = null;
  let awaitingRestart = false;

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
    $('ota').hidden = name !== 'ota';
    $('serial').hidden = name !== 'serial';
    document.querySelectorAll('[data-view]').forEach(button => {
      button.setAttribute('aria-pressed', String(button.dataset.view === view));
    });

  }

  function controls() {
    const unavailable = !navigator.bluetooth || !window.isSecureContext;
    const linked = !!device?.gatt.connected;
    $('linkState').textContent = linked ? '蓝牙已连接 · ' + (device.name || '墨水屏') : '蓝牙未连接';
    $('unlink').hidden = !linked || !!ota;
    $('unlink').disabled = choosing || !!operation;
    $('diag').disabled = unavailable || choosing || !!operation;
    $('readFlash').disabled = unavailable || choosing || !!operation;
    $('syncTime').disabled = unavailable || choosing || !!operation;
    $('otaConnect').disabled = unavailable || choosing || !!operation;
    $('otaStart').disabled = !ota || !firmware || choosing || !!operation;
    $('otaConnect').textContent = ota ? '断开蓝牙' : linked ? '启用当前设备 OTA' : '选择蓝牙设备';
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

  function crc16(bytes) {
    let crc = 0xffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xa001 : 0);
    }
    return crc;
  }

  function inspect(buffer) {
    const bytes = new Uint8Array(buffer);
    if (bytes.length < 4096 || bytes.length > maxBytes) throw new Error('固件文件须介于 4 KiB 与 128 KiB，旧的 175,652 字节发布包不适用。');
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
    const applying = awaitingRestart;
    awaitingRestart = false;
    pending?.reject(new DOMException('蓝牙已断开', 'NetworkError'));
    ota?.removeEventListener('characteristicvaluechanged', onNotify);
    ota = null;
    device = null;
    if (!applying && !operation) status('otaStatus', '蓝牙已断开');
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

  function onNotify(event) {
    const value = event.target.value;
    if (value.byteLength < 2) return;
    const code = value.getUint8(0);
    const result = value.getUint8(1);
    if (code === command.data && result) dataError = new Error(errors[result] || `设备错误 ${result}`);
    if (pending?.code === code && (code !== command.status || value.byteLength === 10)) pending.resolve(result);
  }

  async function request(bytes, timeout = 5000, characteristic = ota) {
    if (!characteristic) throw new Error('蓝牙已断开');
    let timer;
    const reply = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('等待设备应答超时')), timeout);
      pending = { code: bytes[0], resolve, reject };
    });
    try {
      const [, result] = await Promise.all([characteristic.writeValueWithResponse(bytes), reply]);
      if (bytes[0] !== command.status && result !== 0) throw new Error(errors[result] || `设备错误 ${result}`);
      return result;
    } finally {
      clearTimeout(timer);
      pending = null;
    }
  }

  // Only the read-only handshake can be replayed. A new connection needs
  // new GATT objects, including a fresh notification subscription.
  async function connectOta() {
    if (choosing || operation) return;
    if (ota) {
      device?.gatt.disconnect();
      return;
    }
    choosing = true;
    controls();
    let target, phase = '选择蓝牙设备';
    try {
      status('otaStatus', '请选择墨水屏设备…');
      target = await selectBluetoothDevice();
      for (let attempt = 0; attempt < 3; attempt++) {
        let ch;
        const report = step => {
          phase = step;
          status('otaStatus', (target.name || 'MiaoPanel') + ' · ' + step + '（' + (attempt + 1) + '/3）…');
        };
        const checkLink = () => {
          if (device !== target || !target.gatt.connected)
            throw new DOMException('设备已断开', 'NetworkError');
        };
        try {
          report('连接蓝牙');
          const gatt = await connectDevice(target);
          report('等待连接稳定');
          await delay([700, 1600, 3200][attempt]);
          checkLink();
          report('读取 OTA 服务 221F');
          const service = await gatt.getPrimaryService(otaService);
          checkLink();
          report('读取 OTA 通道 331F');
          ch = await service.getCharacteristic(otaWrite);
          checkLink();
          report('开启 OTA 通知');
          ch.addEventListener('characteristicvaluechanged', onNotify);
          await ch.startNotifications();
          checkLink();
          report('确认 OTA 状态');
          for (let n = 0; n < 2; n++) {
            try {
              await request(Uint8Array.of(command.status), 3000, ch);
              break;
            } catch (error) {
              checkLink();
              if (n || error.message !== '等待设备应答超时') throw error;
            }
          }
          checkLink();
          report('检测传输包大小');
          chunk = 15;
          // After a dropped link use the baseline packet size on reconnect.
          if (!attempt) {
            for (const size of [244, 180, 120, 60]) {
              const probe = new Uint8Array(size);
              probe[0] = command.status;
              try {
                await request(probe, 650, ch);
                chunk = size - 5;
                break;
              } catch (error) {
                checkLink();
                if (/disconnect/i.test(error.message)) throw error;
              }
            }
          }
          checkLink();
          ota = ch;
          status('otaStatus', '已连接 ' + (target.name || 'MiaoPanel') + ' · 单包数据 ' + chunk + ' 字节');
          return;
        } catch (error) {
          ch?.removeEventListener('characteristicvaluechanged', onNotify);
          target.removeEventListener('gattserverdisconnected', disconnect);
          if (device === target) device = null;
          if (target.gatt.connected) target.gatt.disconnect();
          const transient = ['NetworkError','InvalidStateError','NotFoundError'].includes(error.name) ||
            /disconnect|GATT operation failed|等待设备应答超时|蓝牙已断开/i.test(error.message);
          if (!transient || attempt === 2 || operation) throw error;
          status('otaStatus', phase + '失败，正在重连同一台设备…');
          await delay(1200 * (attempt + 1));
          if (operation) throw new Error('其他操作已开始');
        }
      }
    } catch (error) {
      status('otaStatus', !target && error.name === 'NotFoundError' ? '已取消选择设备' :
        phase + '失败 · ' + error.message + ' · 未开始升级', true);
    } finally {
      choosing = false;
      controls();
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
          if (!transient || attempt === 2 || ota || operation) throw e;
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

  function queryId(target, channel, listeners, cmd = 0xf3) {
    let timer, onData, onLoss, received = false;
    const response = new Promise((resolve, reject) => {
      onData = event => {
        const data = event.target.value;
        if (cmd === 0x78) {
          if (data.byteLength === 18 && data.getUint8(0) === cmd)
            resolve(Array.from(new Uint8Array(data.buffer,data.byteOffset,18)));
          return;
        }
        if (data.byteLength === 3 && data.getUint16(0) === 0x5258 && data.getUint8(2) === 0xf3) received = true;
        const line = new TextDecoder().decode(data).trim();
        if (line === 'FLASH: EPD busy') resolve('屏幕忙');
        if (/^JID [0-9a-f]{2} [0-9a-f]{2} [0-9a-f]{2}$/i.test(line))
          resolve(line.slice(4).toUpperCase());
      };
      onLoss = () => reject(new DOMException('蓝牙已断开', 'NetworkError'));
      for (const ch of listeners) ch.addEventListener('characteristicvaluechanged', onData);
      target.addEventListener('gattserverdisconnected', onLoss);
      timer = setTimeout(() => resolve(received ? '已收指令但无 ID' : '应答超时'), 3500);
    });
    return Promise.all([response, channel.writeValueWithResponse(Uint8Array.of(cmd))])
      .then(([id]) => id).finally(() => {
        clearTimeout(timer);
        for (const ch of listeners) ch.removeEventListener('characteristicvaluechanged', onData);
        target.removeEventListener('gattserverdisconnected', onLoss);
      });
  }

  async function readFlash(internal = false) {
    await runDeviceAction(internal ? 'diagStatus' : 'flashStatus', async (target, channel, report) => {
      const listeners = [];
      try {
        report('开启蓝牙通知');
        for (const get of [async () => channel, async () => ota ||
            (await target.gatt.getPrimaryService(otaService)).getCharacteristic(otaWrite)]) {
          try {
            const ch = await get();
            if (ch !== ota) await ch.startNotifications();
            listeners.push(ch);
          } catch (err) {
            if (!target.gatt.connected || (!listeners.length && err.name === 'SecurityError')) throw err;
          }
        }
        if (!listeners.length) throw new DOMException('两个通知通道都不可用', 'NetworkError');
        if (internal) {
          report('读取内部 Flash 和屏幕状态');
          const d = await queryId(target, channel, listeners, 0x78);
          if (!Array.isArray(d)) return status('diagStatus','诊断无应答，请确认已刷入 v1.2.2 并重试。',true);
          const ids = [1,4,7].map(i=>d.slice(i,i+3).map(v=>v.toString(16).padStart(2,'0')).join(' ').toUpperCase());
          const valid = new Set(ids).size===1 && d[1]!==0 && d[1]!==255 && d[3]>=16 && d[3]<=25;
          const capacity = valid ? '按容量码推测 ' + 2**(d[3]-10) + ' KiB' : '容量未知';
          const state = d[15]&2 ? '刷新中' : d[11] ? 'BUSY 超时' : d[12] ? '底图就绪' : '底图未就绪';
          status('diagStatus', '内部 ID × 3 · '+ids.join(' / ')+' · '+capacity+
            '。局刷'+(d[15]&1?'开启':'关闭')+' · 最近指令'+(['未知','全刷','局刷'][d[10]]||'未知')+
            ' · '+state+' · '+d[13]+'/'+d[14]+' · '+(d[16]+256*d[17])+' ms', !valid || !!d[11]);
          return;
        }
        const results = [];
        for (let n = 1; n <= 3; n++) {
          report('读取外置 Flash（' + n + '/3）' + (results.length ? ' · ' + results.join(' / ') : ''));
          if (n > 1) await delay(1200);
          if (!target.gatt.connected) throw new DOMException('设备已断开', 'NetworkError');
          results.push(await queryId(target, channel, listeners));
        }
        const samples = results.filter(id => /^[0-9A-F]{2} /.test(id));
        const id = samples[0];
        const stable = samples.length >= 2 && new Set(samples).size === 1 && !/^(00|FF) /.test(id);
        const summary = stable ? flashCapacity(id) :
          results.every(v => v === '00 00 00') ? '蓝牙已应答，芯片 ID 连续全零，本机容量未验证' :
          results.every(v => v === '屏幕忙') ? '请等屏幕刷新完成后重试' : '未取得一致的有效 ID，本机容量未验证';
        status('flashStatus', (target.name || '墨水屏') + ' · ' + results.join(' / ') + ' · ' + summary, !stable);
      } finally {
        for (const ch of listeners)
          if (ch !== ota && target.gatt.connected) await ch.stopNotifications().catch(() => {});
      }
    });
  }

  function flashCapacity(id) {
    const code = parseInt(id.slice(-2), 16);
    if (!/^(EF 40|C8 40|C2 20|85 60|0B 40|68 40) /.test(id) || code < 16 || code > 25)
      return '容量待查，请保留此 ID';
    const bytes = 2 ** code;
    return '按常见容量码估算约 ' + (bytes >= 1048576 ? bytes / 1048576 + ' MiB' : bytes / 1024 + ' KiB');
  }

  async function syncTime() {
    await runDeviceAction('clockStatus', async (target, channel, report) => {
      report('发送校时指令');
      const now = await writeDeviceTime(channel);
      status('clockStatus', '已发送校时 · ' + now.toLocaleString('zh-CN', { hour12: false }));
    });
  }

  async function upgrade() {
    if (!ota || !device?.gatt.connected || !firmware || choosing || operation) return;
    if (!confirm('确认蓝牙升级\n固件 ' + firmwareName + '\n请保持设备供电。')) return;
    const bytes = firmware;
    setOperation('ota');
    let applying = false;
    try {
      dataError = null;
      $('otaProgress').value = 0;
      status('otaStatus', '准备暂存区…');
      const begin = new Uint8Array(9);
      const fields = new DataView(begin.buffer);
      begin[0] = command.begin;
      fields.setUint32(1, bytes.length, true);
      fields.setUint32(5, crc32(bytes), true);
      await request(begin, 15000);

      for (let offset = 0, seq = 0; offset < bytes.length; offset += chunk, seq++) {
        if (!ota || dataError) throw dataError || new Error('蓝牙已断开');
        const part = bytes.subarray(offset, offset + chunk);
        const packet = new Uint8Array(part.length + 5);
        const header = new DataView(packet.buffer);
        packet[0] = command.data;
        header.setUint16(1, seq, true);
        packet.set(part, 3);
        header.setUint16(packet.length - 2, crc16(packet.subarray(1, -2)), true);
        await ota.writeValueWithResponse(packet);
        const sent = offset + part.length;
        if (seq % 16 === 0 || sent === bytes.length) {
          $('otaProgress').value = 95 * sent / bytes.length;
          status('otaStatus', `已发送 ${sent.toLocaleString()} / ${bytes.length.toLocaleString()} 字节`);
        }
      }

      if (dataError) throw dataError;
      status('otaStatus', '设备正在校验暂存镜像…');
      await request(Uint8Array.of(command.end), 30000);
      applying = true;
      awaitingRestart = true;
      status('otaStatus', '正在请求应用新固件…');
      await request(Uint8Array.of(command.apply));
      $('otaProgress').value = 100;
      status('otaStatus', '设备已确认应用指令。重启后请核对墨水屏显示。');
    } catch (error) {
      if (!applying && ota) await request(Uint8Array.of(command.abort), 1200).catch(() => {});
      status('otaStatus', applying ? `应用结果待确认：${error.message}` : `升级中止：${error.message}`, true);
    } finally {
      setOperation('');
    }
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
    if (['时钟', '日历', '日历 · 日期选择', '设置'].includes(label)) $('previewLabel').textContent = label;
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
  $('diag').addEventListener('click',()=>readFlash(true));
  $('readFlash').addEventListener('click',()=>readFlash(false));
  $('syncTime').addEventListener('click', syncTime);
  $('otaConnect').addEventListener('click', connectOta);
  $('otaStart').addEventListener('click', upgrade);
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
    status('otaStatus', '当前浏览器或网页地址不支持 Web Bluetooth。', true);
  }
  controls();
})();
