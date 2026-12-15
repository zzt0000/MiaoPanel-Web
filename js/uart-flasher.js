(() => {
"use strict";
const dashboard = !!document.querySelector("[data-panel-serial]");
var firmwareArray = null;
var uartOperationActive = false;
const SERIAL_MAX_FIRMWARE_SIZE = 0x76000;
var $ = function(id) {
	return document.getElementById(id);
}
const connect = $('butOpen');
const fwriter = $('butWrite');
const swrite = $('swrite');
const bunlock = $('butUnlock');
const berase = $('butErase');
const breset = $('butReset');
const ubaud = $('ubaud');
const uatime = $('uatime');

connect.opened = false;
function updateUartControls() {
    const opened = connect.opened === true;
    const locked = uartOperationActive || (dashboard && window.MiaoFirmware.operation === 'ota');
    for (const button of [bunlock, berase, breset, $('pulseReset')]) {
        if (button) button.disabled = !opened || locked;
    }
    fwriter.disabled = !opened || !firmwareArray || locked;
    connect.disabled = !navigator.serial || locked;
    ubaud.disabled = opened || locked;
    uatime.disabled = locked;
}
function log(data) {
	const container = $("slog");
	const line = document.createElement('div');
	line.textContent = new Date().toLocaleTimeString() + ": " + String(data);
	container.appendChild(line);
	container.scrollTop = container.scrollHeight;
	while (container.childNodes.length > 200) container.removeChild(container.firstChild);
}
$('butClrlog')?.addEventListener('click', () => { $('slog').textContent = ''; });
function delay(ms) {
	return new Promise(resolve => {
		setTimeout(resolve, ms);
	});
}
function hex(number, length) {
	var str = (number.toString(16)).toUpperCase();
	while (str.length < length) str = '0' + str;
	return str;
}

function firmwareSizeFromHeader(buffer) {
	if (buffer.byteLength < 0x1c) return 0;
	return new DataView(buffer).getUint32(0x18, true) + 4;
}

function validateFirmwareImage(buffer) {
    if (dashboard) {
        try {
            window.MiaoFirmware.inspect(buffer);
            return '';
        } catch (error) {
            return error.message;
        }
    }
	const size = buffer.byteLength;
	const magic = size >= 12 ? new DataView(buffer).getUint32(8, true) : 0;
	const declaredSize = firmwareSizeFromHeader(buffer) >>> 0;

	if (size < 0x1c || magic !== 0x544c4e4b) {
		return '所选文件不是 Telink 固件 .bin 文件。';
	}
	if (declaredSize === 0 || declaredSize > size || declaredSize !== size) {
		return '固件头部长度与文件大小不一致，请使用官方生成的 .bin 文件。';
	}
	if (size > SERIAL_MAX_FIRMWARE_SIZE) {
		return '固件超过串口刷写上限 472 KiB，会覆盖 SDK 数据或用户设置区。';
	}
	return '';
}
function sws_wr_addr(addr, data) {
	let d = new Uint8Array(10);
	let h = new Uint8Array([0x5a, (addr>>16)&0xff, (addr>>8)&0xff, addr & 0xff, 0x00]);
	let pkt = new Uint8Array((data.byteLength+6)*10);
	d[0] = 0x80;
	d[9] = 0xfe;
	h.forEach((el,n) => {
		let m = 0x80;
		let idx = 1;
		do {
			if((el & m) != 0) d[idx] = 0x80;
			else d[idx] = 0xfe;
			idx += 1; m >>= 1;
		} while(m != 0);
		pkt.set(d, n*10);
		d[0] = 0xfe;
	});
	data.forEach((el,n) => {
		let m = 0x80;
		let idx = 1;
		do {
			if((el & m) != 0) d[idx] = 0x80;
			else d[idx] = 0xfe;
			idx += 1; m >>= 1;
		} while(m != 0);
		pkt.set(d, (n+5)*10);
	});
	d.fill(0x80,0,9);
	pkt.set(d, (data.byteLength+5)*10);
	return pkt;
}
async function FlashByteCmd(cmd) {
	await serialController.write_raw(sws_wr_addr(0x0d, new Uint8Array([0x00])));
	return await serialController.write_raw(sws_wr_addr(0x0c, new Uint8Array([cmd & 0xff, 0x01])));
}
async function FlashWriteEnable() {
	return FlashByteCmd(0x06);
}
async function FlashWakeUp() {
	return FlashByteCmd(0xab);
}
async function FlashWriteStatus(value) {
	await FlashWriteEnable();
	await serialController.write_raw(sws_wr_addr(0x0d, new Uint8Array([0x00])));
	await serialController.write_raw(sws_wr_addr(0x0c, new Uint8Array([0x01])));
	await serialController.write_raw(sws_wr_addr(0x0c, new Uint8Array([value & 0xff, 0x01])));
	return await delay(3);
}
async function FlashUnlock() {
	return FlashWriteStatus(0);
}
async function FlashEraseAll() {
	return FlashByteCmd(0x60);
}
async function WriteFifo(addr, data) {
	await serialController.write_raw(sws_wr_addr(0x00b3, new Uint8Array([0x80])));
	await serialController.write_raw(sws_wr_addr(addr, data));
	return await serialController.write_raw(sws_wr_addr(0x00b3, new Uint8Array([0x00])));
}
async function SectorErase(addr) {
	await FlashWriteEnable();
	await serialController.write_raw(sws_wr_addr(0x0d, new Uint8Array([0x00])));
	await serialController.write_raw(sws_wr_addr(0x0c, new Uint8Array([0x20])));
	await serialController.write_raw(sws_wr_addr(0x0c, new Uint8Array([(addr >> 16) & 0xff])));
	await serialController.write_raw(sws_wr_addr(0x0c, new Uint8Array([(addr >> 8) & 0xff])));
	await serialController.write_raw(sws_wr_addr(0x0c, new Uint8Array([addr & 0xff, 0x01])));
	return await delay(300);
}
async function WriteFlashBlk(addr, data) {
	await FlashWriteEnable();
	await serialController.write_raw(sws_wr_addr(0x0d, new Uint8Array([0x00])));
	let blk = new Uint8Array(4 + data.byteLength);
	blk[0] = 0x02;
	blk[1] = (addr >> 16) & 0xff;
	blk[2] = (addr >> 8) & 0xff
	blk[3] = addr & 0xff;
	blk.set(data, 4);
	await WriteFifo(0x0c, blk);
	await serialController.write_raw(sws_wr_addr(0x0d, new Uint8Array([0x01])));
	return await delay(10);
}
async function SoftResetMSU() {
	return await serialController.write_raw(sws_wr_addr(0x06f, new Uint8Array([0x20])));
}
async function Activate(tim) {
	tim = Math.max(0, Number(tim) || 0);
	let blk = sws_wr_addr(0x0602, new Uint8Array([0x05]));
	let s = 'Reset DTR/RTS (100 ms)';
	   	swrite.textContent = s;
	log(s);
	await serialController.reset(100);
	await SoftResetMSU();
	s = 'Activate ('+(tim/1000.0)+' sec)...';
		swrite.textContent = s;
	log(s);
	let t = new Date().getTime();
	let pulseCount = 0;
	while(new Date().getTime() - t < tim) {
		await serialController.write_raw(blk);
		if ((++pulseCount & 0x0f) === 0) await delay(0);
	}
	await serialController.write_raw(sws_wr_addr(0x00b2, new Uint8Array([55])));
	await serialController.write_raw(blk);
	return await FlashWakeUp();
}
async function FlashWrite() {
	if(firmwareArray == null || connect.opened == false)
		return;
	const validationError = validateFirmwareImage(firmwareArray);
	if (validationError) throw new Error(validationError);
	let t = new Date().getTime();
	await Activate(uatime.value);
	log('Write ' + firmwareArray.byteLength + ' bytes in to Flash...');
	let len = firmwareArray.byteLength;
	if(len > 0) {
		await FlashWriteStatus(0);
		await FlashWriteStatus(0);
	}
	let addr = 0;
	let sblk = 256;
	while(len > 0) {
	    if((addr & 0x0fff) == 0) {
	    	let s = Math.floor(addr / (firmwareArray.byteLength * 1.0) * 100) + '% Flash Sector Erase at 0x'+hex(addr, 6);
	    	swrite.textContent = s;
	    	await SectorErase(addr);
	    }
		if(len < sblk) sblk = len;
    	let s = Math.floor(addr / (firmwareArray.byteLength * 1.0) * 100) + '% Flash Write '+sblk+' bytes at 0x'+hex(addr, 6);
    	swrite.textContent = s;
		await WriteFlashBlk(addr, new Uint8Array(firmwareArray.slice(addr, addr + sblk)));
		addr += sblk;
		len -= sblk;
	}
    await SoftResetMSU();
    swrite.textContent = dashboard ? '写入指令已发送，请核对设备是否重启和显示是否正常。' : '已发送写入和复位指令';
    log('发送完成，用时 ' + ((Date.now() - t) / 1000).toFixed(1) + ' 秒。此串口流程未回读 Flash。');
}
async function runUartOperation(action) {
    if (uartOperationActive || (dashboard && window.MiaoFirmware.operation)) return;
    uartOperationActive = true;
    if (dashboard) window.MiaoFirmware.setOperation('serial');
    updateUartControls();
    try {
        await action();
    } catch (error) {
        log('操作失败：' + error.message);
        swrite.textContent = '操作失败：' + error.message;
    } finally {
        uartOperationActive = false;
        if (dashboard) window.MiaoFirmware.setOperation('');
        updateUartControls();
    }
}

connect.addEventListener('click', async () => {
    connect.disabled = true;
    try {
        if (connect.opened) await serialController.close();
        else await serialController.open();
    } catch (error) {
        swrite.textContent = '串口连接失败：' + error.message;
        log(swrite.textContent);
    } finally {
        updateUartControls();
    }
});

$('pulseReset')?.addEventListener('click', () => runUartOperation(async () => {
    swrite.textContent = '正在发送 RTS 复位脉冲…';
    try {
        await serialController.port.setSignals({requestToSend:true});
        await delay(200);
    } finally {
        await serialController.port.setSignals({requestToSend:false});
    }
    swrite.textContent = '已发送 RTS 脉冲，未写入固件。请观察屏幕 15 秒，确认是否重启。';
    log(swrite.textContent);
}));

fwriter.addEventListener('click', () => {
    if (!dashboard || window.confirm('确认串口升级\n固件 ' + window.MiaoFirmware.name + '\n请确认 SWire 接线并保持设备供电。'))
        runUartOperation(FlashWrite);
});

bunlock?.addEventListener('click', () => runUartOperation(async () => {
    await Activate(uatime.value);
    await FlashUnlock();
    await delay(3500);
    log('已发送写保护解除指令。');
}));
berase?.addEventListener('click', () => runUartOperation(async () => {
    const accepted = typeof requestConfirmation === 'function'
        ? await requestConfirmation('擦除整片 Flash？此操作不可撤销。', '确认整片擦除', true)
        : window.confirm('擦除整片 Flash？此操作不可撤销。');
    if (!accepted) return;
    await Activate(uatime.value);
    await FlashUnlock();
    await FlashWriteEnable();
    await FlashEraseAll();
    await delay(3500);
    swrite.textContent = '整片擦除指令已发送';
}));
breset?.addEventListener('click', () => runUartOperation(async () => {
    await Activate(uatime.value);
    await SoftResetMSU();
    swrite.textContent = '复位指令已发送';
}));

if (dashboard) {
    document.addEventListener('miaopanel-firmware', event => {
        firmwareArray = event.detail;
        updateUartControls();
    });
    document.addEventListener('miaopanel-operation', updateUartControls);
} else {
    const input = $('file');
    input.addEventListener('change', async () => {
        const file = input.files[0];
        firmwareArray = null;
        updateUartControls();
        if (!file) return;
        try {
            const buffer = await file.arrayBuffer();
            if (input.files[0] !== file) return;
            const error = validateFirmwareImage(buffer);
            if (error) throw new Error(error);
            firmwareArray = buffer;
            log('固件已选择：' + firmwareArray.byteLength + ' 字节');
        } catch (error) {
            swrite.textContent = error.message;
            log('固件加载失败：' + error.message);
        } finally {
            updateUartControls();
        }
    });
}

class SerialController {
	constructor() {
		this.port = null;
		this.writer = null;
		this.handleDisconnect = this.handleDisconnect.bind(this);
		if ('serial' in navigator) navigator.serial.addEventListener('disconnect', this.handleDisconnect);
	}

	handleDisconnect(event) {
		const disconnectedPort = event.port || event.target;
		if (!this.port || (disconnectedPort !== this.port && event.target !== this.port)) return;
		try { if (this.writer) this.writer.releaseLock(); } catch (_) {   }
		this.writer = null;
		this.port = null;
		connect.opened = false;
		connect.value = '打开串口';
		swrite.textContent = '串口已断开';
		log('USB-COM 已断开。');
		updateUartControls();
	}

    async open() {
        const port = await navigator.serial.requestPort();
        try {
            await port.open({ baudRate: Number(ubaud.value), bufferSize: 240 });
            await port.setSignals({ dataTerminalReady: false, requestToSend: false });
            this.writer = port.writable.getWriter();
        } catch (error) {
            await port.close().catch(() => {});
            throw error;
        }
        this.port = port;
        connect.value = '关闭串口';
        connect.opened = true;
        swrite.textContent = '串口已打开，等待写入。';
        log(swrite.textContent);
    }
	async write_raw(data) {
		if (!this.writer || !connect.opened) throw new Error('串口未打开');
		return await this.writer.write(data);
	}
	async reset(t_ms) {
		await this.port.setSignals({dataTerminalReady: true, requestToSend: true});
		await delay(t_ms);
		return await this.port.setSignals({dataTerminalReady: false, requestToSend: false});
	}
    async close() {
        if (!this.port) return;
        const port = this.port;
        this.writer?.releaseLock();
        this.writer = null;
        this.port = null;
        connect.opened = false;
        connect.value = '打开串口';
        await port.close();
        swrite.textContent = '串口已关闭。';
        log(swrite.textContent);
    }
}
const serialController = new SerialController();
if (!navigator.serial) swrite.textContent = '当前浏览器或网页地址不支持 Web Serial，请使用 Edge 或 Chrome 打开 HTTPS 网页。';
updateUartControls();
})();
