const suite = require('./ui-support.cjs');
const assert = require('node:assert/strict');

module.exports = suite(
  { width: 880, height: 700, additionalArguments: ['--test-tray-menu'] },
  async ({ window: w, run, load, until, pause, capture }) => {
    await load();
    await run(`window.providerTestApi.setup();loadStatus();`);
    assert.deepEqual(await run(`[...document.querySelectorAll('.sidebar-menu .nav-item[data-action]')].map(e=>e.dataset.agent)`),['codex','agy','claude']);
    await run(`document.querySelector('#nav-claude').click()`);
    assert.equal(await run(`currentTab`),'claude');
    assert.equal(await run(`document.querySelector('.platform-empty .is-disabled-action')?.getAttribute('aria-disabled')`),'true');
    const disabledLoginBtn = await run(`(()=>{const r=document.querySelector('.platform-empty .is-disabled-action').getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
    w.webContents.sendInputEvent({type:'mouseMove',...disabledLoginBtn});await pause(200);
    assert.match(await run(`document.querySelector('[role=tooltip]')?.textContent||''`),/暂不支持 Claude Code 官方账号登录/);
    await run(`openSaveModal('claude')`);
    assert.equal(await run(`document.querySelector('#saveModalOverlay').open`),true);
    assert.equal(await run(`activeDialog.tab`),'relay');
    assert.equal(await run(`document.querySelector('#addTab-local').getAttribute('aria-disabled')`),'true');
    assert.equal(await run(`document.querySelectorAll('#addPanel-relay [data-claude-slot]').length`),4);
    await run(`document.querySelector('#addTab-local').click()`);
    assert.equal(await run(`activeDialog.tab`),'relay');
    await run(`closeSaveModal();selectTab('codex')`);
    await run(`localStorage.setItem('sidebarCollapsed','false');applySidebar();
      agentsData.find(a=>a.id==='codex').management={canSaveCurrent:false,isolatedLogin:true,quota:true};openSaveModal('codex')`);
    assert.deepEqual(await run(`[activeDialog.tab,$('btnConfirmSave').hidden,$('btnCopyLoginLink').hidden]`),['local',false,false]);
    await run(`loadStatus()`);
    assert.deepEqual(await run(`[...document.querySelectorAll('#modalPlatformSelect input')].map(e=>e.value)`),['codex','agy','claude']);
    const addPlatGeom = await run(`(() => {
      const dlg = $('saveModalOverlay').getBoundingClientRect();
      const labels = [...document.querySelectorAll('#modalPlatformSelect label')];
      const rects = labels.map(l => l.getBoundingClientRect());
      const inputs = [...document.querySelectorAll('#modalPlatformSelect input')];
      const svgs = [...document.querySelectorAll('#modalPlatformSelect svg')];
      const ids = [...document.querySelectorAll('svg defs [id]')].map(el => el.id);
      const closeBtn = document.querySelector('.add-dialog-header [data-action="closeSaveModal"]');
      return {
        width: Math.round(dlg.width),
        texts: labels.map(l => l.textContent.trim()),
        arias: inputs.map(i => i.getAttribute('aria-label')),
        tips: inputs.map(i => i.dataset.tooltip),
        noOverlap: rects[0].right <= rects[1].left + 0.5 && rects[1].right <= rects[2].left + 0.5,
        svgCount: svgs.length,
        uniqueIds: ids.length === new Set(ids).size,
        emptyErrHidden: getComputedStyle($('addAccountError')).display === 'none',
        hasCloseSvg: !!closeBtn.querySelector('svg') && Math.round(closeBtn.getBoundingClientRect().width) === 26,
        footerBtnH: Math.round($('btnConfirmSave').getBoundingClientRect().height),
      };
    })()`);
    assert.deepEqual(addPlatGeom, {
      width: 400,
      texts: ['', '', ''],
      arias: ['Codex', 'Antigravity', 'Claude'],
      tips: ['Codex', 'Antigravity', 'Claude'],
      noOverlap: true,
      svgCount: 3,
      uniqueIds: true,
      emptyErrHidden: true,
      hasCloseSvg: true,
      footerBtnH: 28,
    });
    const platCells = await run(`[...document.querySelectorAll('#modalPlatformSelect label')].map(l => {
      const r = l.getBoundingClientRect(), input = l.querySelector('input');
      return { id: input.value, label: input.dataset.tooltip, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    })`);
    for (const cell of platCells) {
      for (const dx of [-11, 0, 11]) {
        w.webContents.sendInputEvent({ type: 'mouseMove', x: 12, y: 12 });
        await pause(20);
        const x = Math.round(cell.cx + dx), y = Math.round(cell.cy);
        w.webContents.sendInputEvent({ type: 'mouseMove', x, y });
        await pause(30);
        assert.equal(await run(`document.querySelector('[role=tooltip]')?.textContent || ''`), cell.label, `${cell.id} tooltip at dx=${dx}`);
      }
    }
    const agyCenter = { x: Math.round(platCells[1].cx), y: Math.round(platCells[1].cy) };
    w.webContents.sendInputEvent({ type: 'mouseDown', ...agyCenter, button: 'left', clickCount: 1 });
    w.webContents.sendInputEvent({ type: 'mouseUp', ...agyCenter, button: 'left', clickCount: 1 });
    await pause(30);
    assert.equal(await run(`activeDialog.agent`), 'agy');
    w.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Left' });
    w.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Left' });
    await pause(30);
    assert.equal(await run(`activeDialog.agent`), 'codex');
    await run(`closeSaveModal()`);
    await run(`selectTab('agy')`);
    w.setSize(760,700);
    for(const layout of ['cards','rows']) {
      await run(`accountLayout='${layout}';renderWorkbench()`);
      assert.equal(await run(`document.querySelectorAll('.current-quota,.card-resources,.credit-corner,.reset-ticket,.row-column-head').length`),0);
      assert.equal(await run(`document.querySelectorAll('[data-action="handleSwitchProfile"],[data-action="handleRestartClient"]').length`),0);
      assert.equal(await run(`document.querySelectorAll('.credential-card').length`),1);
      assert.equal(await run(`[...document.querySelectorAll('.account-card,.provider-session-card,.account-list')].some(e=>e.clientWidth&&e.scrollWidth>e.clientWidth+1)`),false);
    }
    assert.equal(await run(`document.querySelectorAll('.provider-notice').length`),1);
    await run(`openAccountDetails('agy',agentsData.find(a=>a.id==='agy').profiles[0].name)`);
    assert.doesNotMatch(await run(`document.querySelector('[data-account-details]').textContent`),/Credits|未取得|上次更新|刷新额度/);
    assert.deepEqual(await run(`[...document.querySelectorAll('[data-account-details] .account-actions button')].map(b=>b.textContent)`),['删除','导出']);
    await run(`document.querySelector('[data-account-details]').dismissAccountDialog(false)`);
    await run(`selectTab('agy');openSaveModal('agy')`);await pause(100);
    assert.equal(await run(`activeDialog.tab`),'session');
    await run(`selectAddTab('local')`);await pause(100);
    assert.equal(await run(`document.querySelector('#modalProfileInput').hidden`),true);
    assert.equal(await run(`document.querySelector('#modalProfileInput').required`),false);
    assert.equal(await run(`document.querySelector('#btnConfirmSave').hidden`),true);
    await run(`closeSaveModal();`);
    await run(`providerTestApi.native();providerTestApi.cli('missing');loadStatus()`);
    assert.deepEqual(await run(`[$('btnRefresh').hidden,document.querySelector('.current-plan').textContent,document.querySelector('.credential-card .plan-tier').textContent]`),[true,'Ultra','Pro']);
    await run(`document.querySelector('button[data-action=copyAntigravityCli][data-copy-mode=command]').click(); document.querySelector('button[data-action=copyAntigravityCli][data-copy-mode=prompt]').click(); document.querySelector('.btn-switch').click()`);
    assert.equal(await run(`document.querySelector('.provider-session-card').scrollWidth > document.querySelector('.provider-session-card').clientWidth + 1`), false);
    await until("!switchingAccount && agentsData[1].active==='Google B'");
    await run("openSaveModal('agy')");
    assert.deepEqual(await run("[activeDialog.tab,$('btnModalLaunch').textContent,$('btnCopyLoginLink').hidden,$('addTab-session').hidden]"),['local','打开 Antigravity 登录',true,false]);
    await run("handleLaunchLogin('agy')");
    await run("providerTestApi.desktopLogin('desktop@example.test')");
    await pause(2500);await until("$('modalAccountEmail').textContent.includes('desktop@example.test')");
    await run("$('modalProfileInput').value='Desktop';confirmSaveProfile()");
    assert.ok(await run("agentsData[1].profiles.some(p=>p.name==='Desktop' && p.meta.email==='desktop@example.test')"));
    assert.ok(await run("testApi.calls().some(c=>c.method==='copy-agy-cli'&&c.mode==='command') && testApi.calls().some(c=>c.method==='copy-agy-cli'&&c.mode==='prompt') && !testApi.calls().some(c=>c.method==='refresh' && c.id==='agy')"));
    await run("providerTestApi.cli('outdated','1.5.8');document.querySelector('[data-action=recheckAntigravityCli]').click()");
    await until("document.querySelector('.cli-notice')?.textContent.includes('本机 agy CLI 版本过旧（当前 v1.5.8），更新后可查看额度')");
    assert.equal(await run("document.querySelector('.cli-command-row code')?.textContent"), 'agy update');
    await until("document.body.innerText.includes('本机 agy CLI 版本过旧，请更新后重试。')");
    await run("providerTestApi.native();providerTestApi.cli('ready','1.5.9');document.querySelector('[data-action=recheckAntigravityCli]').click()");
    await until("!$('btnRefresh').hidden && !!document.querySelector('.current-quota')");
    assert.equal(await run("testApi.calls().filter(c=>c.method==='recheck-agy').length"),2);
    await until("document.body.innerText.includes('已识别 agy v1.5.9')");
    assert.equal(await run(`document.querySelector('.current-plan').textContent`),'Ultra');
    const gradients=await run(`[...document.querySelectorAll('linearGradient')].map(g=>g.id)`);
    assert.ok(gradients.length>=2 && new Set(gradients).size===gradients.length);
    assert.equal(await run(`document.querySelector('.current-plan').matches('[title],[data-tooltip]')`),false);
    assert.equal(await run(`document.querySelector('.account-plan-group').dataset.family`),'google ai pro');
    assert.doesNotMatch(await run(`document.querySelector('#workspaceContent').textContent`),/Credits|周期未知/);
    // Native quota layout, model groups and narrow cards are exercised together below.
    await require('./ui-antigravity.cjs')(w,run);
    await run(`openAccountDetails('agy','Google B')`);await pause(100);
    assert.match(await run(`document.querySelector('[data-account-details]').textContent`),/Google AI Pro/);
    assert.match(await run(`document.querySelector('[data-account-details]').textContent`),/Claude \/ GPT · 7d/);
    assert.doesNotMatch(await run(`document.querySelector('[data-account-details]').textContent`),/Credits/);
    await run(`refreshSelected('agy','Google B',true)`);
    assert.equal(await run(`agentsData.find(a=>a.id==='agy').active`),'Google A');
    await run(`document.querySelector('[data-account-details]').dismissAccountDialog(false)`);
    const switchCheck = await run(`(() => {
      openSaveModal('codex');
      const snap = () => ({ h: Math.round($('saveModalOverlay').getBoundingClientRect().height), hidden: $('modalProfileInput').hidden, text: $('modalAccountEmail').textContent, launchSoft: $('btnModalLaunch').classList.contains('btn-brand-soft'), launchPrimary: $('btnModalLaunch').classList.contains('btn-primary'), saveBg: getComputedStyle($('btnConfirmSave')).backgroundColor });
      const codex = snap();
      document.querySelector('#modalPlatformSelect input[value=agy]').click();
      const agy = snap();
      return { codex, agy };
    })()`);
    assert.equal(switchCheck.codex.hidden, true);
    assert.equal(switchCheck.agy.hidden, true);
    assert.equal(switchCheck.codex.h, switchCheck.agy.h);
    assert.equal(switchCheck.codex.launchSoft, true);
    assert.equal(switchCheck.agy.launchSoft, true);
    assert.equal(switchCheck.codex.launchPrimary, false);
    assert.equal(switchCheck.codex.saveBg, 'rgb(238, 242, 247)');
    assert.match(switchCheck.codex.text, /account-1@example\.test（已保存）/);
    assert.match(switchCheck.agy.text, /google-0@example\.test（已保存）/);
    await run(`selectAddTab('session')`);
    assert.equal(await run(`$('btnToggleExtract').hidden`), false);
    assert.match(await run(`$('sessionCmdMac').textContent`), /security find-generic-password -s gemini -a antigravity -w/);
    assert.equal(await run(`$('sessionCmdWin').closest('.session-guide-row').hidden`), true);
    assert.equal(await run(`$('sessionCmdLinux').textContent`), 'cat ~/.gemini/antigravity-cli/antigravity-oauth-token');
    await run(`document.querySelector('#modalPlatformSelect input[value=codex]').click()`);
    assert.equal(await run(`$('sessionCmdWin').textContent`), 'Get-Content -Raw ~\\.codex\\auth.json | Set-Clipboard');
    await run(`document.querySelector('#modalPlatformSelect input[value=agy]').click();selectAddTab('local')`);
    assert.equal(await run(`document.querySelector('#btnCopyLoginLink').hidden`),false);
    await run(`handleLaunchLogin('agy','private')`);
    assert.equal(await run(`activeDialog.login.isolated`),true);
    await run(`window.loginTestApi.complete('added-google@example.test');handleModalDetect()`);
    assert.equal(await run(`activeDialog.login.ready`),true);
    assert.equal(await run(`$('btnModalLaunch').classList.contains('btn-brand-soft')`),false);
    assert.deepEqual(await run(`$('modalProfileInput').focus();[document.activeElement.id,getComputedStyle($('modalProfileInput')).outlineStyle]`),['modalProfileInput','none']);
    await run(`document.querySelector('#modalProfileInput').value='Google C';confirmSaveProfile()`);
    assert.equal(await run(`agentsData.find(a=>a.id==='agy').active`),'Google A');
    assert.equal(await run(`agentsData.find(a=>a.id==='agy').profiles.some(p=>p.name==='Google C')`),true);
    await run(`handleSwitchProfile('agy','Google B')`);
    assert.equal(await run(`agentsData.find(a=>a.id==='agy').active`),'Google B');
    await run(`handleSwitchProfile('agy','Google A')`);
    assert.equal(await run(`agentsData.find(a=>a.id==='agy').active`),'Google A');
    const groups = ['unknown', 'Antigravity Starter Quota', 'Google AI Plus', 'Google AI Ultra 5×', 'Google AI Ultra 20×', 'Google AI Ultra', 'Google AI Pro', 'Team'];
    await run(`{
      const a = agentsData.find(a => a.id === 'agy');
      a.profiles = ${JSON.stringify(groups)}.map((plan, i) => ({ name:i === 1 ? '我' : plan, meta:{ snapshot:{ ...a.status, plan }} }));
      renderWorkbench(); syncTray(true);
    }`);
    const expected = ['Ultra 20×','Ultra 5×','Ultra','Pro','Plus','Starter','Team','已保存账号'];
    const groupNames = "[...document.querySelectorAll('.account-group-name')].map(node => node.textContent)";
    assert.deepEqual(await run(groupNames), expected);
    assert.ok(await run("document.querySelector('[data-profile=我] .account-main-name').getBoundingClientRect().width > 0"));
    const orderedNames = "trayGroups.find(group => group.id === 'agy').alternates.map(card => card.name)";
    assert.deepEqual(await run(orderedNames), [4,3,5,6,2,1,7,0].map(i => i === 1 ? '我' : groups[i]));
    assert.deepEqual(await run("trayGroups.find(group => group.id === 'agy').alternates.filter(card => card.free).map(card => card.name)"), ['我']);
    await run("writeLayout('accountGroups.agy', JSON.stringify({order:['antigravity starter quota'],collapsed:['antigravity starter quota']}));setAccountLayout('rows')");
    assert.deepEqual(await run(groupNames), ['Starter', ...expected.filter(label => label !== 'Starter')]);
    assert.ok(await run(`document.querySelector('[data-family="antigravity starter quota"].is-collapsed') !== null`));
    await run("writeLayout('accountGroups.agy', '{}');setAccountLayout('cards')");
    await run(`{ const a=agentsData.find(a=>a.id==='agy'); a.status={available:false,state:'error',extra:'无法读取钥匙串中的 Antigravity 登录项（gemini / antigravity，权限非官方格式），请在官方客户端重新登录或在「钥匙串访问」删除该项'};
      a.profiles.forEach(p=>p.isActive=false); renderWorkbench(); }`);
    assert.match(await run(`document.querySelector('.unassigned-tip').textContent`), /权限非官方格式/);
    assert.equal(await run(`getComputedStyle(document.querySelector('.unassigned-tip')).userSelect`), 'text');
    await run(`document.querySelector('[data-action=recheckLogin]').click()`);
    await until(`testApi.calls().some(c => c.method === 'recheck-login') && document.body.innerText.includes('当前登录状态已更新')`);
    assert.equal(await run(`getComputedStyle(document.querySelector('.toast-message')).userSelect`), 'text');
    // Verify first-run onboarding empty states (blank & local detected) and Palette A bar token.
    assert.deepEqual(await run(`(()=>['ample','low'].map(t=>{const el=document.createElement('div');el.dataset.tone=t;document.body.append(el);const s=getComputedStyle(el);const v=[s.getPropertyValue('--tone-bar').trim(),s.getPropertyValue('--tone-bar-fill').includes('linear-gradient')];el.remove();return v;}))()`), [['#1e9566',true],['#c47312',true]]);
    await run(`{ const a=agentsData.find(x=>x.id==='codex'); a.profiles=[]; a.active=undefined; a.status={available:false,state:'signed-out'}; selectTab('codex'); renderWorkbench(); }`);
    assert.match(await run(`document.querySelector('.platform-empty h2')?.textContent || ''`), /连接你的 Codex 账号或 API/);
    assert.match(await run(`document.querySelector('.empty-trust-bar')?.textContent || ''`), /AES-256-GCM/);
    await run(`document.querySelector('.platform-empty [data-tab="relay"]').click()`);
    assert.equal(await run(`$('saveModalOverlay').open && activeDialog.tab==='relay' && $('btnConfirmSave').textContent==='保存'`), true);
    await run(`closeSaveModal(); document.querySelector('.platform-empty [data-tab="session"]').click()`);
    assert.equal(await run(`$('saveModalOverlay').open && activeDialog.tab==='session'`), true);
    await run(`closeSaveModal(); { const a=agentsData.find(x=>x.id==='codex'); a.status={available:true,state:'ok',account:'first@example.test',plan:'plus'}; renderWorkbench(); }`);
    assert.match(await run(`document.querySelector('.empty-detected-email')?.textContent || ''`), /first@example\.test/);
    assert.match(await run(`document.querySelector('.platform-empty h2')?.textContent || ''`), /欢迎使用 AgentSwitcher/);
    await run(`document.querySelector('.platform-empty [data-tab="relay"]').click()`);
    assert.equal(await run(`$('saveModalOverlay').open && activeDialog.tab==='relay'`), true);
    await run(`closeSaveModal()`);
  },
);
