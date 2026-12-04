/* Local-only chat request diagnostics and theater context projection. */
(() => {
    'use strict';
    const estimate = text => {
        text = typeof text === 'string' ? text : '';
        const han = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
        return Math.ceil(han * 1.2 + (text.length - han) * .4);
    };
    const textOf = message => {
        const parts = Array.isArray(message?.parts) ? message.parts : [];
        const texts = parts.filter(p => ['text','html'].includes(p.type) && typeof p.text === 'string');
        return texts.length ? texts.map(p => p.text).join('\n') : String(message?.content || '');
    };
    const norm = value => String(value || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu,'');
    const theaterTerms = /小剧场|同人文|批注|读后感|划线|原文|那篇|这篇|那段|读过|作品|小说|文里的|文中/;
    function projectTheater(history, entries, archiveId, enabled = true) {
        const stats = { compacted:0, saved:0, full:0 };
        if (!enabled || !archiveId || !Array.isArray(entries)) return { history, stats };
        const now = Date.now();
        const covered = new Map();
        for (const entry of entries) {
            if (entry.archiveId !== archiveId || entry.enabled === false || entry.kind === 'code' ||
                (entry.expiresAt && entry.expiresAt <= now) || !String(entry.summary || '').trim()) continue;
            for (const id of entry.sourceMessageIds || []) {
                if (!covered.has(id)) covered.set(id, []);
                covered.get(id).push(entry);
            }
        }
        // Recent messages are kept verbatim. All other projections are transient.
        const recentUser = history.filter(m=>m.role==='user' && !m.isThinking && !m.isContextDisabled).slice(-4).map(m=>textOf(m).replace(/^\[[^\]\n]{1,60}的消息[：:]/,'').replace(/\]$/,''));
        const recentText = recentUser.join('\n');
        const userKeys = recentUser.map(norm).filter(Boolean);
        const recentIndexes = new Set(history.map((m,i)=>({m,i})).filter(({m})=>!m.theaterReading && ['user','assistant'].includes(m.role) && !m.isThinking).slice(-8).map(({i})=>i));
        const recentStart = recentIndexes.size < 8 ? 0 : Math.min(...recentIndexes);
        const next = history.map((message,index) => {
            if (!message.theaterReading) return message;
            const snapshot = message.theaterSnapshot;
            const matches = covered.get(message.id);
            if (!snapshot || snapshot.archiveId !== archiveId || !matches?.length || index >= recentStart || theaterTerms.test(recentText)) {
                stats.full++; return message;
            }
            const titleKey = norm(snapshot.title);
            const keys = [ ...(snapshot.userAnnotations||[]).map(n=>n.quote),...(snapshot.annotations||[]).map(n=>n.quote),
                ...matches.flatMap(e=>[e.title,...(Array.isArray(e.keywords)?e.keywords:[])])]
                .map(norm).filter(k=>k.length>=3);
            if ((titleKey.length>=2 && userKeys.some(u=>u.includes(titleKey))) || keys.some(k=>userKeys.some(u=>u.includes(k))) ||
                userKeys.some(u=>u.length>=6 && norm(snapshot.rawBody).includes(u))) {
                stats.full++; return message;
            }
            const original = textOf(message);
            const start = /【(?:作品可见原文|新批注对应的原文段落)】\n/.exec(original);
            const end = original.indexOf('【本次阅读时看到的用户批注】', start ? start.index+start[0].length : 0);
            // Unknown legacy format: fail open, do not remove anything.
            if (!start || end < 0) { stats.full++; return message; }
            const compact = original.slice(0,start.index) + '【原文已存档；本次仅保留阅读与批注记录】\n\n' + original.slice(end);
            const saved = estimate(original)-estimate(compact);
            if (saved <= 0) { stats.full++; return message; }
            stats.compacted++;
            stats.saved += saved;
            return {...message,content:compact,parts:[{type:'text',text:compact}]};
        });
        return {history:next,stats};
    }
    const key = 'mouxi.request-diagnostics.v1';
    let fallback = [];
    function read() {
        try { const rows=JSON.parse(localStorage.getItem(key)||'[]'); return Array.isArray(rows)?rows.slice(0,12):[]; }
        catch { return fallback; }
    }
    function write(row) {
        const rows=[row,...read().filter(r=>r.id!==row.id)].sort((a,b)=>b.at-a.at).slice(0,12);
        fallback=rows;
        try { localStorage.setItem(key,JSON.stringify(rows)); } catch {}
        if (document.getElementById('mouxi-request-diagnostics')?.open) render();
    }
    function payload(body) {
        let total=0,images=0;
        const add = value => { if(typeof value==='string')total+=estimate(value); };
        const parts = arr => {
            for(const p of arr||[]) {
                if(typeof p?.text==='string')add(p.text);
                else if(p?.image_url || p?.inline_data || p?.inlineData)images++;
            }
        };
        if(Array.isArray(body.messages)) for(const m of body.messages) {
            if(Array.isArray(m.content))parts(m.content); else add(m.content);
        }
        else {
            parts(body.system_instruction?.parts);
            for(const m of body.contents||[])parts(m.parts);
        }
        return {total,images};
    }
    function begin(body, data) {
        const {total,images}=payload(body);
        let remaining=total;
        const take=n=>{ const v=Math.min(remaining,Math.max(0,n||0));remaining-=v;return v; };
        let base=String(data.base||'');
        const extract = values => {
            let count=0;
            for(const v of values||[]) {
                if(typeof v!=='string'||!v.trim())continue;
                const at=base.indexOf(v);
                if(at!==-1){count+=estimate(v);base=base.slice(0,at)+base.slice(at+v.length);}
            }
            return count;
        };
        const world=take(extract(data.world));
        const persona=take(extract(data.persona));
        const memory=take(estimate(data.memory)+extract(data.legacyMemory));
        const history=take(data.history.reduce((n,m)=>n+estimate(textOf(m)),0));
        const system=take(estimate(base.replace('【动态插入: 聊天记录】','')));
        const row={id:globalThis.crypto?.randomUUID?.()||String(Date.now())+Math.random(),at:Date.now(),
            model:String(data.model||'').slice(0,160),chat:String(data.chat||'').slice(0,80),
            background:!!data.background,total,images,status:'请求中',usage:null,
            parts:[['基础提示词',system],['人设',persona],['世界书',world],['聊天历史',history],['长期记忆',memory],['其他指令及格式',remaining]],
            theater:data.theater||{compacted:0,saved:0,full:0}};
        write(row);
        return row;
    }
    function finish(row, usage, status='完成', estimatedOutput=null) {
        if(!row)return;
        const num=n=>Number.isFinite(n)&&n>=0?n:null;
        write({...row,status,estimatedOutput:num(estimatedOutput),usage:usage?{input:num(usage.input),output:num(usage.output)}:null});
    }
    function render() {
        const target=document.getElementById('mouxi-request-diagnostics-body');
        if(!target)return;
        const rows=read();
        target.replaceChildren();
        const add=(parent,tag,content,style)=>{
            const el=document.createElement(tag);el.textContent=content;if(style)el.style.cssText=style;parent.append(el);return el;
        };
        if(!rows.length){add(target,'p','还没有聊天生成记录。手动生成或智慧主动消息后显示。');return;}
        const row=rows[0];
        const n=v=>Number.isFinite(v)?v.toLocaleString('zh-CN'):'未返回';
        add(target,'div',row.chat+' · '+row.model+' · '+row.status,'font-size:13px;overflow-wrap:anywhere');
        add(target,'small',new Date(row.at).toLocaleString()+(row.background?' · 主动消息':' · 手动生成'));
        add(target,'div','输入 '+(row.usage?.input!=null?n(row.usage.input)+'（API）':n(row.total)+'（估算）')+ ' / 输出 '+(row.usage?.output!=null?n(row.usage.output)+'（API）':row.estimatedOutput!=null?n(row.estimatedOutput)+'（估算）':'未返回'),'font-size:18px;font-weight:600;margin:10px 0');
        add(target,'small','分项为本地文本估算；图片 '+row.images+' 张，未计入文本估算。API 数值以服务商返回为准。');
        const bar=add(target,'div','','display:flex;height:9px;border-radius:8px;overflow:hidden;margin:10px 0');
        const colors=['#7893b2','#a08fb5','#b49d7a','#80a58d','#b89b70','#b1b1b1'];
        row.parts.forEach(([label,value],i)=>{
            const block=add(bar,'span','','background:'+colors[i]+';flex:'+value+';min-width:0');
            if(!value)block.style.display='none';
            add(target,'div',label+' · '+n(value),'font-size:13px;line-height:1.8');
        });
        add(target,'p','小剧场：保留全文 '+row.theater.full+' 条；压缩 '+row.theater.compacted+' 条；预计少发送 '+n(row.theater.saved)+' Token。','font-size:12px;line-height:1.6');
        if(rows.length>1){
            const details=add(target,'details','');
            add(details,'summary','最近请求（最多 12 条）');
            for(const r of rows.slice(1))add(details,'div',new Date(r.at).toLocaleString()+' · '+r.chat+' · 输入 '+(r.usage?.input!=null?n(r.usage.input):n(r.total)+' 估')+' · '+r.status,'font-size:12px;line-height:1.7;overflow-wrap:anywhere');
        }
        const clear=add(target,'button','清除本地统计','margin-top:10px');
        clear.type='button';clear.className='btn btn-secondary';
        clear.onclick=()=>{fallback=[];try{localStorage.removeItem(key)}catch{}render()};
    }
    const timings=[];
    let renderQueued=false;
    function renderPerformance(){
        const target=document.getElementById('mouxi-performance-body');
        if(!target)return;
        target.replaceChildren();
        const add=(tag,text)=>{const el=document.createElement(tag);el.textContent=text;target.append(el);return el;};
        add('small','仅记录本次运行的本地耗时，不记录聊天内容；请求准备包含长期记忆，API到处理结束含生成及保存。');
        if(!timings.length){add('p','暂时没有性能数据。');return;}
        for(const name of new Set(timings.map(row=>row.name))){
            const rows=timings.filter(row=>row.name===name),last=rows.at(-1);
            add('div',name+'：最近 '+last.ms.toFixed(1)+' ms · 平均 '+(rows.reduce((n,row)=>n+row.ms,0)/rows.length).toFixed(1)+' ms');
        }
        const button=add('button','清除本次统计');button.type='button';button.className='btn btn-secondary';
        button.onclick=()=>{timings.length=0;renderPerformance();};
    }
    function timing(name,ms){
        if(!Number.isFinite(ms)||ms<0)return;
        timings.push({name,ms});
        if(timings.length>80)timings.shift();
        if(!document.getElementById('mouxi-performance')?.open||renderQueued)return;
        renderQueued=true;
        requestAnimationFrame(()=>{renderQueued=false;renderPerformance();});
    }
    function init(){
        const perfPanel=document.getElementById('mouxi-performance');
        perfPanel?.addEventListener('toggle',()=>{if(perfPanel.open)renderPerformance();});
        const panel=document.getElementById('mouxi-request-diagnostics');
        if(panel)panel.addEventListener('toggle',()=>{if(panel.open)render()});
        window.addEventListener('storage',e=>{if(e.key===key)render()});
        render();
    }
    if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init);else init();
    globalThis.MouxiRequestDiagnostics={begin,finish,payload,projectTheater,timing};
})();