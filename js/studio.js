// Content pages use the same vertical 1-bit layout as OneBitDisplay.
(() => {
'use strict';
const $=id=>document.getElementById(id), app=window.MiaoContent;
const canvas=$('paper'), ctx=canvas.getContext('2d',{willReadFrequently:true});
let photo,weather,autoTarget,fetching=false,busy=false,seq=0;
const kind=()=>$('kind').selectedIndex;
const say=(id,msg,error=false)=>app.status(id,msg,error);
const title=()=> $('kind').selectedOptions[0].text;
const epoch=d=>Date.UTC(d.getFullYear(),d.getMonth(),d.getDate())/86400000;
const metrics=panelInk(ctx);
function text(c,s,y,size=12,x=125,align='center',max=234){
  const width=metrics.measure(s);
  if(!width)return;
  const zoom=Math.min(size/12,max/width);
  const w=Math.round(width*zoom);
  const left=align==='left'?x:align==='right'?x-w:x-Math.floor(w/2);
  const tile=document.createElement('canvas');
  tile.width=width;tile.height=16;
  const image=tile.getContext('2d');
  panelInk(image).text(s,0,2,c.fillStyle!=='#ffffff');
  c.imageSmoothingEnabled=false;
  c.drawImage(tile,left,y-Math.round(8*zoom),w,Math.round(16*zoom));
}
function number(c,n,x,y,w,h,unit){
  const digits=String(Math.abs(n)), ink=panelInk(c);
  let left=Math.floor(x-(digits.length*w+16+(n<0?14:0))/2);
  if(n<0){ink.rect(left,y+Math.floor(h/2)-1,12,3);left+=14;}
  for(const d of digits){ink.drawDigit(Number(d),left,y,w,h);left+=w;}
  ink.text(unit,left+4,y+h-14);
}
function mono(c,dither,bias=0){
  const im=c.getImageData(0,0,250,128), a=im.data, v=new Float32Array(32000);
  for(let i=0;i<v.length;i++)v[i]=a[i*4]*.299+a[i*4+1]*.587+a[i*4+2]*.114+bias;
  const bits=new Uint8Array(4000);
  for(let i=0;i<v.length;i++){
    const x=i%250,y=Math.floor(i/250),w=v[i]>=145?255:0;
    if(!w) bits[(y>>3)*250+x]|=1<<(y&7);
    a[4*i]=a[4*i+1]=a[4*i+2]=w;
    if(dither){
      const e=(v[i]-w)/16;
      if(x<249)v[i+1]+=e*7;
      if(y<127){if(x)v[i+249]+=e*3;v[i+250]+=e*5;if(x<249)v[i+251]+=e;}
    }
  }
  c.putImageData(im,0,0);return bits;
}
function compose(k,preview){
  const c=preview?ctx:document.createElement('canvas').getContext('2d');
  c.canvas.width=250;c.canvas.height=128;
  c.fillStyle='white';c.fillRect(0,0,250,128);c.fillStyle='black';
  let day=0;
  if(k===0){
    if(!photo)throw Error('选择一张照片');
    const scale=($('crop').selectedIndex?Math.min:Math.max)(250/photo.width,128/photo.height);
    const w=photo.width*scale,h=photo.height*scale;
    c.drawImage(photo,(250-w)/2,(128-h)/2,w,h);
  }else if(k===1){
    const s=$('words').value.trim(),z=+$('textSize').value;
    if(!s)throw Error('输入想说的话');
    const rows=[];
    for(const paragraph of s.split('\n')){
      let line='';
      for(const ch of paragraph){
        if(metrics.measure(line+ch)*z/12>234){rows.push(line);line='';}
        line+=ch;
      }
      rows.push(line);
    }
    if(rows.length*(z+4)>124)throw Error('文字放不下，请缩小字号或删减');
    if($('invert').checked){c.fillRect(0,0,250,128);c.fillStyle='white';}
    rows.forEach((r,i)=>text(c,r,64+(i-(rows.length-1)/2)*(z+4),z,$('align').checked?8:125,$('align').checked?'left':'center'));
  }else if(k===2){
    const d=$('eventDate'),name=$('eventName').value.trim();
    if(!name||!d.value||!d.validity.valid)throw Error('填写名称和日期');
    day=d.valueAsNumber/86400000;
    if(metrics.measure(name)>36)throw Error('名称最多 3 个汉字');
    const delta=day-epoch(new Date());
    if(delta<0)throw Error('请选择今天或未来日期');
    const ink=panelInk(c);
    if(!preview){
      ink.centered(name,18,0);
      const bits=mono(c,false);
      bits.set([67,68,50,51],40);
      return {bits,day};
    }
    text(c,name,20,24);
    if(delta)number(c,delta,125,42,delta>9999?32:38,44,'天');
    else text(c,'今天',64,24);
    text(c,'时钟和日历 · '+d.value,108);
  }else{
    if(!weather)throw Error('定位获取当地天气');
    const {current:a,daily:d}=weather;
    text(c,'当地天气',16,12,8,'left');
    text(c,a.time.slice(5).replace('T',' '),16,12,242,'right');
    c.fillRect(8,28,234,1);
    number(c,Math.round(a.temperature_2m),65,38,36,46,'℃');c.fillRect(126,34,1,54);
    text(c,condition(a.weather_code),50,24,184,'center',106);
    text(c,'湿度 '+a.relative_humidity_2m+'%',78,12,184);
    c.fillRect(8,94,234,1);
    for(let i=0;i<2;i++)text(c,(i?'明日 ':'今日 ')+Math.round(d.temperature_2m_min[i])+'~'+Math.round(d.temperature_2m_max[i])+'℃',111,12,65+120*i,'center',114);
  }
  return {bits:mono(c,k===0&&$('dither').checked,k===0?+$('brightness').value:0),day};
}
const drafts=[];
function publish(slot,data){
  drafts[slot]=data;
  $('preview').contentWindow.postMessage({slot,data},location.origin==='null'?'*':location.origin);
}
$('preview').addEventListener('load',()=>drafts.forEach((data,i)=>publish(i,data)));
function render(){
  document.querySelectorAll('[data-editor]').forEach((d,i)=>d.hidden=i!==kind());
  $('clearPage').textContent=kind()===2?'清除倒计时':'删除设备上的此页';
  try{const card=compose(kind(),true);
    const data=kind()===2?{name:$('eventName').value.trim(),day:card.day}:ctx.getImageData(0,0,250,128);
    publish(kind(),data);$('sendPage').disabled=busy;}
  catch(e){ctx.fillStyle='black';text(ctx,e.message,64,16);$('sendPage').disabled=true;}
}
function condition(c){
  return c===0?'晴':c<=2?'多云':c===3?'阴':c<=48?'雾':c<=57?'毛毛雨':c<=67?'雨':c<=77?'雪':c<=82?'阵雨':c<=86?'阵雪':'雷雨';
}
async function locate(){
  if(fetching)return false;
  fetching=true;$('locate').disabled=true;
  try{
    say('wxStatus','正在获取位置和天气…');
    const {coords}=await new Promise((ok,no)=>navigator.geolocation.getCurrentPosition(ok,no,{timeout:12000,maximumAge:300000}));
    const q=new URLSearchParams({latitude:coords.latitude.toFixed(2),longitude:coords.longitude.toFixed(2),timezone:'auto',forecast_days:2,current:'temperature_2m,weather_code,relative_humidity_2m',daily:'temperature_2m_max,temperature_2m_min'});
    const r=await fetch('https://api.open-meteo.com/v1/forecast?'+q,{signal:AbortSignal.timeout(15000),referrerPolicy:'no-referrer'});
    if(!r.ok)throw Error('天气服务暂不可用');
    const data=await r.json(),a=data.current,d=data.daily;
    if(!a?.time||![a.temperature_2m,a.weather_code,a.relative_humidity_2m,d?.temperature_2m_max?.[0],d?.temperature_2m_max?.[1],d?.temperature_2m_min?.[0],d?.temperature_2m_min?.[1]].every(Number.isFinite))throw Error('天气数据不完整');
    weather=data;render();say('wxStatus','天气已更新 · '+a.time.replace('T',' '));return true;
  }catch(e){say('wxStatus',e.code===1?'定位被拒绝，请检查浏览器和系统定位权限。':'获取失败 · '+e.message,true);return false;}
  finally{fetching=false;$('locate').disabled=false;}
}
// Only retry the browser's explicit busy rejection. Never replay an
// accepted write on timeout or on an unknown transport error.
async function gatt(device,action){
  for(const wait of [0,60,150,300,600]){
    if(wait)await new Promise(resolve=>setTimeout(resolve,wait));
    if(!device.gatt.connected)throw Error('蓝牙已断开，请重新连接');
    try{return await action();}
    catch(e){
      if(!/GATT operation already in progress/i.test(e.message))throw e;
      if(wait===600)throw Error('蓝牙通道持续忙碌，请关闭其他连接此设备的页面后重试');
    }
  }
}
const subscriptions=new WeakSet();
const settle=ms=>new Promise(done=>setTimeout(done,ms));
async function subscribe(ch,device,renew=false){
  if(subscriptions.has(ch)){
    if(!renew)return;
    await gatt(device,()=>ch.stopNotifications()).catch(()=>{});
    subscriptions.delete(ch);
    await settle(150);
  }
  await gatt(device,()=>ch.startNotifications());
  subscriptions.add(ch);
  device.addEventListener('gattserverdisconnected',()=>subscriptions.delete(ch),{once:true});
  await settle(220);
}
async function exchange(ch,device,msg,timeout=12000,backup=null){
  const listeners=[...new Set([ch,backup].filter(Boolean))];
  // The peripheral may notify before the browser finishes its ATT write.
  // Subscribe first, then await both completions even for negative replies.
  let complete,timer,seen=0,last="";
  const reply=new Promise(resolve=>{complete=resolve;});
  const lost=()=>complete('蓝牙连接已中断，请重试');
  const read=ev=>{
    const d=ev.target.value;
    seen++;
    last=d.byteLength+' 字节'+(d.byteLength?'，指令 0x'+d.getUint8(0).toString(16):'');
    if(![4,7].includes(d.byteLength)||d.getUint8(0)!==(msg[0]===0x7c?0x7b:msg[0])||d.getUint8(1)!==msg[1])return;
    const version=d.byteLength===7?'v'+[4,5,6].map(i=>d.getUint8(i)).join('.'):'旧版协议（未上报版本）';
    say('cardVersion','设备固件 · '+version+' · 应答通道 '+(ev.target===ch?'1F1F':'331F'));
    if(msg[0]===121 && msg[2]===2 && msg[3]!==1 &&
       (d.byteLength!==7 || d.getUint8(4)*256+d.getUint8(5)<515)){
      complete('倒计时需要先升级至 v2.3.0 或更高版本');return;
    }
    complete(['','设备忙','参数错误','数据不完整','CRC 错误','存储回读失败'][d.getUint8(2)]??'设备拒绝');
  };
  for(const link of listeners)link.addEventListener('characteristicvaluechanged',read);
  device.addEventListener('gattserverdisconnected',lost);
  try{
    await gatt(device,()=>ch.writeValueWithResponse(msg));
    timer=setTimeout(()=>complete(null),timeout);
    const error=await reply;
    if(error===null){
      const detail=seen?'收到 '+seen+' 条通知但未匹配，最后一条 '+last:(backup?'两个通知通道均未收到应答':'没有收到 1F1F 通知');
      const e=Error('蓝牙写入已完成，'+detail+(msg[0]===0x7b?'。保存结果未知，请先查看屏幕。':'。请手动断开蓝牙后重连。'));
      e.missingAck=true;
      throw e;
    }
    if(error)throw Error(error);
  }finally{
    clearTimeout(timer);
    for(const link of listeners)link.removeEventListener('characteristicvaluechanged',read);
    device.removeEventListener('gattserverdisconnected',lost);
  }
}
async function send(k,flags=0){
  if(busy||app.busy())return;
  const remove=flags===1,background=flags===2;
  if(background && (!autoTarget||app.target()!==autoTarget||!autoTarget.gatt.connected||!$('hourly').checked))return;
  if(remove&&!confirm(k===2?'清除倒计时并恢复节气提醒？':'删除墨水屏上的「'+title()+'」页？'))return;
  busy=true;
  const bar=$('transfer');
  for(const id of ['editor','kind','clearPage','sendPage'])$(id).disabled=true;
  try{
    const {bits,day}=remove?{bits:new Uint8Array(),day:0}:compose(k,false);
    const payload=new Uint8Array(4008),v=new DataView(payload.buffer);
    payload.set(bits);v.setUint32(4000,0x3243504d,true);v.setUint32(4004,day,true);
    const tag=seq=(seq+1)&255;
    const head=new Uint8Array([0x79,tag,k,flags,0,0,0,0,0,0,0,0]);
    const h=new DataView(head.buffer);h.setUint32(4,day,true);h.setUint32(8,app.crc32(payload),true);
    await app.run('cardStatus',async(device,ch,report)=>{
      if(background&&device!==autoTarget)throw Error('自动同步已停止');
      report('订阅设备通知');
      say('cardVersion','');
      let backup=null;
      try{
        const svc=await gatt(device,()=>device.gatt.getPrimaryService('0000221f-0000-1000-8000-00805f9b34fb'));
        const other=await gatt(device,()=>svc.getCharacteristic('0000331f-0000-1000-8000-00805f9b34fb'));
        await subscribe(other,device);
        backup=other;
      }catch(e){if(!device.gatt.connected)throw e;}
      try{await subscribe(ch,device);}catch(e){if(!backup)throw e;}
      // BEGIN resets the volatile receive cursor only. Never retry COMMIT.
      for(let attempt=1;attempt<=3;attempt++){
        report('等待设备接受传输 · '+attempt+'/3');
        if(attempt===3)await subscribe(ch,device,true).catch(e=>{if(!backup)throw e;});
        try{
          await exchange(ch,device,head,attempt===3?4500:2000,backup);
          break;
        }catch(e){
          if(!e.missingAck || attempt===3 || !device.gatt.connected)throw e;
          await settle(200);
        }
      }
      if(k===2&&!remove){
        report('同步倒计时时间');
        await gatt(device,()=>app.sync(ch));
      }
      bar.hidden=remove;bar.value=0;
      report('发送黑白画面');
      for(let i=0;i<bits.length;i+=17){
        const packet=Uint8Array.of(0x7a,i&255,i>>8,...bits.subarray(i,i+17));
        await gatt(device,()=>ch.writeValueWithResponse(packet));
        bar.value=Math.min(i+17,4000);
      }
      report('等待设备保存并回读');
      try{
        try{await exchange(ch,device,Uint8Array.of(0x7b,tag),12000,backup);}
        catch(e){
          if(!e.missingAck||!device.gatt.connected)throw e;
          report('查询上次保存结果');
          await exchange(ch,device,Uint8Array.of(0x7c,tag),3000,backup);
        }
      }
      catch(e){throw Error('保存阶段 · '+e.message);}
      if(k===3)autoTarget=remove?null:device;
      if(remove){publish(k,null);if(k===2){$('eventName').value='';$('eventDate').value='';$('sendPage').disabled=true;ctx.clearRect(0,0,250,128);}}
      say('cardStatus',remove?(k===2?'已清除倒计时，恢复节气提醒':'设备已删除此页'):background?'天气已自动同步':'已保存至设备，等待屏幕刷新。');
    },background);
  }catch(e){say('cardStatus',e.message,true);}
  finally{
    bar.hidden=true;busy=false;
    for(const id of ['editor','kind','clearPage'])$(id).disabled=false;
    render();
  }
}
$('editor').addEventListener('input',render);
$('picture').onchange=async()=>{
  const file=$('picture').files[0];if(!file)return;
  photo?.close();photo=null;
  try{const img=await createImageBitmap(file);if(file!==$('picture').files[0]){img.close();return;}photo=img;}
  catch(e){say('cardStatus','图片无法解码，请选择其他文件。',true);}render();
};
$('kind').onchange=()=>{say('cardStatus','');render();};
$('locate').onclick=locate;
$('sendPage').onclick=()=>send(kind());
$('clearPage').onclick=()=>send(kind(),1);
setInterval(async()=>{
  if(!busy&&!app.busy()&&$('hourly').checked&&autoTarget?.gatt.connected&&app.target()===autoTarget&&await locate())await send(3,2);
},3600000);
render();
})();