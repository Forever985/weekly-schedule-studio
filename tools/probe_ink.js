/* probe_ink.js — 查「文字实际画到哪儿」：槽内墨迹的上下边界
 *
 * 用法：node tools/probe_ink.js
 *
 * 几何没错不代表画对了。这一支只问一个问题：
 *   每一场的槽（slot）里，文字的实际墨迹有没有越出自己的上下边界？
 * 越界就是遮挡 —— 上半场的字压到下半场上，或者压到隔壁天的行里。
 *
 * 判据三档：
 *   行间距空白带里有墨      → 行压行（最严重）
 *   槽内墨迹越出槽边界      → 场压场
 *   槽内墨迹离边界 < 2px    → 贴脸（还没压上，但很危险）
 */
const http = require('http'), path = require('path');
const { spawn } = require('child_process'); const WebSocket = require('ws');
const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'WeeklyScheduleStudio.exe'); const PORT = 9362;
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
  const ev = async e => { const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 700)); return r.result && r.result.result ? r.result.result.value : undefined };
  await new Promise(r => ws.on('open', r)); await send('Runtime.enable'); await sleep(2600);

  const out = await ev(`(async()=>{
    const C=window.Core,P=window.Painter;
    const res=[];

    const mk=(multi)=>{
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
      if(multi){
        w.days[0].sessions.push({time:'22:00',type:'sing',typeText:'',title:'深夜歌回',note:'',highlight:false});
        w.days[3].sessions.push({time:'23:00',type:'game',typeText:'',title:'继续未通关',note:'',highlight:false});
      }
      return w;
    };

    /*
     * 只量 list 和 minimal 两种"按场次切等高槽"的版式。
     *
     * card 的几何是 cardCells() 给的（左大格 + 2×3 / 单列 / 两列），
     * 和 rowBoxes() 的槽根本不是一个坐标系 —— 拿槽去套宫格，
     * 会稳定报出「槽0 墨迹[-1..-1] 上越界」这种假阳性。
     * 宫格有专门的 probe_grid_ink.js，直接读 box.gridCells。
     */
    for(const size of ['landscape', 'portrait', 'square', 'xiaohongshu']){
      for(const layout of ['list','minimal']){
        const w=mk(true); w.layout=layout;
        const cv=document.createElement('canvas');
        const r=await P.paint(cv,w,{scale:1,sizeId:size});
        const box=r.box;
        const img=cv.getContext('2d').getImageData(0,0,cv.width,cv.height).data;
        const W=cv.width,H=cv.height;
        /*
         * 「有墨」判据必须跟着主题走。
         *
         * 原来是「r+g+b < 560 就算墨」，只在浅色主题上成立。
         * ink 主题的底色是 (20,20,23)，和 560 差了一个数量级 ——
         * 整幅背景都被算成墨，1x1 于是报「上留 0 贴顶」而实际干干净净。
         * 正确做法：先采背景色，比它「离得更远」才算墨。
         */
        const bgP=(Math.round(box.padX/2)*4)+((Math.round(box.padY/2))*W*4);
        const bgR=img[bgP],bgG=img[bgP+1],bgB=img[bgP+2];
        const bgLum=bgR+bgG+bgB;
        const darkTheme=bgLum<300;
        const dark=(x,y)=>{
          if(x<0||y<0||x>=W) return false;
          const p=(y*W+x)*4;
          const s=img[p]+img[p+1]+img[p+2];
          // 深色底：比背景亮出足够多才算墨；浅色底：比背景暗出足够多
          return darkTheme ? (s-bgLum>90) : (bgLum-s>90);
        };

        // 每一行（整行）的墨迹 y 范围，以及整行外（gap 里）有没有墨
        const daysBlk=(box.layoutBlocks||[]).find(b=>b.kind==='days');
        /*
         * daysTop 再加 3px 起点保护。
         *
         * tableTop 是排期区的**名义**上边界，但页头最后一行的降部会越过它
         * 一两个像素（4x5 实测：y=177/178 上还有 4 个墨点，属于标题的
         * 「表」字收笔）。从名义边界原样开始扫，第一槽就会读到这几颗
         * 页头残留，判成「上留 0 贴顶」—— 那是页头的字，不是排期的字。
         * 排期真正第一笔从 y=210 开始，留 3px 完全够。
         */
        const daysTop=box.tableTop+(daysBlk?daysBlk.top:0)+3;
        /*
         * 采样起点要跳过左侧那条"重点"粗条，**以及星期栏**。
         *
         * 重点条宽度是 max(6, rowH*0.11)，贯穿整行高度 —— 它是**装饰**，
         * 本来就该贴满上下边。把这个当成文字越界，探针会稳定误报
         * 「行0 槽0 贴顶 贴底」，而那正是修好之后的正常样子。
         *
         * 星期栏是第二个要跳过的东西，而且是更隐蔽的一个：
         * 徽章按**整行高**居中，一天两场时它正好落在两槽的分界线上，
         * 于是「槽0 下留 0 / 槽1 上留 0」双双报警。那不是内容压线，
         * 是左栏的星期块横跨了两场的纵向区间 —— 探针量错了对象。
         * 横向起点直接用 painter 的 listGutter().bodyX：同一把尺子。
         */
        const hlBar=Math.max(6, box.rowH*0.11);
        let contentX0 = box.padX + hlBar + 2;
        if (layout === 'list') {
          const gut = P.listGutter(box, w);
          contentX0 = gut.bodyX;
        }
        const x0=Math.round(contentX0), x1=Math.round(box.padX+box.tableW);

        const rowInfo=(box.rowBoxes||[]).map(o=>{
          // 整行墨迹范围
          let first=-1,last=-1;
          for(let y=0;y<o.h;y++){
            let has=false;
            for(let x=x0;x<x1;x++){ if(dark(x,Math.round(daysTop+o.top+y))){has=true;break;} }
            if(has){ if(first<0)first=y; last=y; }
          }
          // 每个槽（每场）的墨迹范围
          const slots=[];
          const nUnits=Math.round(o.unit);
          for(let k=0;k<nUnits;k++){
            const s0=k*o.slot, s1=(k+1)*o.slot;
            let f=-1,l=-1;
            for(let y=Math.round(s0);y<Math.round(Math.min(s1,o.h));y++){
              let has=false;
              for(let x=x0;x<x1;x++){ if(dark(x,Math.round(daysTop+o.top+y))){has=true;break;} }
              if(has){ if(f<0)f=y-Math.round(s0); l=y-Math.round(s0); }
            }
            // 最上一行墨迹的 x 范围，用来判断是标签、时间还是标题顶到边
            let topXs=[], botXs=[];
            if(f>=0){
              const yy=Math.round(daysTop+o.top+s0+f);
              for(let x=x0;x<x1;x++) if(dark(x,yy)) topXs.push(x);
              const yb=Math.round(daysTop+o.top+s0+l);
              for(let x=x0;x<x1;x++) if(dark(x,yb)) botXs.push(x);
            }
            slots.push({k, slotH:Math.round(o.slot), inkTop:f, inkBot:l,
              slackTop:f, slackBot:l>=0?Math.round(o.slot)-1-l:-1,
              topX:topXs.length?[topXs[0],topXs[topXs.length-1],topXs.length]:null});
          }
          return {i:o.i, top:Math.round(o.top), h:Math.round(o.h), slot:Math.round(o.slot),
            inkFirst:first, inkLast:last, slots};
        });

        // gap 里有没有墨
        const gapInk=[];
        for(let i=0;i<rowInfo.length-1;i++){
          const gapBot=daysTop+rowInfo[i].top+rowInfo[i].h;
          const gapTop=daysTop+rowInfo[i+1].top;
          let n=0;
          for(let y=Math.round(gapBot);y<Math.round(gapTop);y++){
            for(let x=x0;x<x1;x++){ if(dark(x,y)) n++; }
          }
          gapInk.push(n);
        }

        res.push({size,layout,rowH:Math.round(box.rowH*10)/10,rows:rowInfo,gapInk});
      }
    }
    return res;
  })()`);

  for (const r of out) {
    console.log(`\n=== ${r.size} / ${r.layout} === rowH=${r.rowH}`);
    for (const row of r.rows) {
      const multi = row.slots.length > 1;
      console.log(`  行${row.i} top=${row.top} h=${row.h} slot=${row.slot} 墨迹[${row.inkFirst}..${row.inkLast}]`);
      if (multi) {
        for (const s of row.slots) {
          const flags = [];
          if (s.inkTop !== null && s.inkTop < 0) flags.push('上越界');
          if (s.inkBot !== null && s.inkBot > s.slotH - 1) flags.push('下越界');
          if (s.slackTop >= 0 && s.slackTop < 2) flags.push('贴顶');
          if (s.slackBot >= 0 && s.slackBot < 2) flags.push('贴底');
          console.log(`     槽${s.k} h=${s.slotH} 墨迹[${s.inkTop}..${s.inkBot}] 上留${s.slackTop} 下留${s.slackBot} ${flags.join(' ')}${s.topX?' 顶部墨x='+s.topX.join('~'):''}`);
        }
      }
    }
    const bad = r.gapInk.filter(n => n > 0).length;
    console.log(`  gap 有墨的行对数: ${bad} / ${r.gapInk.length}` + (bad ? '  [' + r.gapInk.join(',') + ']' : ''));
  }
  ws.close(); await sleep(150); try { proc.kill() } catch (e) { } process.exit(0);
})().catch(e => { console.error('FATAL', e.message); try { if (typeof proc !== 'undefined' && proc) proc.kill() } catch (_) { } process.exit(1) });