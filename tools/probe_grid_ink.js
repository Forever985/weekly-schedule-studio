/* probe_grid_ink.js — 宫格版式的像素体检
 *
 * 用法：node tools/probe_grid_ink.js
 *
 * 为什么单独一支：宫格的几何由 cardCells() 决定（左大格 + 2×3、单列、
 * 两列），和 rowBoxes() 的"按场次切等高槽"根本不是一个坐标系。
 * 拿 rowBoxes 去套宫格，会得出"格子里的字越界到格子外"这种
 * 完全错误的结论（实际是判据的槽位置本身就落错地方了）。
 *
 * 这里直接读 box.gridCells —— 画家真实算出的格子几何，逐格量：
 *   1. 格子内侧（扣掉 1px 描边）的墨迹上下左右边界
 *   2. 墨迹有没有越过格子的内边界
 *   3. 相邻格子之间那条间隔带里有没有墨
 */
const http = require('http'), path = require('path');
const { spawn } = require('child_process'); const WebSocket = require('ws');
const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'WeeklyScheduleStudio.exe'); const PORT = 9367;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJSON = p => new Promise((res, rej) => { http.get(`http://127.0.0.1:${PORT}${p}`, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => { try { res(JSON.parse(b)) } catch (e) { rej(e) } }) }).on('error', rej) });

(async () => {
  const proc = spawn(EXE, [], {
    env: Object.assign({}, process.env, {
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`,
      WSS_HEADLESS: '1'
    }), stdio: 'ignore'
  });
  const kill = () => { try { proc.kill() } catch (e) { } };
  let ok = false; for (let i = 0; i < 80; i++) { try { await getJSON('/json/version'); ok = true; break } catch (e) { await sleep(250) } }
  if (!ok) { console.error('CDP 超时'); kill(); process.exit(1) }
  let page = null; for (let i = 0; i < 40; i++) { const l = await getJSON('/json/list'); page = l.find(t => t.type === 'page' && t.url.includes('app.local')); if (page) break; await sleep(250) }
  const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false }); let id = 0; const pend = new Map();
  ws.on('message', m => { const o = JSON.parse(m); if (o.id && pend.has(o.id)) { pend.get(o.id)(o); pend.delete(o.id) } });
  const send = (me, pa) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method: me, params: pa || {} })) });
  const ev = async e => { const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 700)); return r.result && r.result.result ? r.result.result.value : undefined };
  await new Promise(r => ws.on('open', r)); await send('Runtime.enable'); await sleep(2600);

  const out = await ev(`(async()=>{
    const C=window.Core,P=window.Painter;
    const res=[];

    // 一天最多三场都塞满，专挑最容易溢出的
    const mk=()=>{
      const w=C.createWeek(new Date(2026,11,1),'weekly');
      w.isDemo=false; w.handle='@夜行电台';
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
      // 周一三场、周四三场（含备注），把所有格子的容量都压一压
      w.days[0].sessions.push({time:'22:00',type:'sing',typeText:'',title:'深夜歌回',note:'',highlight:false});
      w.days[0].sessions.push({time:'23:30',type:'game',typeText:'',title:'再打一把就睡',note:'',highlight:false});
      w.days[3].sessions.push({time:'23:00',type:'game',typeText:'',title:'继续未通关',note:'接着昨天的档',highlight:false});
      w.days[3].sessions.push({time:'00:30',type:'talk',typeText:'',title:'睡前杂谈',note:'',highlight:false});
      return w;
    };

    for(const size of ['landscape', 'portrait', 'square', 'xiaohongshu']){
      const w=mk(); w.layout='card';
      const cv=document.createElement('canvas');
      const r=await P.paint(cv,w,{scale:1,sizeId:size});
      const box=r.box;
      const img=cv.getContext('2d').getImageData(0,0,cv.width,cv.height).data;
      const W=cv.width;
      // 同 probe_ink：判据跟着主题走，深色底比背景亮才算墨
      const bgP=(Math.round(box.padX/2)*4)+((Math.round(box.padY/2))*W*4);
      const bgLum=img[bgP]+img[bgP+1]+img[bgP+2];
      const darkTheme=bgLum<300;
      const dark=(x,y)=>{
        if(x<0||y<0||x>=W) return false;
        const p=(y*W+x)*4;
        const s=img[p]+img[p+1]+img[p+2];
        return darkTheme ? (s-bgLum>90) : (bgLum-s>90);
      };

      const cells=(box.gridCells||[]).map(c=>{
        /*
         * 内缩要躲开两样东西：普通描边（lineWidth = h*0.012，约 2px）
         * 和**重点描边**（lineWidth = max(3, h*0.02) 约 3.5px，向内溢出 1.75px）。
         * 原来只缩 2px，重点格会稳定报「上留2 下留2」—— 那是边框不是文字。
         * 按格短边的 3% 缩，最厚的那种边也躲得开。
         */
        const ins=Math.max(6, Math.round(Math.min(c.w,c.h)*0.03));
        const x0=Math.round(c.x), y0=Math.round(c.y);
        const x1=Math.round(c.x+c.w), y1=Math.round(c.y+c.h);
        let f=-1,l=-1,lft=-1,rgt=-1;
        for(let y=y0+ins;y<y1-ins;y++){
          let rowHas=false;
          for(let x=x0+ins;x<x1-ins;x++){
            if(dark(x,y)){ rowHas=true; if(lft<0||x<lft)lft=x; if(x>rgt)rgt=x; }
          }
          if(rowHas){ if(f<0)f=y-y0; l=y-y0; }
        }
        return {i:c.i,big:!!c.big,x:x0,y:y0,w:x1-x0,h:y1-y0,
          inkTop:f,inkBot:l,slackTop:f,slackBot:l>=0?(y1-y0-1-l):-1,
          inkLeft:lft<0?-1:lft-x0, inkRight:rgt<0?-1:rgt-(x0+(x1-x0)-1)};
      });

      // 相邻格子之间的间隔带里有没有墨
      const gaps=[];
      const sorted=[...cells].sort((a,b)=>a.y-b.y);
      for(let i=0;i<sorted.length-1;i++){
        const A=sorted[i], B=sorted[i+1];
        // 只有竖直方向上真的分开、水平方向有重叠才算"上下相邻"
        const aBot=A.y+A.h, bTop=B.y;
        const overlap=Math.min(A.x+A.w,B.x+B.w)-Math.max(A.x,B.x);
        if(bTop>aBot && overlap>4){
          let n=0;
          for(let y=Math.round(aBot);y<Math.round(bTop);y++)
            for(let x=Math.round(Math.max(A.x,B.x));x<Math.round(Math.min(A.x+A.w,B.x+B.w));x++)
              if(dark(x,y)) n++;
          gaps.push(n);
        }
      }

      res.push({size,cells,gaps});
    }
    return res;
  })()`);

  let bad = 0;
  for (const r of out) {
    console.log(`\n=== ${r.size} / card ===  格子 ${r.cells.length} 个`);
    for (const c of r.cells) {
      const flags = [];
      if (c.inkTop < 0) flags.push('上越界');
      if (c.inkBot > c.h - 1) flags.push('下越界');
      if (c.slackTop >= 0 && c.slackTop < 2) flags.push('贴顶');
      if (c.slackBot >= 0 && c.slackBot < 2) flags.push('贴底');
      if (c.inkRight > 0) flags.push('右越界');
      if (c.inkLeft < 0) flags.push('左越界');
      if (flags.length) bad++;
      console.log(`  格${c.i}${c.big ? '(大)' : '   '} ${c.w}×${c.h} @(${c.x},${c.y}) 墨迹y[${c.inkTop}..${c.inkBot}] 上留${c.slackTop} 下留${c.slackBot} ${flags.join(' ')}`);
    }
    const gb = r.gaps.filter(n => n > 0).length;
    if (gb) bad += gb;
    console.log(`  格间空白带有墨: ${gb} / ${r.gaps.length}` + (gb ? '  [' + r.gaps.join(',') + ']' : ''));
  }
  console.log(bad ? `\n❌ 发现 ${bad} 处问题` : '\n✅ 宫格格内全部无越界、格间空白带干净');

  ws.close(); await sleep(150); kill(); process.exit(bad ? 1 : 0);
})().catch(e => { console.error('FATAL', e.message); try { if (typeof proc !== 'undefined' && proc) proc.kill() } catch (_) { } process.exit(1) });