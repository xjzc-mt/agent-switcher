const suite = require('./ui-support.cjs');
const assert = require('node:assert/strict');
const { ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { installMockKeychain, mockIdleClients } = require('./helpers/test-env.cjs');

module.exports = suite({ additionalArguments:['--test-relay','--test-tray-menu'] },
  async ({run, click, load, until, capture, pause}) => {
    const os = require('node:os');
    const root = os.homedir();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('ags-ui-home-'));
    installMockKeychain();
    const clients = mockIdleClients();
    const accounts = require('../dist/accounts');
    const { codexAgent } = require('../dist/agents/codex');
    const { claudeAgent } = require('../dist/agents/claude');
    assert.equal(codexAgent.homeDir, path.join(root,'.codex'));
    assert.equal(claudeAgent.homeDir, path.join(root,'.claude'));
    assert.ok(require('../dist/store').STORE_DIR.startsWith(root + path.sep));
    const { initializeDiagnostics, exportDiagnostics } = require('../dist/diagnostics');
    const logDir = path.join(root,'diagnostics');
    initializeDiagnostics(logDir,'0.1.7');
    const requests = [], balanceRequests = [], refreshes = [], restarts = [];
    let holdResponse;
    const server = require('node:http').createServer((req,res) => {
      if (req.url === '/anthropic/v1/models') {
        requests.push(req.url);
        res.setHeader('Content-Type','application/json');
        if (req.headers.authorization === 'Bearer bad' || req.headers['x-api-key'] === 'bad') res.statusCode = 401;
        const send = () => res.end(JSON.stringify(res.statusCode === 401
          ? { error:{ message:'invalid key' } }
          : { data:[{id:'deepseek-chat'},{id:'deepseek-reasoner'},{id:'claude-sonnet-4-6'}] }));
        if (holdResponse) holdResponse(send);
        else send();
        return;
      }
      if (!req.url.endsWith('/models')) {
        balanceRequests.push([req.url, req.headers.authorization]);
        if (req.url === '/v1/usage' && ['Bearer sk-example-live','Bearer sk-example-b'].includes(req.headers.authorization)) {
          return res.end(JSON.stringify({ isValid:true, unit:'USD', remaining:48.25 }));
        }
        res.statusCode = 404;
        return res.end('{}');
      }
      requests.push(req.url);
      if (req.headers.authorization === 'Bearer bad') res.statusCode = 401;
      const send = () => res.end(JSON.stringify(['embedding','zebra','gpt-5.4',...Array.from({length:60},(_,i)=>'model-'+i)]));
      if (holdResponse) holdResponse(send);
      else send();
    }).listen(0,'127.0.0.1');
    await once(server,'listening');
    const url = 'http://127.0.0.1:' + server.address().port + '/v1';
    const handlers = {
      getStatus:accounts.dashboard, addRelay:accounts.addRelayAccount, editRelay:accounts.editRelayAccount,
      probeRelay:accounts.probeRelayDraft, saveCurrentRelay:accounts.saveCurrentRelay,
      previewDeleteProfile:(id,name)=>accounts.previewRemoveAccount(accounts.resolveAgent(id || 'codex'),name),
      useProfile:(id,name)=>accounts.useAccount(accounts.resolveAgent(id),name),
      restartClient:(id)=>{ restarts.push(id); return { ok:true, message:'客户端已重启' }; },
      refreshAccount:(id,name,force,source)=>{
        refreshes.push([name,source]);
        return accounts.refreshAccount(accounts.resolveAgent(id),name,force,source);
      },
    };
    ipcMain.handle('fixture-relay', (_event,method,...args) => handlers[method](...args));
    try {
      for (const [name,api_key] of [['Live','sk-example-live'],['Z','bad'],['A','sk-example-a']]) {
        await accounts.addRelayAccount({base_url:url,api_key,name});
      }
      await accounts.useAccount(codexAgent,'Live');
      const sessions = path.join(codexAgent.homeDir,'sessions');
      fs.mkdirSync(sessions);
      for (const profile of accounts.dashboard()[0].profiles) {
        const provider=profile.meta.snapshot.relay.providerId;
        const slow=profile.name==='A';
        fs.writeFileSync(path.join(sessions,profile.name+'.jsonl'),[
          {type:'session_meta',payload:{model_provider:provider,model:'gpt-5.4'}},
          {type:'event_msg',timestamp:'2026-12-16T00:00:00Z',payload:{type:'task_started'}},
          {type:'token_usage_record',timestamp:'2026-12-16T00:00:01Z',payload:{usage:{output_tokens:slow?20:94}}},
          {type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{
            input_tokens:15200000,output_tokens:3200000,cached_input_tokens:slow?0:11856000,
          }}}},
        ].map(row=>JSON.stringify(row)).join('\n'));
      }
      await load();
      await until("!refreshBatches.size && !refreshQueue.jobs.size");
      assert.deepEqual(requests,[]);
      await run(`window.q=s=>document.querySelector(s); window.qa=s=>Array.from(document.querySelectorAll(s));
        window.fill=(s,text)=>{const el=q(s);el.value=text;el.dispatchEvent(new Event('input',{bubbles:true}));};true`);
      assert.deepEqual(await run(`[qa('.active-session-card .detail-header-actions button').map(b=>b.getAttribute('aria-label')||b.innerText.trim()),qa('.relay-metrics>div').length,
        q('.relay-total b').innerText,q('.relay-io').offsetHeight,q('.relay-total>div').offsetHeight,
        qa('.relay-card').map(c=>c.dataset.profile),qa('.relay-card .relay-compact>div').length]`),
        [['启动或重启 Codex 客户端'],4,'18.4M',30,35,['A','Z'],4]);
      assert.equal(await run(`q('.matrix-title h4').firstChild.textContent.trim()`), '其他备用');
      const cardSize = () => run(`(() => {
        const card=q('.active-session-card').getBoundingClientRect();
        const divider=q('.current-quota').getBoundingClientRect();
        return [card.height,card.bottom-divider.top-2]; // Exclude the divider and the card border.
      })()`);
      const liveSize = await cardSize();
      assert.equal(liveSize[1], 60);
      assert.ok(liveSize[0] >= 129 && liveSize[0] <= 133, `unexpected active card height: ${liveSize[0]}`);
      // Switching between relay, official Plus, and unqueried official states must cause 0px active-card height jump.
      const stateHeights = await run(`(() => {
        const a = agentsData[0], origStatus = a.status, origProfiles = a.profiles.map(p => p.isActive);
        try {
          const hRelay = q('.active-session-card').getBoundingClientRect().height;
          a.profiles.forEach((p, i) => p.isActive = i === 1);
          a.status = { available:true, state:'ok', account:'plus@example.test', plan:'plus', fetchedAt:new Date().toISOString(),
            quota:{ plan:'plus', primaryWindow:{ windowMins:300, usedPercent:25, resetsAt:Math.floor(Date.now()/1000)+3600 }, secondaryWindow:{ windowMins:10080, usedPercent:40, resetsAt:Math.floor(Date.now()/1000)+86400 } } };
          renderWorkbench();
          const hPlus = q('.active-session-card').getBoundingClientRect().height;
          a.status = { available:true, state:'unverified', account:'pending@example.test', plan:'plus' };
          renderWorkbench();
          const hPending = q('.active-session-card').getBoundingClientRect().height;
          return [hRelay, hPlus, hPending];
        } finally {
          a.status = origStatus;
          a.profiles.forEach((p, i) => p.isActive = origProfiles[i]);
          renderWorkbench();
        }
      })()`);
      assert.equal(stateHeights[0], stateHeights[1], `relay vs Plus height mismatch: ${stateHeights}`);
      assert.equal(stateHeights[0], stateHeights[2], `relay vs pending height mismatch: ${stateHeights}`);
      const geometry = await run(`(() => {
        const metrics=q('.active-session-card .relay-metrics');
        const svg=metrics.querySelector('.relay-flow-arrow');
        const b=metrics.querySelector('.relay-total b').getBoundingClientRect();
        const box=svg.getBoundingClientRect();
        const center=svg.querySelector('circle').cy.baseVal.value;
        return [box.width,box.height,center,box.top+center-b.top-b.height/2,
          [...metrics.querySelectorAll('.relay-sep')].map(el=>el.offsetHeight),
          metrics.scrollWidth<=metrics.clientWidth,
          getComputedStyle(svg.querySelector('.relay-flow-dash')).animationName ===
            (matchMedia('(prefers-reduced-motion:reduce)').matches ? 'none' : 'relay-flow')];
      })()`);
      assert.deepEqual(geometry,[24,39,24.5,0,[26,26,26],true,true]);
      await run("q('.active-session-card').style.width='556px'");
      assert.equal(await run("getComputedStyle(q('.relay-metrics')).paddingLeft"),'0px');
      assert.deepEqual(await cardSize(),liveSize);
      await run("q('.active-session-card').style.width=''");
      const headings = ['吞吐速率','缓存命中','计算价值','已用 Token'];
      const metrics = scope => run(`qa('${scope} .relay-metrics small').map(s=>s.innerText)`);
      assert.deepEqual(await metrics('.active-session-card'),headings);
      assert.deepEqual(await run(`qa('.active-session-card .relay-metrics b').map(b=>b.innerText)`),['94 tok/s','78%','$59.32','18.4M']);
      assert.deepEqual(await run(`qa('.relay-card[data-profile=A] small').map(s=>s.innerText)`),['吞吐','已用']);
      assert.deepEqual(await run(`qa('.relay-card[data-profile=A] .relay-compact b').map(b=>b.innerText)`),['20 t/s','18.4M']);
      assert.deepEqual(await run(`qa('.relay-card .relay-compact b').map(b=>getComputedStyle(b).backgroundColor)`),
        Array(4).fill('rgba(0, 0, 0, 0)'));
      assert.match(await run("q('.relay-compact .relay-low').dataset.tooltip"),/近期实测输出吞吐偏慢.*缓存命中偏低（0%）/);
      // Force even stale standby deadlines due. Both queue admission and the IPC path must stay local.
      await require('../dist/settings').saveSettings({ showResetTimes:true, openPrivateLogin:true, liveRefreshInterval:'1m', spareRefreshInterval:'5m' });
      await run(`settings.liveRefreshInterval='1m';settings.spareRefreshInterval='5m'`);
      await until("quotaInitialized");
      for (const source of ['automatic','on-open']) {
        await run(`{
          const agent=agentsData[0];
          for(const row of [agent,...agent.profiles]) row.refreshAt=row.hotRefreshAt=0;
          const done=refreshAll(false,'codex','${source}');
          if (q('#refreshIcon').classList.contains('spin') || q('#btnRefresh').getAttribute('aria-busy')==='true')
            throw new Error('A local scan must not show network activity');
          done;
        }`);
        await until("!refreshBatches.size && !refreshQueue.jobs.size");
      }
      // The active relay may change after enqueue and before the next microtask drains it.
      assert.equal(await run(`(async () => {
        const live=agentsData[0].profiles.find(p=>p.isActive);
        const pending=requestRefresh('codex',live.name,false,1,'automatic');
        live.isActive=false;
        try { return (await pending).skipped; }
        finally { live.isActive=true; }
      })()`),true);
      assert.deepEqual(refreshes,[['Live','automatic'],['Live','on-open']]);
      assert.deepEqual(requests,[]);
      assert.deepEqual(exportDiagnostics().operations,[]);
      assert.deepEqual(fs.readdirSync(logDir),[]);
      await run("refreshAll(true,'codex')");
      assert.deepEqual(requests,Array(3).fill('/v1/models'));
      const firstBalanceCount = balanceRequests.length;
      assert.equal(await run("q('.relay-header-balance .relay-balance-val')?.innerText"),'$48.25');
      assert.equal(await run("getComputedStyle(q('.relay-header-balance .relay-balance-val')).color"),'rgb(21, 112, 76)');
      assert.deepEqual(await run("qa('.active-session-card .relay-metrics b').slice(0,2).map(b=>getComputedStyle(b).color)"),
        ['rgb(23, 32, 51)','rgb(23, 32, 51)']);
      assert.deepEqual(await cardSize(),liveSize);
      // Verify 0px geometry shift across ample / low / error header balance tones.
      const toneBoxes = await run(`(() => {
        const el = q('.relay-header-balance');
        return ['ample', 'low', 'error'].map(t => {
          el.dataset.tone = t;
          const r = el.getBoundingClientRect();
          return [Math.round(r.width), Math.round(r.height)];
        });
      })()`);
      assert.deepEqual(toneBoxes[0], toneBoxes[1]);
      assert.deepEqual(toneBoxes[0], toneBoxes[2]);
      assert.equal(await run("q('.relay-card[data-profile=Z] .relay-error').innerText"),'密钥无效');
      assert.match(await run("q('.relay-compact .relay-failed').dataset.tooltip"),/401.*94 tok\/s/);
      assert.match(await run("q('.relay-metrics>div:first-child b').dataset.tooltip"),/94 tok\/s.*上次连通测速 \d+ms/);
      assert.equal(await run("q('.relay-metrics').scrollWidth<=q('.relay-metrics').clientWidth"),true);
      assert.deepEqual(await run(`[trayGroups[0].current.relay.throughputCompact,trayGroups[0].current.relay.balanceText,trayGroups[0].alternates[1].relay.probeError]`),
        ['94 t/s','$48.25','密钥无效']);
      await capture('relay-main');
      await run("agentsData[0].status.relay=agentsData[0].profiles.find(p=>p.name==='Z').meta.snapshot.relay;renderWorkbench()");
      assert.equal(await run("q('.relay-metrics>div:first-child .relay-error.relay-failed').innerText"),'密钥无效');
      assert.match(await run("q('.relay-metrics .relay-failed').dataset.tooltip"),/401.*94 tok\/s/);
      assert.deepEqual(await cardSize(),liveSize);
      await run("agentsData[0].status.relay={...agentsData[0].status.relay,totalTokens:0,used:'—'};renderWorkbench()");
      assert.equal(await run("qa('.relay-flow-arrow,.relay-io').length"),0);
      assert.deepEqual(await cardSize(),liveSize);
      await run('loadStatus()');
      await run("openAccountDetails('codex','Live')");
      assert.equal(await run("q('#accountSearch').placeholder"),'搜索…');
      assert.deepEqual(await metrics('.relay-usage'),['剩余余额','吞吐速率','缓存命中','已用 · 约$59.32']);
      assert.deepEqual(await run(`qa('.relay-usage .relay-metrics b').map(b=>b.innerText)`),['$48.25','94 tok/s','78%','18.4M']);
      assert.deepEqual(await run(`(()=>{const s=getComputedStyle(q('.relay-usage .relay-balance-metric b'));return [s.fontSize,s.color];})()`),
        ['16.5px','rgb(21, 112, 76)']);
      assert.equal(await run("q('.relay-usage .relay-metrics').scrollWidth<=q('.relay-usage').clientWidth"),true);
      assert.match(await run("q('.relay-key-row').innerText"),/密钥.*延迟\s*\d+ms/s);
      await pause(150);
      await capture('relay-usage');
      assert.equal(await run("q('dialog:has(.relay-usage)').offsetWidth"),420);
      assert.equal(await run("qa('.relay-usage .relay-flow-arrow,.relay-usage .relay-io').length"),0);
      assert.deepEqual(await run("qa('.relay-usage .relay-sep').map(el=>el.offsetHeight)"),[22,22,22]);
      assert.equal(await run("q('.relay-heading span').textContent"),'可见模型（未限制，使用客户端默认）');
      assert.equal(await run("q('.relay-balance-note')"),null);
      await run(`(() => {
        const live = agentsData[0].profiles.find(p => p.name === 'Live').meta.snapshot.relay;
        window.prevLiveRelay = { ...live };
        Object.assign(live, { balanceUnlimited:true, balanceUsedText:'$17.31', balanceText:'不限额', balanceCompact:'不限额', balanceTight:'不限额' });
        agentsData[0].status.relay = live;
        renderWorkbench();
        syncTray(true);
        updateAccountDetails();
      })()`);
      assert.equal(await run("q('.relay-header-balance .relay-balance-val').innerText"),'不限额');
      assert.equal(await run("q('.relay-header-balance').dataset.tooltip"),'令牌为无限额度（已用 $17.31），在网站控制台改为具体额度可显示余额');
      assert.equal(await run("q('.relay-balance-note')?.innerText"),'令牌为无限额度（已用 $17.31），在网站控制台改为具体额度可显示余额');
      assert.equal(await run("q('.relay-usage .relay-metrics').scrollWidth<=q('.relay-usage').clientWidth"),true);
      assert.deepEqual(await cardSize(),liveSize);
      assert.deepEqual(await run("[trayGroups[0].current.relay.balanceUnlimited,trayGroups[0].current.relay.balanceUsedText]"),[true,'$17.31']);
      await run(`(() => {
        Object.assign(agentsData[0].profiles.find(p => p.name === 'Live').meta.snapshot.relay, window.prevLiveRelay);
        agentsData[0].status.relay = agentsData[0].profiles.find(p => p.name === 'Live').meta.snapshot.relay;
        renderWorkbench();
        syncTray(true);
        updateAccountDetails();
      })()`);
      await click('[data-action="handleExportProfile"]');
      await until("!!q('dialog.export-dialog[open]')");
      await click('dialog.export-dialog[open] [data-export-tab="plain"] input');
      assert.deepEqual(await run("({disabled:q('dialog.export-dialog[open] [data-export-format=rt]').disabled,sub:q('dialog.export-dialog[open] [data-export-format=rt]>span').textContent})"), { disabled: true, sub: '无可用 RT' });
      await click('dialog.export-dialog[open] [data-cancel]');
      await click('[data-close-dialog]');
      await until("!q('[data-account-details]')");
      await run("handleTrayCommand({action:'refresh',agent:'codex'})");
      assert.equal(requests.length,6);
      // Second batch refresh must reuse remembered 'sub2api' (1 request) and skip remembered 'none' on 'A' (0 requests).
      assert.equal(balanceRequests.length - firstBalanceCount, 1);
      for (const source of ['manual','tray']) {
        assert.deepEqual(refreshes.filter(([,s])=>s===source).map(([name])=>name).sort(),['A','Live','Z']);
        const records = exportDiagnostics().operations.filter(r=>r.trigger===source);
        assert.equal(records.length,3);
        assert.ok(records.every(r=>r.steps.some(s=>s.step==='relay-probe')));
        assert.equal(records.filter(r=>r.result==='failed').length,1);
      }
      assert.doesNotMatch(JSON.stringify(exportDiagnostics()),/127\.0\.0\.1|https?:|sk-example|gpt-5|Live/);
      // Add official Plus (2-row) and Pro (single-row) layout fixtures only after the network assertions.
      await run(`agentsData[0].profiles.push(
        {name:'Plus',refreshAt:Date.now()+600000,meta:{snapshot:{
          available:true,state:'ok',plan:'plus',account:'plus@example.test',quota:{
            primaryWindow:{windowMins:300,usedPercent:12},secondaryWindow:{windowMins:10080,usedPercent:40}
          }
        }}},
        {name:'Pro',refreshAt:Date.now()+600000,meta:{snapshot:{
          available:true,state:'ok',plan:'pro',account:'pro@example.test',quota:{
            primaryWindow:{windowMins:10080,usedPercent:18}
          }
        }}}
      );renderWorkbench();`);
      assert.equal(await run("q('[data-family=pro] .account-card').offsetHeight"),await run("q('.relay-card').offsetHeight"));
      assert.ok(await run("q('.relay-card').offsetHeight < q('[data-family=plus] .account-card').offsetHeight"));
      await run("window.liveStatus=agentsData[0].status;agentsData[0].status=agentsData[0].profiles.find(p=>p.name==='Plus').meta.snapshot;renderWorkbench()");
      assert.equal(await run("qa('.current-quota .quota-cell').length"),2);
      assert.deepEqual(await cardSize(),liveSize);
      await run("agentsData[0].status=window.liveStatus;renderWorkbench()");
      assert.deepEqual(await cardSize(),liveSize);
      await run("setAccountLayout('rows')");
      await until("q('.relay-card').offsetHeight===44");
      assert.deepEqual(await run("qa('[data-family=__relay__] .row-window-head span').map(s=>s.innerText)"),['吞吐','缓存','已用']);
      assert.equal(await run("q('[data-family=__relay__] .account-group-head').offsetHeight"),32);
      assert.deepEqual(await run("qa('.relay-card[data-profile=Z] .relay-compact b').map(b=>b.innerText)"),['密钥无效','78%','18.4M']);
      assert.ok(await run(`qa('[data-family=__relay__] .row-window-head span').every((h,i)=>{
        const cell=qa('.relay-card .relay-compact>div')[i];
        return Math.abs(cell.getBoundingClientRect().left-h.getBoundingClientRect().left)<1;
      })`));
      assert.ok(await run("q('.relay-card .account-email-sub').offsetWidth>80"));
      assert.equal(await run(`['.account-card','.card-resources','.card-actions'].every(s=>{
        const box=group=>q('[data-family='+group+'] '+s).getBoundingClientRect();
        return box('plus').left===box('__relay__').left && box('plus').right===box('__relay__').right;
      })`),true);
      // Verify 3-col small card mixed fallback (余额 vs 已用) and 4-col adaptive row header when a standby relay has balance.
      await run(`{
        const pA = agentsData[0].profiles.find(p => p.name === 'A');
        pA.meta.snapshot.relay = {
          ...pA.meta.snapshot.relay,
          throughputCompact:'1280 t/s', throughputTight:'1.3K t/s',
          hasBalance:true, balanceText:'$1,280.50', balanceCompact:'$1.28K', balanceTight:'$1.3K', balanceTone:'ample',
        };
        renderWorkbench();
      }`);
      assert.deepEqual(await run("qa('[data-family=__relay__] .row-window-head span').map(s=>s.innerText)"),['吞吐','缓存','已用','余额']);
      assert.deepEqual(await run("qa('.relay-card[data-profile=A] .relay-compact b').map(b=>b.innerText)"),['1280 t/s','0%','18.4M','$1,280.50']);
      assert.deepEqual(await run("qa('.relay-card[data-profile=Z] .relay-compact b').map(b=>b.innerText)"),['密钥无效','78%','18.4M','—']);
      await run("setAccountLayout('cards')");
      assert.deepEqual(await run("qa('.relay-card[data-profile=A] small').map(s=>s.innerText)"),['吞吐','余额']);
      assert.deepEqual(await run(`(()=>{const b=qa('.relay-card[data-profile=A] .relay-compact b')[1],s=getComputedStyle(b);return [b.innerText,s.color,s.backgroundColor];})()`),
        ['$1.28K','rgb(21, 112, 76)','rgba(0, 0, 0, 0)']);
      // Narrowing the card to 180px automatically switches both throughput and balance to tight K units.
      await run("q('.relay-card[data-profile=A]').style.width='180px'");
      assert.deepEqual(await run("qa('.relay-card[data-profile=A] .relay-compact b').map(b=>b.innerText)"),['1.3K t/s','$1.3K']);
      await run("q('.relay-card[data-profile=A]').style.width=''");
      assert.deepEqual(await run("qa('.relay-card[data-profile=Z] small').map(s=>s.innerText)"),['吞吐','已用']);
      await run("setAccountLayout('rows')");
      await capture('relay-rows');
      await run("agentsData[0].profiles.splice(-2,2);renderWorkbench()");
      await run("openSaveModal('codex')");
      await click('#addTab-relay');
      assert.deepEqual(await run("qa('#addPanel-relay .grouped-form>.grouped-row>span').map(el=>el.innerText)"),['名称','地址','密钥']);
      await run(`fill('#relayName','New');fill('.relay-url','${url}');fill('.relay-key','sk-fixture-new')`);
      assert.equal(await run("$('btnConfirmSave').disabled"),false);
      const stars = () => run(`qa('#relayPicker [aria-pressed=true]').map(b=>b.dataset.starModel)`);
      const note = () => run("q('.relay-model-note').textContent");
      assert.equal(await note(),'选中的模型将显示在 Codex /model 列表中；不选则保持客户端默认');
      assert.equal(await run("!!q('#relayPicker .relay-search')"),false);
      assert.equal(await run("q('[data-action=fetchRelayModels]').innerText.trim()"),'获取模型');
      await capture('relay-before-probe');
      assert.equal(requests.length,6);

      // Hold each response until both the initiating control and its sibling have been exercised.
      async function checkProbe(selector,buttons,expected,whileBusy) {
        let release;
        holdResponse = send => { release = send; };
        const target = JSON.stringify(selector), group = JSON.stringify(buttons);
        await run(`q(${target}).focus();q(${target}).click()`);
        try {
          for (let i=0;i<100 && !release;i++) await pause(15);
          assert.ok(release, selector);
          if (whileBusy) await whileBusy();
          assert.equal(await run(`qa(${group}).every(b=>b.disabled && b.getAttribute('aria-busy')==='true' && b.querySelector('svg.spin'))`),true);
          await run(`qa(${group}).forEach(b=>b.click())`);
        } finally {
          holdResponse = undefined;
          release?.();
        }
        await until(`qa(${group}).every(b=>!b.disabled && b.getAttribute('aria-busy')==='false' && !b.querySelector('svg.spin'))`);
        assert.equal(requests.length,expected);
        if (!whileBusy) assert.equal(await run(`document.activeElement===q(${target})`),true,selector);
      }
      const fetchButton = '[data-action=fetchRelayModels]', detailButtons = '[data-action=refreshRelay]';
      await checkProbe(fetchButton,fetchButton,7);
      assert.equal(exportDiagnostics().operations.length,7);
      await until("!!q('.relay-tray')");
      assert.equal(await run("q('.relay-tray .relay-search').placeholder"),'搜索模型…');
      assert.deepEqual(await run(`[q('.model-scroll-box').clientHeight, q('.model-scroll-box').scrollHeight>112,
        q('.relay-pill').dataset.starModel,qa('.relay-pill').at(-1).dataset.starModel]`),[112,true,'gpt-5.4','embedding']);
      assert.equal(await note(),'未选择特定模型，将保持 Codex 默认列表');
      assert.equal(await run("q('.relay-pill').textContent"),'gpt-5.4');
      // Selecting a pill down the list must NOT move its position or reorder pills.
      const orderBefore = await run("qa('#relayPicker .relay-pill').map(b=>b.dataset.starModel)");
      await click('[data-star-model=zebra]');
      assert.deepEqual(await run("qa('#relayPicker .relay-pill').map(b=>b.dataset.starModel)"),orderBefore);
      await click('[data-star-model="gpt-5.4"]');
      assert.deepEqual(await run("qa('#relayPicker .relay-pill').map(b=>b.dataset.starModel)"),orderBefore);
      assert.equal(await run("getComputedStyle(q('[data-star-model=\"gpt-5.4\"]')).backgroundColor"),'rgb(238, 242, 255)');
      // Unmatched search shows empty hint and pressing Enter never fabricates a fake model or submits the modal.
      await run(`fill('.relay-search','qian');q('.relay-search').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
      assert.equal(await run("q('#relayPicker .relay-model-empty')?.textContent"),'未找到匹配的模型');
      assert.equal(await run("qa('#relayPicker .relay-pill').length"),0);
      assert.equal(await run("$('saveModalOverlay').open"),true);
      await run("fill('.relay-search','')");
      assert.deepEqual(await stars(),['gpt-5.4','zebra']);
      await run(`fill('.relay-url','${url}/new')`);
      assert.deepEqual(await stars(),['gpt-5.4','zebra']);
      assert.equal(await run("qa('#relayPicker .relay-pill').length"),2);
      await click('[data-star-model=zebra]');
      await run(`fill('.relay-key','bad')`);
      assert.deepEqual(await stars(),['gpt-5.4']);
      await checkProbe(fetchButton,fetchButton,8);
      assert.match(await run("$('addAccountError').textContent"),/401/);
      await run(`fill('.relay-url','${url}');fill('.relay-key','sk-fixture-new')`);
      await checkProbe(fetchButton,fetchButton,9);
      await checkProbe(fetchButton,fetchButton,10,()=>run(`q('.relay-key').focus();fill('.relay-key','sk-changed')`));
      assert.deepEqual(await run("[document.activeElement===q('.relay-key'),qa('.relay-pill').length,q('#relayPicker .relay-tools b').textContent]"),
        [true,1,'—']);
      await checkProbe(fetchButton,fetchButton,11,()=>run(`q('.relay-search').focus();fill('.relay-search','zeb')`));
      assert.equal(await run("document.activeElement===q('.relay-search') && !!q('[data-star-model=zebra]')"),true);
      await run("fill('.relay-search','')");
      await pause(150);
      await capture('relay-add');
      await click('#btnConfirmSave');
      await until("!!q('.relay-card[data-profile=New]')");
      await run("openAccountDetails('codex','New')");
      assert.deepEqual(await run(`[qa('dialog[open] .relay-pill[aria-pressed=true]').map(b=>b.dataset.starModel),
        qa('dialog[open] .relay-pill').length>2,q('[data-action=expandRelay]').getAttribute('aria-expanded'),
        qa('.relay-usage .relay-metrics>div').length,qa('.account-actions button').map(b=>b.innerText.trim())]`),
        [['gpt-5.4'],true,'true',4,['删除','导出']]);
      await pause(150);
      assert.equal(await run("q('.relay-usage .relay-metrics b').innerText"),'—');
      assert.equal(await run("qa('.relay-usage .relay-flow-arrow,.relay-usage .relay-io').length"),0);
      assert.equal(await run("q('.relay-heading span').textContent"),'可见模型（1）');
      assert.match(await run("q('.relay-heading span').dataset.tooltip"),/首个.*默认/);
      assert.equal(await run("q('.relay-usage .relay-search').placeholder"),'搜索模型…');
      // Verify detail model list preserves exact order & scrollTop on toggle, and Enter never fabricates fake models.
      const detailOrder = await run("qa('.relay-usage .relay-pill').map(b=>b.dataset.starModel)");
      await run("q('.relay-usage .model-scroll-box').scrollTop = 44");
      await click('.relay-usage [data-star-model=zebra]');
      await until("qa('.relay-usage [aria-pressed=true]').length===2");
      assert.deepEqual(await run("qa('.relay-usage .relay-pill').map(b=>b.dataset.starModel)"),detailOrder);
      assert.ok(await run("Math.abs(q('.relay-usage .model-scroll-box').scrollTop - 44) <= 1"));
      await run(`fill('.relay-usage .relay-search','qian');q('.relay-usage .relay-search').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
      assert.equal(await run("q('.relay-usage .relay-model-empty')?.textContent"),'未找到匹配的模型');
      await run("fill('.relay-usage .relay-search','')");
      await capture('relay-detail');
      assert.equal(requests.length,11);
      await click('[data-action=expandRelay]');
      assert.deepEqual(await run("[!!q('.relay-usage .relay-search'),qa('dialog[open] .relay-pill').length]"),[false,2]);
      await click('[data-action=expandRelay]');
      assert.equal(await run("q('.relay-usage .relay-pill').textContent"),'✓gpt-5.4');
      await click('.relay-usage [data-star-model=zebra]');
      await until("qa('.relay-usage [aria-pressed=true]').length===1");
      assert.equal(requests.length,11);
      assert.equal(await run("qa('[data-action=refreshRelay]').length"),2);
      await checkProbe('.relay-line '+detailButtons,detailButtons,12);
      await checkProbe('.relay-tools '+detailButtons,detailButtons,13);
      await checkProbe('.relay-tools '+detailButtons,detailButtons,14,()=>run("updateAccountDetails()"));
      await click('[data-action=editRelay][data-field=url]');
      await run("fill('.relay-edit .relay-url','"+url+"/next')");
      await click('[data-action=saveRelayEdit]');
      await until("q('.relay-sub-url code')?.textContent.endsWith('/next')");
      // Single-row key edit uses text + CSS disc mask (never type=password) and Escape exits edit without closing modal.
      await click('[data-action=editRelay][data-field=key]');
      assert.deepEqual(await run(`(()=>{const k=q('.relay-edit .relay-key'),s=getComputedStyle(k);return [document.activeElement===k,k.type,s.webkitTextSecurity,s.outlineStyle,s.borderTopColor,qa('dialog[open]').length];})()`),
        [true,'text','disc','none','rgb(129, 140, 248)',1]);
      await click('[data-action=toggleRelayKey]');
      assert.equal(await run("getComputedStyle(q('.relay-edit .relay-key')).webkitTextSecurity"),'none');
      await run("q('.relay-edit .relay-key').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
      assert.deepEqual(await run("[!!q('.relay-edit'),qa('dialog[open]').length]"),[false,1]);
      await click('[data-close-dialog]');
      await until("!q('[data-account-details]')");
      await run("openAccountDetails('codex','Live')");
      fs.writeFileSync(path.join(codexAgent.homeDir,'models_cache.json'),JSON.stringify({models:[{
        slug:'gpt-5.4',display_name:'Fixture',visibility:'list',supported_in_api:true,supported_reasoning_levels:[],
        support_verbosity:true,shell_type:'shell_command',truncation_policy:{},apply_patch_tool_type:'freeform',base_instructions:'test',priority:0
      }]}));
      clients.runningClients = async()=>['Codex'];
      for (const name of ['gpt-5.4','zebra']) {
        await click('.relay-usage [data-star-model="'+name+'"]');
        await until(`!!q('.relay-usage [data-star-model="${name}"][aria-pressed=true]') && !!q('.toast-item.ok')`);
        assert.deepEqual(await run("qa('#toastBox .toast-message').map(el=>el.textContent)"),['可见模型已更新，重启客户端后生效']);
        assert.equal(await run("q('#toastBox .toast-action')?.textContent"),'立即重启');
        assert.equal(await run("q('.relay-restart-note [data-action=restartRelayClient]')?.textContent"),'立即重启');
      }
      await click('#toastBox .toast-action');
      await until("q('#toastBox .toast-message')?.textContent==='客户端已重启' && !q('.relay-restart-note')");
      assert.deepEqual(restarts,['codex']);
      mockIdleClients();
      await click('[data-action=handleDeleteProfile]');
      await until("!!q('[data-delete-logout]')");
      assert.match(await run("q('.delete-logout-choice').innerText"),/同时清除当前客户端 API 配置/);
      await click('[data-close-dialog]');
      await until("!q('[data-account-details]')");
      await accounts.removeAccount(codexAgent,'Live');
      await run("loadStatus()");
      await click('[data-action=saveCurrentRelay]');
      await until("agentsData[0].active==='127.0.0.1'");
      assert.equal(await run("!!q('[data-action=saveCurrentRelay]')"),false);
      assert.equal(requests.length,14);

      // Claude Code API flow: lit-up sidebar, grayed-out official login, 2x2 four-slot model mapping, and ~/.claude/settings.json sync.
      const claudeUrl = 'http://127.0.0.1:' + server.address().port + '/anthropic';
      await click('#nav-claude');
      assert.equal(await run('currentTab'),'claude');
      assert.equal(await run("q('.platform-empty .is-disabled-action')?.getAttribute('aria-disabled')"),'true');
      await click('.platform-empty [data-action="openSaveModal"][data-tab="relay"]');
      assert.deepEqual(await run("[activeDialog.tab,q('#addTab-local').getAttribute('aria-disabled'),qa('#addPanel-relay [data-claude-slot]').length]"),
        ['relay','true',4]);
      // Verify single-layer clean input focus (no double bright purple outline on 4-slot inputs).
      await run("q('[data-claude-slot=model]').focus()");
      assert.equal(await run("getComputedStyle(q('[data-claude-slot=model]')).outlineStyle"),'none');
      await run(`fill('#relayName','ClaudeDS');fill('#addPanel-relay .relay-url','${claudeUrl}');fill('#addPanel-relay .relay-key','sk-example-live')`);
      await click('[data-action=fetchRelayModels]');
      await until("qa('#relayPicker [data-action=pickClaudeModel]').length===3");
      await click('#relayPicker [data-star-model="deepseek-chat"]');
      assert.equal(await run("q('[data-claude-slot=model]').value"),'deepseek-chat');
      await click('[data-action=syncClaudeSlots]');
      assert.deepEqual(await run("qa('#relayPicker [data-claude-slot]').map(i=>i.value)"),
        ['deepseek-chat','deepseek-chat','deepseek-chat','deepseek-chat']);
      await click('#relayPicker [data-slot-cell="opus"]');
      await click('#relayPicker [data-star-model="deepseek-reasoner"]');
      assert.equal(await run("q('[data-claude-slot=opus]').value"),'deepseek-reasoner');
      await click('#btnConfirmSave');
      await until("agentsData.find(a=>a.id==='claude')?.profiles.length===1 && !$('saveModalOverlay').open");
      await click('.relay-card [data-action="handleSwitchProfile"]');
      await until("agentsData.find(a=>a.id==='claude')?.active==='ClaudeDS'");
      // Claude active card must not show desktop client restart button and writes ~/.claude/settings.json on disk.
      assert.equal(await run("!!q('.active-session-card .btn-restart-client')"),false);
      const writtenClaudeSettings = JSON.parse(fs.readFileSync(path.join(claudeAgent.homeDir,'settings.json'),'utf8'));
      assert.equal(writtenClaudeSettings.env.ANTHROPIC_BASE_URL, claudeUrl);
      assert.equal(writtenClaudeSettings.env.ANTHROPIC_AUTH_TOKEN, 'sk-example-live');
      assert.equal(writtenClaudeSettings.env.ANTHROPIC_MODEL, 'deepseek-chat');
      assert.equal(writtenClaudeSettings.env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'deepseek-reasoner');
      // Right-click detail dialog allows live slot clearing and macOS tray exposes the claude group.
      await run("openAccountDetails('claude','ClaudeDS')");
      await click('dialog[open] [data-action=clearClaudeSlot][data-slot=haiku]');
      await until("!(agentsData.find(a=>a.id==='claude').status.relay.claudeModels?.haiku)");
      assert.equal(JSON.parse(fs.readFileSync(path.join(claudeAgent.homeDir,'settings.json'),'utf8')).env.ANTHROPIC_DEFAULT_HAIKU_MODEL, undefined);
      assert.equal(await run("lastTrayState?.groups?.some(g=>g.id==='claude' && g.current?.label==='ClaudeDS')"), true);
      await click('[data-close-dialog]');
      await until("!q('[data-account-details]')");

      // Spare Claude API cards must group under API (__relay__), align 3/4-col row headers, and isolate detail probe busy states per platform.
      await accounts.addRelayAccount({ agent:'claude', name:'A', base_url:claudeUrl, api_key:'bad' });
      await accounts.addRelayAccount({ agent:'claude', name:'B', base_url:claudeUrl, api_key:'sk-example-b' });
      await run("loadStatus()");
      await run("setAccountLayout('cards')");
      assert.deepEqual(await run("qa('#accountGrid .account-plan-group').map(g=>[g.dataset.family,g.querySelector('.account-group-name')?.textContent.trim(),g.querySelector('.group-count')?.textContent.trim()])"),
        [['__relay__','API','2']]);
      assert.deepEqual(await run("qa('#accountGrid .relay-card').map(c=>c.dataset.profile)"), ['A','B']);
      assert.deepEqual(await run("lastTrayState.groups.find(g=>g.id==='claude').alternates.map(a=>[a.name,a.group,a.plan])"),
        [['A','API','API'],['B','API','API']]);
      await run("setAccountLayout('rows')");
      await until("q('#accountGrid .relay-card')?.offsetHeight===44");
      assert.equal(await run("q('#accountGrid [data-family=__relay__]').classList.contains('has-relay-balance')"), false);
      assert.deepEqual(await run("qa('#accountGrid [data-family=__relay__] .row-window-head span').map(s=>s.innerText)"), ['吞吐','缓存','已用']);
      assert.ok(await run(`qa('#accountGrid [data-family=__relay__] .row-window-head span').every((h,i)=>{
        const cell=qa('.relay-card[data-profile=B] .relay-compact>div')[i];
        return Math.abs(cell.getBoundingClientRect().left-h.getBoundingClientRect().left)<1;
      })`));

      // Detail speed-test & model-sync busy states on Claude 'B' (initial fetch + catalog refresh) and cross-platform 'A' isolation + failure recovery.
      await run("openAccountDetails('claude','B')");
      assert.equal(await run("qa('dialog[open] [data-action=refreshRelay]').length"), 2);
      await checkProbe('dialog[open] .relay-line '+detailButtons, 'dialog[open] '+detailButtons, 16);
      assert.equal(await run("qa('dialog[open] [data-action=pickClaudeModel]').length"), 3);
      await checkProbe('dialog[open] .relay-tools '+detailButtons, 'dialog[open] '+detailButtons, 17);
      assert.equal(await run("updateAccountDetails(); document.activeElement===q('dialog[open] .relay-tools [data-action=refreshRelay]')"), true);
      await click('[data-close-dialog]');
      await until("!q('[data-account-details]')");

      await run("openAccountDetails('claude','A')");
      let releaseCodexA;
      holdResponse = send => { releaseCodexA = send; };
      await run("void requestRefresh('codex','A',true,4,'manual')");
      try {
        for (let i=0;i<100 && !releaseCodexA;i++) await pause(15);
        assert.ok(releaseCodexA, 'codex A probe held');
        assert.equal(await run("!!refreshQueue.get(requestKey('codex','A','manual'))"), true);
        assert.equal(await run("qa('dialog[open] [data-action=refreshRelay]').every(b=>!b.disabled && b.getAttribute('aria-busy')==='false' && !b.querySelector('svg.spin'))"), true);
      } finally {
        holdResponse = undefined;
        releaseCodexA?.();
      }
      await until("!refreshQueue.get(requestKey('codex','A','manual'))");
      assert.equal(requests.length, 18);
      await checkProbe('dialog[open] .relay-line '+detailButtons, 'dialog[open] '+detailButtons, 19, async () => {
        assert.equal(await run("!!refreshQueue.get(requestKey('codex','A','manual'))"), false);
      });
      assert.equal(await run("q('dialog[open] .relay-latency-part .relay-failed')?.innerText"), '密钥无效');
      await click('[data-close-dialog]');
      await until("!q('[data-account-details]')");

      // After probing 'B' (has $48.25 balance) and 'A' (401, no balance), verify 4-col row header alignment and card-view fallback.
      assert.equal(await run("q('#accountGrid [data-family=__relay__]').classList.contains('has-relay-balance')"), true);
      assert.deepEqual(await run("qa('#accountGrid [data-family=__relay__] .row-window-head span').map(s=>s.innerText)"), ['吞吐','缓存','已用','余额']);
      assert.equal(await run("qa('.relay-card[data-profile=B] .relay-compact b')[3]?.innerText"), '$48.25');
      assert.equal(await run("qa('.relay-card[data-profile=A] .relay-compact b')[3]?.innerText"), '—');
      assert.ok(await run(`['A','B'].every(name=>qa('#accountGrid [data-family=__relay__] .row-window-head span').every((h,i)=>{
        const cell=qa('.relay-card[data-profile='+name+'] .relay-compact>div')[i];
        return Math.abs(cell.getBoundingClientRect().left-h.getBoundingClientRect().left)<1;
      }))`));
      await run("setAccountLayout('cards')");
      assert.deepEqual(await run("qa('.relay-card[data-profile=B] small').map(s=>s.innerText)"), ['吞吐','余额']);
      assert.deepEqual(await run("qa('.relay-card[data-profile=A] small').map(s=>s.innerText)"), ['吞吐','已用']);
    } finally {
      ipcMain.removeHandler('fixture-relay');
      server.closeAllConnections();
      server.close();
    }
  });
