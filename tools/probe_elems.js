/* probe_elems.js — 量 drawList 里每个元素的真实包围盒
 *
 * 用法：node tools/probe_elems.js
 *
 * 思路：在 canvas 2d context 上打探针，记录每次 fillText / 圆角矩形
 * 的坐标和尺寸，然后按"哪一场"归组。这样能看到：
 *   - 时间列有没有对齐（主行和后续场次是不是同一个 x）
 *   - 标签和标题有没有叠
 *   - 标题有没有超出右边界
 */
const http = require('http'), path = require('path');
const { spawn } = require('child_process'); const WebSocket = require('ws');
const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'WeeklyScheduleStudio.exe'); const PORT = 9363;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJSON = p => new Promise((res, rej) => { http.get(`http://127.0.0.1:${PORT}${p}`, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => { try { res(JSON.parse(b)) } catch (e) { rej(e) } }) }).on('error', rej) });

(async () => {
  const proc = spawn(EXE, [], { env: Object.assign({}, process.env, { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`, WSS_HEADLESS: '1' }), stdio: 'ignore' });
  let ok = false; for (let i = 0; i < 80; i++) { try { await getJSON('/json/version'); ok = true; break } catch (e) { await sleep(250) } }
  if (!ok) { console.error('CDP 超时'); try { proc.kill() } catch (e) { } process.exit(1) }
  let page = null; for (let i = 0; i < 40; i++) { const l = await getJSON('/json/list'); page = l.find(t => t.type === 'page' && t.url.includes('app.local')); if (page) break; await sleep(250) }
  const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false }); let id = 0; const pend = new Map();
  ws.on('message', m => { const o = JSON.parse(m); if (o.id && pend.has(o.id)) { pend.get(o.id)(o); pend.delete(o.id) } });
  const send = (me, pa) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method: me, params: pa || {} })) });
  const ev = async e => { const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 900)); return r.result && r.result.result ? r.result.result.value : undefined };
  await new Promise(r => ws.on('open', r)); await send('Runtime.enable'); await sleep(2600);

  const out = await ev(`(async()=>{
    const C=window.Core,P=window.Painter;
    const size='landscape', layout='list';
    const w=C.createWeek(new Date(2026,11,1),'weekly');
    w.isDemo=false; w.handle='@夜行电台'; w.layout=layout;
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
    w.days[0].sessions.push({time:'22:00',type:'sing',typeText:'',title:'深夜歌回',note:'',highlight:false});
    w.days[3].sessions.push({time:'23:00',type:'game',typeText:'',title:'继续未通关',note:'',highlight:false});

    // 探针：包一层 ctx，记录 fillText 和 roundRect
    const cv=document.createElement('canvas');
    const origGet=cv.getContext.bind(cv);
    let ctxRef=null;
    cv.getContext=function(k){
      const c=origGet(k);
      if(k!=='2d'||c.__patched) return c;
      c.__patched=true;
      ctxRef=c;
      c.__texts=[];
      const of=c.fillText.bind(c);
      c.fillText=function(txt,x,y){
        const m=c.measureText(String(txt));
        c.__texts.push({txt:String(txt),x:Math.round(x),y:Math.round(y),
          w:Math.round(m.width),
          asc:Math.round(m.actualBoundingBoxAscent||0),
          desc:Math.round(m.actualBoundingBoxDescent||0),
          font:c.font, align:c.textAlign, baseline:c.textBaseline});
        return of(txt,x,y);
      };
      return c;
    };

    const r=await P.paint(cv,w,{scale:1,sizeId:size});
    const box=r.box;
    const daysBlk=(box.layoutBlocks||[]).find(b=>b.kind==='days');
    const daysTop=box.tableTop+(daysBlk?daysBlk.top:0);

    // 按 y 归组到"行"，再看每行里有哪些文字
    const rows=(box.rowBoxes||[]).map(o=>({i:o.i, top:daysTop+o.top, bot:daysTop+o.top+o.h, h:o.h, slot:o.slot, unit:o.unit}));
    const texts=(ctxRef.__texts||[]).map(t=>{
      // 换算成绝对 y（baseline='middle' 时 y 是中心；alphabetic 时是基线）
      let top,bot;
      if(t.baseline==='middle'){ top=t.y-(t.asc||t.w*0.35); }
      else { top=t.y-(t.asc||0); }
      bot=t.y+(t.desc||0);
      const x0 = t.align==='center'? t.x-t.w/2 : (t.align==='right'? t.x-t.w : t.x);
      return Object.assign({},t,{absY:t.y,boxTop:Math.round(top),boxBot:Math.round(bot),x0:Math.round(x0),x1:Math.round(x0+t.w)});
    });

    // 归行
    const byRow=rows.map(o=>({i:o.i, top:o.top, bot:o.bot, h:o.h, slot:o.slot, items:[]}));
    for(const t of texts){
      const hit=byRow.find(o=>t.absY>=o.top-2 && t.absY<=o.bot+2);
      if(hit) hit.items.push(t);
    }

    return {rowH:Math.round(box.rowH*10)/10, padX:Math.round(box.padX),
      tableW:Math.round(box.tableW), daysTop:Math.round(daysTop),
      rows:byRow.map(o=>({
        i:o.i,top:Math.round(o.top),bot:Math.round(o.bot),h:Math.round(o.h),
        items:o.items.map(t=>({txt:t.txt,x0:t.x0,x1:t.x1,y:t.absY,boxTop:t.boxTop,boxBot:t.boxBot}))
      })),
      // 所有文字里 x1 超过右边界的
      overflowX: textFindOverflow(texts, box)
    };

    function textFindOverflow(ts,b){
      const right=b.padX+b.tableW;
      return ts.filter(t=>t.x1>right+1).map(t=>({txt:t.txt,x1:t.x1,right:Math.round(right)}));
    }
  })()`);

  console.log(`rowH=${out.rowH} padX=${out.padX} tableW=${out.tableW} daysTop=${out.daysTop}`);
  for (const row of out.rows) {
    console.log(`\n--- 行${row.i} [${row.top}..${row.bot}] h=${row.h} ---`);
    // 按 x 排序打印，方便看列对齐
    const items = row.items.slice().sort((a, b) => a.x0 - b.x0);
    for (const t of items) {
      const over = t.boxBot > row.bot ? ` !!超出下边界${t.boxBot - row.bot}px` : '';
      console.log(`   x[${String(t.x0).padStart(4)}..${String(t.x1).padStart(4)}] y=${String(t.y).padStart(4)} 文字框[${t.boxTop}..${t.boxBot}] 「${t.txt}」${over}`);
    }
  }
  if (out.overflowX.length) {
    console.log('\n!! 横向超出右边界:');
    out.overflowX.forEach(o => console.log(`   「${o.txt}」 x1=${o.x1} > ${o.right}`));
  }

  ws.close(); await sleep(150); try { proc.kill() } catch (e) { } process.exit(0);
})().catch(e => { console.error('FATAL', e.message); try { if (typeof proc !== 'undefined' && proc) proc.kill() } catch (_) { } process.exit(1) });