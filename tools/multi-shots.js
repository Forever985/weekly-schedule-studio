/* multi-shots.js — 出「一天多场」的对照图，用来肉眼验收排版
 *
 * 用法（在仓库根目录，先 build.bat）：
 *   node tools/multi-shots.js
 *
 * 会在 tools/out/multi/ 下生成几张 png：
 *   landscape_list_macaron   横版列表，周一 3 场 + 周四 2 场（主用例）
 *   4x5_list_mint       竖版偏方，看行高变大后分格是否还匀
 *   portrait_list_ink       手机竖版，两行式布局下的分格
 *   landscape_card_paper     宫格版式，只看「+2」角标对不对
 *   landscape_minimal_neon   极简版式，多场应并成「A · B」一行
 *
 * 这不是断言，是给人看的东西 —— 排版对不对最终得眼睛过一遍。
 * 程序化断言在 doc-multi.js。
 */
const http=require('http'),fs=require('fs'),path=require('path');
const {spawn}=require('child_process');const WebSocket=require('ws');
const ROOT=path.join(__dirname,'..');
const EXE=path.join(ROOT,'dist','WeeklyScheduleStudio.exe');const PORT=9371;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const getJSON=p=>new Promise((res,rej)=>{http.get(`http://127.0.0.1:${PORT}${p}`,r=>{let b='';r.on('data',d=>b+=d);r.on('end',()=>{try{res(JSON.parse(b))}catch(e){rej(e)}})}).on('error',rej)});
(async()=>{
 const proc=spawn(EXE,[],{env:Object.assign({},process.env,{WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${PORT}`,WSS_HEADLESS:'1'}),stdio:'ignore'});
 let ok=false;for(let i=0;i<60;i++){try{await getJSON('/json/version');ok=true;break}catch(e){await sleep(250)}}
 let page=null;for(let i=0;i<40;i++){const l=await getJSON('/json/list');page=l.find(t=>t.type==='page'&&t.url.includes('app.local'));if(page)break;await sleep(250)}
 const ws=new WebSocket(page.webSocketDebuggerUrl,{perMessageDeflate:false});let id=0;const pend=new Map();
 ws.on('message',m=>{const o=JSON.parse(m);if(o.id&&pend.has(o.id)){pend.get(o.id)(o);pend.delete(o.id)}});
 const send=(me,pa)=>new Promise(r=>{const i=++id;pend.set(i,r);ws.send(JSON.stringify({id:i,method:me,params:pa||{}}))});
 const ev=async e=>{const r=await send('Runtime.evaluate',{expression:e,returnByValue:true,awaitPromise:true});if(r.result&&r.result.exceptionDetails)throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0,500));return r.result&&r.result.result?r.result.result.value:undefined};
 await new Promise(r=>ws.on('open',r));await send('Runtime.enable');await sleep(2400);
 const out=await ev(`(async()=>{
   const C=window.Core,P=window.Painter;
   const w=C.createWeek(new Date(2026,11,1),'weekly');
   w.isDemo=false; w.handle='@夜行电台'; w.subtitle='周三 / 周六 固定 20:00';
   const seed=[
     ['20:00','talk','上周回顾 + 下周规划','',false,false],
     ['21:00','sing','点歌开放','',false,false],
     ['','rest','休息','',true,false],
     ['20:00','game','新作首发','首发',false,true],
     ['22:00','collab','双人联动','嘉宾待定',false,false],
     ['20:00','talk','生日回 · 一起过','生日回',false,true],
     ['','rest','休息','',true,false]
   ];
   w.days=seed.map((s,i)=>({dow:i,off:s[4],sessions:[{time:s[0],type:s[1],typeText:'',title:s[2],note:s[3],highlight:s[5]}]}));
   // 周一三场：20:00 杂谈 → 22:00 歌回 → 23:30 深夜杂谈
   w.days[0].sessions.push(
     {time:'22:00',type:'sing',typeText:'',title:'深夜歌回',note:'',highlight:false},
     {time:'23:30',type:'talk',typeText:'',title:'睡前碎碎念',note:'',highlight:false}
   );
   // 周四两场
   w.days[3].sessions.push({time:'23:00',type:'game',typeText:'',title:'继续未通关',note:'',highlight:false});

   const shots={};
   for(const [size,layout,theme] of [['landscape','list','macaron'],['portrait','list','mint'],['portrait','list','ink'],['landscape','card','paper']]){
     w.layout=layout; w.theme=theme;
     const cv=document.createElement('canvas');
     await P.paint(cv,w,{scale:1,sizeId:size});
     shots[size+'_'+layout+'_'+theme]=cv.toDataURL('image/png');
   }
   // 极简版式也看一眼
   w.layout='minimal'; w.theme='neon';
   const cv2=document.createElement('canvas');
   await P.paint(cv2,w,{scale:1,sizeId:'landscape'});
   shots['landscape_minimal_neon']=cv2.toDataURL('image/png');
   return shots;
 })()`);
 const dir=path.join(ROOT,'tools','out','multi');
 fs.mkdirSync(dir,{recursive:true});
 for(const [k,v] of Object.entries(out)){
   fs.writeFileSync(path.join(dir,k+'.png'),Buffer.from(v.split(',')[1],'base64'));
   console.log('->',k+'.png');
 }
 ws.close();await sleep(150);try{proc.kill()}catch(e){};process.exit(0);
})().catch(e=>{console.error('FATAL',e.message);
 // 异常退出也要收尸体，否则 exe 留在后台
 try{if(typeof proc!=='undefined'&&proc)proc.kill()}catch(_){}
 process.exit(1)});
