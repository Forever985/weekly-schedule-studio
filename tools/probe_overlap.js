/* probe_overlap.js — 查「遮挡」到底是哪两块在重叠
 *
 * 用法：node tools/probe_overlap.js
 *
 * 不看像素、不猜：直接读 computeBox 的 layoutBlocks + rowBoxes，
 * 算清每一块的上下边界，把它们按 y 排序后逐对检查。
 * 同时把画布上「同一 y 上有两段不同的墨迹」的位置也找出来 ——
 * 前者查布局是否算错，后者查绘制是否越界。
 */
const http = require('http'), path = require('path');
const { spawn } = require('child_process'); const WebSocket = require('ws');
const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'WeeklyScheduleStudio.exe'); const PORT = 9361;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJSON = p => new Promise((res, rej) => { http.get(`http://127.0.0.1:${PORT}${p}`, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => { try { res(JSON.parse(b)) } catch (e) { rej(e) } }) }).on('error', rej) });

(async () => {
  const proc = spawn(EXE, [], { env: Object.assign({}, process.env, { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`, WSS_HEADLESS: '1' }), stdio: 'ignore' });
  let ok = false; for (let i = 0; i < 80; i++) { try { await getJSON('/json/version'); ok = true; break } catch (e) { await sleep(250) } }
  if (!ok) { console.error('CDP 超时'); try { proc.kill() } catch (e) { } process.exit(1) }
  let page = null; for (let i = 0; i < 40; i++) { const l = await getJSON('/json/list'); page = l.find(t => t.type === 'page' && t.url.includes('app.local')); if (page) break; await sleep(250) }
  if (!page) { console.error('无页面'); try { proc.kill() } catch (e) { } process.exit(1) }
  const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false }); let id = 0; const pend = new Map();
  ws.on('message', m => { const o = JSON.parse(m); if (o.id && pend.has(o.id)) { pend.get(o.id)(o); pend.delete(o.id) } });
  const send = (me, pa) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method: me, params: pa || {} })) });
  const ev = async e => { const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 700)); return r.result && r.result.result ? r.result.result.value : undefined };
  await new Promise(r => ws.on('open', r)); await send('Runtime.enable'); await sleep(2600);

  const out = await ev(`(async()=>{
    const C=window.Core,P=window.Painter;
    const res=[];

    const mk=(opts)=>{
      const o=opts||{};
      const w=C.createWeek(new Date(2026,11,1),'weekly');
      w.isDemo=false; w.handle='@夜行电台'; w.title='夜行电台 · 本周排期';
      w.subtitle='周三 / 周六 固定 20:00';
      const seed=[
        ['20:00','talk','上周回顾 + 下周规划','',false,false,null],
        ['21:00','sing','点歌开放','',false,false,null],
        ['','rest','休息','',true,false,null],
        ['20:00','game','新作首发','首发',false,true,'周三两场'],
        ['22:00','collab','双人联动','嘉宾待定',false,false,null],
        ['20:00','talk','生日回 · 一起过','生日回',false,true,null],
        ['','rest','休息','',true,false,null]
      ];
      w.days=seed.map((s,i)=>({dow:i,off:s[4],sessions:[{time:s[0],type:s[1],typeText:'',title:s[2],note:s[3],highlight:s[5]}]}));
      if(o.multi){
        w.days[0].sessions.push({time:'22:00',type:'sing',typeText:'',title:'深夜歌回',note:'',highlight:false});
        w.days[3].sessions.push({time:'23:00',type:'game',typeText:'',title:'继续未通关',note:'',highlight:false});
      }
      return w;
    };

    for(const size of ['landscape', 'portrait', 'square', 'xiaohongshu']){
      for(const layout of ['list','card','minimal']){
        const w=mk({multi:true}); w.layout=layout;
        const cv=document.createElement('canvas');
        const r=await P.paint(cv,w,{scale:1,sizeId:size});
        const box=r.box;

        // 1) 区块边界
        const blocks=(box.layoutBlocks||[]).map(b=>({
          kind:b.kind, top:b.top, h:b.h, bot:b.top+b.h,
          id:b.id||b.kind
        }));

        // 2) 行边界（含每场的槽）
        const rows=(box.rowBoxes||[]).map(o=>({
          i:o.i, top:o.top, h:o.h, bot:o.top+o.h, unit:o.unit, slot:o.slot
        }));

        // 3) 区块之间是否互相压
        const blockClash=[];
        for(let i=0;i<blocks.length;i++)for(let j=i+1;j<blocks.length;j++){
          const a=blocks[i],b=blocks[j];
          if(a.top < b.bot - 0.5 && b.top < a.bot - 0.5) blockClash.push(a.id+'×'+b.id);
        }

        // 4) 行是否越出 days 区块、是否互相压
        const daysBlk=blocks.find(x=>x.kind==='days');
        const rowClash=[];
        for(let i=1;i<rows.length;i++){
          if(rows[i].top < rows[i-1].bot - 0.5) rowClash.push(i);
        }
        const rowBeyond = daysBlk
          ? Math.max(0, Math.round((rows.length?rows[rows.length-1].bot:0) - daysBlk.h))
          : 0;

        // 5) 像素：找「同一 y 上出现两段远离的墨迹」（= 两列文字压在同一行）
        const img=cv.getContext('2d').getImageData(0,0,cv.width,cv.height).data;
        const W=cv.width;
        const dark=(x,y)=>{const p=(y*W+x)*4;return img[p]+img[p+1]+img[p+2]<560;};
        // 逐行找墨迹的 x 区间数（连续的墨迹段）
        let maxRuns=0, runsAtY=-1;
        for(let y=0;y<cv.height;y++){
          let runs=0, prev=false;
          for(let x=0;x<W;x++){
            const d=dark(x,y);
            if(d&&!prev) runs++;
            prev=d;
          }
          // 只关心"正文区"，头部标题本身有很多段
          if(y>box.tableTop && runs>maxRuns){maxRuns=runs;runsAtY=y;}
        }

        res.push({size,layout,blocks,rows,blockClash,rowClash,rowBeyond,
          rowH:Math.round(box.rowH*10)/10, totalU:box.totalUnits,
          tableTop:Math.round(box.tableTop), tail:Math.round(box.tailSpace||0),
          maxRuns, runsAtY});
      }
    }
    return res;
  })()`);

  for (const r of out) {
    const bad = r.blockClash.length || r.rowClash.length || r.rowBeyond > 0;
    console.log(`\n=== ${r.size} / ${r.layout} === rowH=${r.rowH} units=${r.totalU} tableTop=${r.tableTop} tail=${r.tail}`);
    console.log('  blocks: ' + r.blocks.map(b => `${b.kind}[${Math.round(b.top)}..${Math.round(b.bot)}]h${Math.round(b.h)}`).join('  '));
    console.log('  rows  : ' + r.rows.map(o => `${o.i}:[${Math.round(o.top)}..${Math.round(o.bot)}]`).join(' '));
    if (r.blockClash.length) console.log('  !! 区块互压: ' + r.blockClash.join(', '));
    if (r.rowClash.length) console.log('  !! 行互压: 索引 ' + r.rowClash.join(','));
    if (r.rowBeyond > 0) console.log(`  !! 行越出 days 块 ${r.rowBeyond}px`);
    if (!bad) console.log('  OK 无几何遮挡');
  }
  ws.close(); await sleep(150); try { proc.kill() } catch (e) { } process.exit(0);
})().catch(e => { console.error('FATAL', e.message); try { if (typeof proc !== 'undefined' && proc) proc.kill() } catch (_) { } process.exit(1) });