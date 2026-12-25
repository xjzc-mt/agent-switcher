const suite = require('./ui-support.cjs');
const assert = require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {createTrayPanel}=require('../dist/tray-menu.js');
const { BrowserWindow, ipcMain } = require('electron');

module.exports = suite(
  { width: 880, height: 700, titleBarStyle: 'hiddenInset', trafficLightPosition: {x: 16, y: 14}, additionalArguments: ['--test-tray-menu'] },
  async ({ window, run, until, load, pause, capture }) => {
    const tray = new EventEmitter();
    tray.setIgnoreDoubleClickEvents = () => {};
    tray.getBounds = () => ({ x:320, y:0, width:20, height:24 });
    let snapshot;
    const host = createTrayPanel(tray, () => snapshot, command => window.webContents.send('tray-command', command));
    const onSnapshot = (_event, next) => { snapshot = next; host.update(); };
    ipcMain.on('fixture-tray-state', onSnapshot);
    const onReply = (_event, request, result) => host.replySwitch(request, result);
    ipcMain.on('fixture-tray-reply', onReply);
    window.once('closed', () => { ipcMain.off('fixture-tray-state', onSnapshot); ipcMain.off('fixture-tray-reply', onReply); });

    await load();
    if (process.platform === 'darwin') {
      const { Menu } = require('electron');
      const previous = Menu.getApplicationMenu();
      try {
        const send = operation => window.webContents.send('tray-command', {action:'menu', operation});
        require('../dist/application-menu').installApplicationMenu(send, () => {}, () => {}, true);
        const menu = Menu.getApplicationMenu();
        assert.equal(menu.getMenuItemById('refresh').accelerator,'Cmd+R');
        const roles = menu.items.flatMap(item => item.submenu?.items.map(entry => entry.role?.toLowerCase()) || []);
        assert.ok(roles.includes('copy') && roles.includes('paste') && !roles.includes('reload') && !roles.includes('toggledevtools'));
        await run('window.menuDocument = document; true');
        menu.getMenuItemById('refresh').click();
        const refreshed = "window.testApi.calls().some(c=>c.method==='refresh' && c.force)";
        for (let i=0; i<50 && !await run(refreshed); i++) await pause(20);
        assert.ok(await run('window.menuDocument === document && ' + refreshed));
        menu.getMenuItemById('settings').click();
        for (let i=0; i<50 && await run('currentTab') !== 'settings'; i++) await pause(20);
        assert.equal(await run('currentTab'),'settings');
        await run("selectTab('codex');openSaveModal('codex')");
        menu.getMenuItemById('agy').click(); await pause(50);
        assert.equal(await run('currentTab'),'codex');
        await run('closeSaveModal()');
      } finally { Menu.setApplicationMenu(previous); }
    }
    window.webContents.debugger.attach('1.3');
    await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true});
    await run(`localStorage.clear();accountLayout='cards';applySidebar();renderWorkbench();window.originalCurrentHeight=document.querySelector('.active-session-card').offsetHeight;`);
    await run(`window.testApi.spendingCredits();loadStatus()`);
    for(const collapsed of [false,true]){
      const width=880;
      window.setSize(width,700);await run(`writeLayout('sidebarCollapsed','${collapsed}');applySidebar();`);await pause(100);
      const layout=await run(`(()=>{
        const current=document.querySelector('.active-session-card'),credit=current.querySelector('.current-credit-badge'),name=current.querySelector('.session-meta-group');
        const b=credit.getBoundingClientRect(),label=credit.querySelector('small').getBoundingClientRect(),value=credit.querySelector('b').getBoundingClientRect(),n=name.getBoundingClientRect(),controls=current.querySelector('.detail-header-actions').getBoundingClientRect();
        const tracks=[...current.querySelectorAll('.quota-track')].map(e=>e.getBoundingClientRect());
        const nav=document.querySelector('#nav-codex'),agyNav=document.querySelector('#nav-agy'),setBtn=document.querySelector('#utilitySettings'),sb=document.querySelector('#appSidebar').getBoundingClientRect(),tb=document.querySelector('.workspace-topbar').getBoundingClientRect(),wrap=nav.querySelector('.nav-logo-wrap'),logo=nav.querySelector('svg').getBoundingClientRect(),nr=nav.getBoundingClientRect(),ar=agyNav.getBoundingClientRect(),sr=setBtn.getBoundingClientRect();
        return {height:current.offsetHeight,originalHeight:window.originalCurrentHeight,creditInHeader:!!credit.closest('.session-card-header'),creditSingleLine:Math.min(label.bottom,value.bottom)-Math.max(label.top,value.top)>Math.min(label.height,value.height)/2&&b.height<28,overlap:n.right>b.left||b.right>controls.left,quotaAligned:Math.abs(tracks[0].y-tracks[1].y)<1&&Math.abs(tracks[0].width-tracks[1].width)<1,sidebar:document.querySelector('#appSidebar').offsetWidth,navSize:[nr.width,nr.height],navTopOffset:Math.round(nr.top-tb.bottom),navItemGap:Math.round(ar.top-nr.bottom),navCenteredInNet:Math.abs((nr.left-sb.left)-(sb.right-1-nr.right))<0.5&&Math.abs((sr.left-sb.left)-(sb.right-1-sr.right))<0.5,radii:[getComputedStyle(current).borderRadius,getComputedStyle(document.querySelector('.account-card')).borderRadius,getComputedStyle(nav).borderRadius,getComputedStyle(setBtn).borderRadius],wrapBoxShadow:getComputedStyle(wrap).boxShadow,iconCentered:Math.abs(logo.x+logo.width/2-nr.x-nr.width/2)<1,iconSize:logo.width,badgeHidden:getComputedStyle(nav.querySelector('.nav-badge')).display==='none',label:nav.getAttribute('aria-label'),tip:nav.dataset.tooltip,toggleLeft:document.querySelector('#sidebarToggle').getBoundingClientRect().left,overflow:[current,...current.querySelectorAll('.session-card-header,.current-quota,.quota-cell-line')].filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>e.className)};
      })()`);
      assert.equal(layout.height,layout.originalHeight,JSON.stringify(layout));
      assert.equal(layout.creditInHeader,true);assert.equal(layout.creditSingleLine,true,JSON.stringify(layout));
      assert.equal(layout.overlap,false,JSON.stringify(layout));assert.equal(layout.quotaAligned,true);assert.deepEqual(layout.overflow,[]);
      assert.equal(layout.sidebar,collapsed?56:152);assert.match(layout.label,/4 个账号/);
      assert.deepEqual(layout.radii,['10px','8px',collapsed?'8px':'6px',collapsed?'8px':'6px'],JSON.stringify(layout));
      if(collapsed){
        assert.deepEqual(layout.navSize,[36,36]);assert.equal(layout.navTopOffset,16);assert.equal(layout.navItemGap,10);assert.equal(layout.navCenteredInNet,true,JSON.stringify(layout));assert.equal(layout.wrapBoxShadow,'none');assert.equal(layout.iconCentered,true);assert.equal(layout.iconSize,20);assert.equal(layout.badgeHidden,true);assert.match(layout.tip,/4 个账号/);assert.ok(layout.toggleLeft>=88,'Native traffic lights must have clearance');
        await run(`document.querySelector('#nav-codex').dispatchEvent(new PointerEvent('pointerover',{bubbles:true,pointerType:'mouse'}))`);
        await until("!!document.querySelector('#account-tooltip')");
        const navTip=await run(`(()=>{const tip=document.querySelector('#account-tooltip'); if(!tip) return null; const tr=tip.getBoundingClientRect(), sb=document.querySelector('#appSidebar').getBoundingClientRect(), tb=document.querySelector('.workspace-topbar').getBoundingClientRect(), nr=document.querySelector('#nav-codex').getBoundingClientRect(); return {placement:tip.dataset.placement,beak:getComputedStyle(tip,'::after').width,left:tr.left,top:tr.top,iconRight:nr.right,sbRight:sb.right,tbBottom:tb.bottom,centerDelta:Math.abs((tr.top+tr.height/2)-(nr.top+nr.height/2))};})()`);
        assert.ok(navTip && navTip.placement === 'right' && navTip.beak === '7px' && navTip.left >= navTip.iconRight + 8 && navTip.left <= navTip.sbRight + 4 && navTip.top >= navTip.tbBottom + 4 && navTip.centerDelta < 4, JSON.stringify(navTip));
        await run(`document.querySelector('#nav-codex').dispatchEvent(new PointerEvent('pointerout',{bubbles:true,pointerType:'mouse'}))`);
      }
      await capture(`chrome-${collapsed?'collapsed':'expanded'}`);
    }
    await run(`writeLayout('sidebarCollapsed','false');applySidebar();`);window.setSize(880,700);await pause(100);
    assert.equal(await run(`document.querySelector('.current-credit-badge').hasAttribute('data-tooltip')`),false);
    assert.match(await run(`document.querySelector('.current-credit-badge').getAttribute('aria-label')`),/最近检测到余额下降/);
    await run(`agentsData[0].status.quota.credits.balance='1234567.89';renderWorkbench()`);
    assert.equal(await run(`document.querySelector('.current-credit-badge').scrollWidth<=document.querySelector('.current-credit-badge').clientWidth+1`),true);
    await run(`agentsData[0].status.quota.credits.balance='11.5';renderWorkbench();document.querySelector('#accountSearch').focus();showToast('账号额度已刷新')`);await pause(200);
    const toast=await run(`(()=>{const t=document.querySelector('.toast-item'),r=t.getBoundingClientRect(),header=document.querySelector('.workspace-topbar').getBoundingClientRect();return {centerX:r.x+r.width/2,top:r.top,bottom:r.bottom,headerBottom:header.bottom,w:innerWidth,h:innerHeight,focus:document.activeElement.id,popover:document.querySelector('#toastBox').matches(':popover-open'),role:t.getAttribute('role')};})()`);
    assert.ok(Math.abs(toast.centerX-toast.w/2)<1&&toast.top>toast.headerBottom&&toast.top<=toast.headerBottom+16&&toast.bottom<toast.h/4,JSON.stringify(toast));
    assert.equal(toast.focus,'accountSearch');assert.equal(toast.popover,true);assert.equal(toast.role,'status');
    assert.deepEqual(await run(`(()=>{const s=getComputedStyle(document.querySelector('#accountSearch'));return [s.outlineStyle,s.borderTopColor];})()`),['none','rgb(129, 140, 248)']);
    await capture('chrome-top-feedback');
    await run(`showToast('第一次刷新');showToast('第二次刷新')`);assert.equal(await run(`document.querySelectorAll('.toast-item').length`),1);
    await pause(3300);assert.equal(await run(`document.querySelector('#toastBox').matches(':popover-open')`),false);
    // A refresh response can arrive while an account dialog is open.
    await run(`document.querySelector('.active-session-card').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2}));showToast('账号额度已刷新')`);await pause(200);
    const modalToast=await run(`(()=>{const t=document.querySelector('.toast-item'),r=t.getBoundingClientRect();return {top:r.top,topmost:!!document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('.toast-item'),dialogs:document.querySelectorAll('dialog[open]').length};})()`);
    assert.equal(modalToast.topmost,true,JSON.stringify(modalToast));assert.equal(modalToast.dialogs,1);assert.equal(modalToast.top,toast.top,'Details must not move feedback back to the center');
    await run(`document.querySelector('.account-modal[open]').dismissAccountDialog()`);await pause(180);
    assert.equal(snapshot.menu.blocked, false, 'Removing the closed details dialog releases the main-window close guard');
    assert.equal(await run(`document.querySelector('#toastBox').parentElement===document.body&&document.querySelector('#toastBox').matches(':popover-open')`),true,'Closing details must preserve its pending feedback');
    await run(`document.querySelector('.toast-close').click()`);await until(`!document.querySelector('#toastBox').matches(':popover-open')`);
    await run(`showToast('连接失败，请稍后再试','error')`);assert.equal(await run(`document.querySelector('.toast-item').getAttribute('role')`),'alert');
    await run(`document.querySelector('.toast-close').click()`);await until(`!document.querySelector('#toastBox').matches(':popover-open')`);
    await run(`window.providerTestApi.native(); window.accountTestApi.alias('个人主力','私人-demo@example.test');
      for(let i=0;i<16;i++) window.accountTestApi.alias('团队账号','团队联合测试账号'.repeat(4)+i); loadStatus()`);
    await run(`{
      const a=agentsData[0], sign=a.profiles[1].meta.snapshot=structuredClone(a.profiles[1].meta.snapshot);
      a.status=structuredClone(a.status);
      for(const status of [a.status,sign]) {status.plan='pro';delete status.quota.primaryWindow;status.quota.secondaryWindow.usedPercent=91;}
      const statuses=a.profiles.slice(2,8).map(p=>p.meta.snapshot=structuredClone(p.meta.snapshot));
      [0,99.7,91,100].forEach((used,i)=>statuses[i].quota.primaryWindow.usedPercent=used);
      delete statuses[0].quota.secondaryWindow;
      a.status.fetchedAt = statuses[1].fetchedAt = new Date(0).toISOString();
      statuses[1].quota.secondaryWindow.usedPercent = 12;
      statuses[2].quota.primaryWindow.resetsAt = Math.floor(Date.now()/1000)-1;
      statuses[4].plan='free';
      statuses[4].quota.secondaryWindow.windowMins=43200;
      statuses[5].state='error';
      syncTray(true);
    }`);
    let panel;
    const panelRun = code => panel.webContents.executeJavaScript(code);
    const key = name => {
      panel.webContents.sendInputEvent({type:'keyDown',keyCode:name});
      panel.webContents.sendInputEvent({type:'keyUp',keyCode:name});
    };
    async function panelUntil(expression) {
      for(let i=0;i<80;i++) { if(await panelRun(expression)) return; await pause(25); }
      assert.fail('Panel did not reach ' + expression + ': ' + await panelRun("document.querySelector('#panel').innerText + ' (focus ' + document.activeElement.id + ')'"));
    }
    async function openPanel() {
      if (!panel?.isVisible()) { tray.emit('mouse-down', {}); tray.emit('click', {}, tray.getBounds()); }
      for (let i=0; i<80; i++) {
        panel = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/tray.html'));
        if (panel?.isVisible()) break;
        await pause(25);
      }
      assert.ok(panel?.isVisible());
      await panelUntil("!!document.querySelector('.alternative') && innerHeight===document.querySelector('#panel').offsetHeight");
    }
    await openPanel();
    const geometry = await panelRun(`(() => {
      const box = selector=>document.querySelector(selector).getBoundingClientRect();
      const rows=[...document.querySelectorAll('.alternative')], headers=[...document.querySelector('.plan-group').querySelectorAll('.group-col')];
      const pro=rows.find(row=>row.querySelector('.unlimited')), name=rows.find(el=>el.textContent.includes('团队联合测试账号')).querySelector('.alt-name');
      const chips=[...document.querySelectorAll('.chip[data-tone]')];
      return {count:rows.length,width:document.documentElement.scrollWidth,height:innerHeight,visibleRows:box('#choices').height/box('.alternative').height,
        aligned:rows.filter(r=>!r.querySelector('.unusual')).every(row=>[...row.querySelectorAll('.chip')].every((chip,i)=>chip.offsetLeft===headers[i].offsetLeft)),
        sharpRows:rows.every(row=>getComputedStyle(row).borderRadius==='0px'),
        cradleCard:getComputedStyle(document.querySelector('#current')).borderRadius==='7px' && getComputedStyle(document.querySelector('.current-cradle')).backgroundColor==='rgb(239, 243, 249)',
        chipSize:chips.every(chip=>chip.offsetWidth===46&&chip.offsetHeight===20), tones:[...new Set(chips.map(chip=>chip.dataset.tone))].sort(),
        nameClipped:name.scrollWidth>name.clientWidth, pro:[pro.querySelector('.alt-identity .plan').textContent,pro.children[1].textContent,pro.children[2].textContent],
        limit:[box('.unlimited').width,box('.unlimited').height,getComputedStyle(pro.children[1]).borderStyle],
        missing:rows.some(row=>row.lastChild.textContent==='—'),
        groups:[...document.querySelectorAll('.plan-group')].map(g=>[...g.children].map(c=>c.textContent)),
        unusual:document.querySelector('.unusual').textContent,
        freeUnboxed:getComputedStyle(document.querySelector('.alternative[data-free] .unusual > span')).backgroundColor==='rgba(0, 0, 0, 0)' && !document.querySelector('.alternative[data-free] .plan'),
        paidBoxed:getComputedStyle(document.querySelector('.alternative:not([data-free]) .chip[data-tone]')).backgroundColor!=='rgba(0, 0, 0, 0)',
        private:!document.body.innerText.includes('@'),
        hero:box('#current').height, amount:getComputedStyle(document.querySelector('.amount')).fontSize, meter:box('.meter').height,
        reset:document.querySelector('.period-reset').textContent};
    })()`);
    assert.equal(geometry.count,20);assert.equal(geometry.height,426);assert.equal(geometry.width,272);assert.equal(geometry.visibleRows,8.5);
    assert.ok(geometry.aligned && geometry.sharpRows && geometry.cradleCard && geometry.chipSize && geometry.freeUnboxed && geometry.paidBoxed && geometry.nameClipped && geometry.private);
    assert.deepEqual(geometry.tones,['ample','cached','low','normal','zero']);
    assert.deepEqual(geometry.pro,['PRO','不限','9%']);assert.deepEqual(geometry.limit,[46,20,'dashed']);
    assert.ok(geometry.missing);assert.deepEqual(geometry.groups,[['Pro','1','5h','7d'],['Plus','18','5h','7d'],['Free','1','5h','7d']]);assert.match(geometry.unusual,/30d 40%/);
    assert.equal(geometry.hero,76);assert.equal(geometry.amount,'17.5px');assert.equal(geometry.meter,4);assert.match(geometry.reset,/天/);
    const trayQuotas = () => panelRun(`Object.fromEntries([...document.querySelectorAll('.alternative')].filter(row => !row.querySelector('.unusual')).map(row =>
      [row.accountName, [...row.querySelectorAll('.chip:not(.unlimited)')].map(chip => [chip.textContent, chip.dataset.tone, getComputedStyle(chip).color])]))`);
    const expected = await trayQuotas();
    for (const layout of ['cards','rows']) {
      const main = await run(`(() => {
        accountLayout='${layout}'; renderWorkbench();
        return Object.fromEntries([...document.querySelectorAll('.account-card')].map(card => [card.dataset.profile,
          [...card.querySelectorAll('.quota-cell')].map(cell => {
            const value = cell.querySelector('.quota-number');
            return [value.textContent, cell.dataset.tone, getComputedStyle(value).color];
          })]));
      })()`);
      for (const [name, quotas] of Object.entries(expected)) assert.deepEqual(main[name], quotas, layout + ': ' + name);
      if (layout === 'rows') {
        assert.deepEqual(await run(`(() => { const g = document.querySelector('.account-plan-group'); const s = getComputedStyle(g); return [s.borderRadius, s.overflow]; })()`), ['8px', 'hidden']);
      }
    }
    await run(`selectTab('settings');document.querySelector('[name=showResetTimes][value=false]').click()`);
    await panelUntil("document.querySelector('.period-reset').textContent.includes(':')");
    window.hide(); host.update(); await openPanel();
    assert.deepEqual(await trayQuotas(), expected, 'Hiding the main window must retain per-window colors');
    assert.equal(await panelRun("!!document.querySelector('.identity .cached') && document.querySelector('.period').dataset.tone==='low'"), true);
    assert.deepEqual(await panelRun(`(() => {
      const row = [...choices.children].find(r => r.querySelector('.chip')?.textContent === '<1%');
      const short = group().alternates.find(a => a.name === row.accountName).windows[0];
      const clock = Date.now;
      try {
        Date.now = () => short.resetsAt * 1000;
        updateQuotaClock();
        return [...row.querySelectorAll('.chip')].map(chip => chip.dataset.tone);
      } finally { Date.now = clock; render(); }
    })()`), ['cached','ample']);
    window.showInactive(); await run(`selectTab('codex')`);
    await panelRun("document.querySelector('#codex').focus()");key('End');
    await panelUntil("document.querySelector('#claude').getAttribute('aria-selected')==='true' && document.querySelector('#current').textContent.includes('暂未接入 API')");
    assert.equal(await panelRun("document.querySelector('header').scrollWidth <= 272 && document.querySelector('.platforms').offsetHeight <= 30"), true);
    assert.equal(await panelRun(`(() => {
      const tabs = [...document.querySelectorAll('#codex, #agy, #claude')];
      const svgs = [...document.querySelectorAll('#codex svg, #agy svg, #claude svg')];
      const ids = [...document.querySelectorAll('svg defs [id]')].map(el => el.id);
      const pRect = document.querySelector('.platforms').getBoundingClientRect();
      const cRect = document.querySelector('#current').getBoundingClientRect();
      const rRect = document.querySelector('#refresh').getBoundingClientRect();
      return svgs.length === 3 && ids.length === new Set(ids).size &&
        tabs.every(t => t.textContent.trim() === '' && !!t.getAttribute('aria-label') && !!t.title) &&
        Math.abs(pRect.left - cRect.left) < 1 && Math.abs(rRect.right - cRect.right) < 1 &&
        svgs.every(s => !s.hasAttribute('style') && s.getBoundingClientRect().width >= 12);
    })()`), true, 'Tray platform Agent SVGs must render icon-only with unique defs IDs, labels, and flush 8px edges');
    assert.deepEqual(await run(`(() => {
      const wraps = [...document.querySelectorAll('#logo-nav-codex, #logo-nav-agy, #logo-nav-claude')];
      const navSvgs = wraps.map(w => w.querySelector('svg'));
      const heroSvg = document.querySelector('.platform-logo-big svg');
      const svgs = [...navSvgs, heroSvg];
      const ids = [...document.querySelectorAll('svg defs [id]')].map(el => el.id);
      const activeItem = document.querySelector('#nav-codex');
      const inactiveItem = document.querySelector('#nav-agy');
      const activeWrap = document.querySelector('#logo-nav-codex');
      const inactiveWrap = document.querySelector('#logo-nav-agy');
      const widths = navSvgs.map(s => Math.round(s.getBoundingClientRect().width));
      return {
        svgCount: svgs.filter(Boolean).length,
        uniqueIds: ids.length === new Set(ids).size,
        noInlineStyle: svgs.every(s => !s.hasAttribute('style')),
        navWidths: widths,
        heroSvgMin: heroSvg.getBoundingClientRect().width >= 18,
        heroIsOpenAI: !!document.querySelector('.platform-logo-big svg linearGradient[id="openai-grad-current"]'),
        heroRelayIsApi: currentAccountLogo('codex', true, 'test').includes('id="api-grad-test"'),
        heroAgyIsGemini: currentAccountLogo('agy', false, 'test').includes('id="gemini-grad-test"'),
        activeBg: getComputedStyle(activeItem).backgroundColor,
        activeFilter: getComputedStyle(activeWrap).filter,
        zeroGhosting: getComputedStyle(inactiveItem).transitionDuration === '0s' && getComputedStyle(inactiveWrap).transitionDuration === '0s',
        inactiveSoftColor: getComputedStyle(inactiveWrap).filter.includes('saturate') && !getComputedStyle(inactiveWrap).filter.includes('grayscale'),
      };
    })()`), {
      svgCount: 4,
      uniqueIds: true,
      noInlineStyle: true,
      navWidths: [18, 18, 18],
      heroSvgMin: true,
      heroIsOpenAI: true,
      heroRelayIsApi: true,
      heroAgyIsGemini: true,
      activeBg: 'rgb(255, 255, 255)',
      activeFilter: 'none',
      zeroGhosting: true,
      inactiveSoftColor: true,
    });
    key('Left');
    await panelUntil("document.querySelector('#agy').getAttribute('aria-selected')==='true' && document.querySelectorAll('.period').length===2");
    assert.equal(await panelRun("choices.clientHeight===choices.scrollHeight"),true);
    assert.deepEqual(await panelRun("[...document.querySelectorAll('.plan-group')].map(g=>[...g.children].map(c=>c.textContent))"),[['Pro','1','5h','7d']]);
    assert.equal(await panelRun("document.querySelector('#current').offsetHeight"),geometry.hero);
    key('Home');await panelUntil("document.querySelector('#codex').getAttribute('aria-selected')==='true'");
    key('Escape');
    for(let i=0;i<40 && panel.isVisible();i++)await pause(25);
    assert.equal(panel.isVisible(),false);
    await openPanel();
    const chosen = snapshot.groups.find(g=>g.id==='codex').alternates.at(-1).name;
    async function chooseLast() {
      await panelRun("document.querySelector('#codex').focus()");
      key('Up');await panelUntil("document.activeElement.matches('.alternative:last-child') && document.querySelector('#choices').scrollTop>0");
      await panelRun("document.querySelectorAll('.alternative')[1].focus()");
      key('Up');await panelUntil("document.activeElement.matches('.alternative:first-of-type') && document.querySelector('#choices').scrollTop===0");
      key('Down');await panelUntil("document.activeElement===document.querySelectorAll('.alternative')[1]");
      key('Up');key('Up');await panelUntil("document.activeElement.matches('.alternative:last-child') && document.querySelector('#choices').scrollTop>0");
      const previous = await panelRun("document.querySelector('#choices').scrollTop");
      host.update(); await pause(50);
      assert.equal(await panelRun("document.activeElement.matches('.alternative:last-child') && document.querySelector('#choices').scrollTop"),previous);
      const point=await panelRun(`(()=>{const r=document.activeElement.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
      for (const type of ['mouseDown','mouseUp']) panel.webContents.sendInputEvent({type,button:'left',clickCount:1,...point});
    }
    await run(`openAccountDetails('codex','个人主力')`);
    await chooseLast(); await panelUntil("document.querySelector('#switchDetail').textContent.includes('主窗口')");
    assert.equal(await run(`!!document.querySelector('dialog[open]') && !window.testApi.calls().some(c=>c.method==='switch')`), true);
    key('Escape');await panelUntil("document.querySelector('#switchPrompt').hidden");
    await run(`document.querySelector('.account-modal[open]').dismissAccountDialog()`);
    await run(`selectTab('agy')`);
    await chooseLast();
    for (let i=0;i<50 && snapshot.groups[0].current?.name !== chosen;i++) await pause(20);
    assert.equal(snapshot.groups[0].current?.name, chosen);
    assert.deepEqual(await run(`window.testApi.calls().filter(c=>c.method==='switch')`), [{method:'switch',id:'codex',name:chosen}]);
    assert.equal(await run('currentTab'), 'agy', 'A tray switch must preserve the main window platform');
    await until('!switchingAccount');
    for(let i=0;i<80 && panel.isVisible();i++)await pause(25);
    assert.ok(!panel.isVisible());
    await run("accountTestApi.trayConfirmation({token:'test',clients:['Codex'],unsaved:{detail:'CLI 登录 fixture@example.test 尚未保存。',saveByDefault:true},migration:true,interrupted:true})");
    await openPanel();
    const prompt = async () => {
      await panelRun("document.querySelector('#codex').click(); choices.querySelector('.alternative').click()");
      await panelUntil("document.activeElement.id==='confirmSwitch'");
    };
    await prompt();
    assert.match(await panelRun("document.querySelector('#switchPrompt').innerText"),/Codex[\s\S]*中断[\s\S]*CLI 登录 fixture@example.test 尚未保存[\s\S]*私有登录文件[\s\S]*直接切换[\s\S]*保存并切换/);
    key('Escape');await panelUntil("document.activeElement.matches('.alternative') && document.querySelector('#switchPrompt').hidden");
    await run(`{
      const original=agentsData[0], a=agentsData[0]=structuredClone(original);
      a.profiles.forEach(p=>p.isActive=false); delete a.active;
      a.status={state:'signed-out',available:false};
      a.management={...a.management,canSaveCurrent:false,notice:'当前模型服务配置不完整或无效。'};
      syncTray(true); agentsData[0]=original;
    }`);
    await panelUntil("$('current').innerText.includes('当前模型服务配置不完整')");
    assert.doesNotMatch(await panelRun("$('current').innerText"),/尚未登录/);
    await run("accountTestApi.trayConfirmation({token:'test',clients:['Codex'],recovery:'恢复默认服务，保留钥匙串登录。',unsaved:{detail:'原登录尚未保存。',saveByDefault:true}})");
    await prompt();
    assert.match(await panelRun("$('switchPrompt').innerText"),/退出 Codex[\s\S]*恢复默认服务[\s\S]*尚未保存[\s\S]*不保存并切换[\s\S]*保存并切换/);
    assert.ok(await panelRun("$('switchPrompt').scrollWidth <= $('switchPrompt').clientWidth"));
    key('Escape');await panelUntil("$('switchPrompt').hidden");
    await run('syncTray(true)');
    await panelUntil("!!$('current').querySelector('.nickname')");
    await prompt();await panelRun("document.querySelector('#agy').click()");
    assert.equal(await panelRun("document.querySelector('#switchPrompt').hidden"), true);
    await prompt();window.focus();
    for(let i=0;i<12 && panel.isVisible();i++)await pause(25);
    if(panel.isVisible())panel.emit('blur');
    for(let i=0;i<40 && panel.isVisible();i++)await pause(25);
    assert.ok(!panel.isVisible());
    await openPanel();
    assert.equal(await panelRun("document.querySelector('#switchPrompt').hidden"), true);
    await prompt();key('Enter');
    await panelUntil("document.querySelector('#switchDetail').innerText.includes('请手动打开客户端')");
    assert.ok(panel.isVisible());
    const switches=await run("testApi.calls().filter(c=>c.method==='switch')");
    assert.equal(switches.length,2);
    assert.deepEqual(switches[1].decision,{token:'test',saveUnmanaged:true});
    host.hide();
    await run(`selectTab('codex'); providerTestApi.native(); loadStatus()`);
    await run(`{
      const agent = agentsData.find(a=>a.id==='agy');
      delete agent.active;
      agent.status={available:false,state:'signed-out'};
      for(const p of agent.profiles) {p.isActive=false;p.meta.snapshot.fetchedAt=new Date(0).toISOString();}
      syncTray(true);
    }`);
    window.hide(); await openPanel(); await panelRun("$('agy').click()");
    const ordered = await panelRun("group().alternates.map(p=>p.name)");
    assert.equal(ordered.length,2);
    assert.ok(await panelRun("!group().current && !group().unmanaged && !$('refresh').disabled && group().alternates.every(a=>a.cached)"));
    const before = await run("testApi.calls().filter(c=>c.method==='refresh').length");
    await run(`testApi.blockNextRefresh(${JSON.stringify(ordered[1])})`);
    for (const type of ['keyDown','keyUp']) panel.webContents.sendInputEvent({type,keyCode:'R',modifiers:['meta']});
    await panelUntil("group().bulkRefreshing && $('refresh').getAttribute('aria-busy')==='true' && group().alternates.some(a=>!a.cached)");
    assert.deepEqual(await run(`testApi.calls().filter(c=>c.method==='refresh').slice(${before}).map(c=>[c.id,c.name,c.force])`),
      ordered.map(name=>['agy',name,true]), 'Cmd+R refreshes the viewed platform in list order even with only spare accounts');
    await panelRun("$('codex').click()");
    assert.ok(await panelRun("!$('refresh').disabled && $('refresh').getAttribute('aria-busy')==='false'"));
    host.hide(); await run("testApi.releaseRefresh()");
    await until("!refreshBatches.size && !refreshQueue.jobs.size");
    assert.equal(await run('currentTab'),'codex');
    assert.ok(!window.isVisible() && !panel.isVisible());
    assert.ok(snapshot.groups.find(g=>g.id==='agy').alternates.every(p=>!p.cached));
    await run("accountTestApi.trayConfirmation(undefined);providerTestApi.native();providerTestApi.cli('missing');loadStatus()");
    await openPanel();await panelRun("$('agy').click()");
    assert.deepEqual(await panelRun("[$('refresh').hidden,!!choices.querySelector('.chip'),choices.firstElementChild.textContent,$('current').offsetHeight<50]"),[true,false,'Google BPro',true]);
    await panelRun("choices.firstElementChild.click()");
    await until("!switchingAccount && agentsData[1].active==='Google B'");
    host.hide();
    const relayLayout = await panelRun(`(() => {
      const relay = { used:'18.4M',input:'15.2M',output:'3.2M',totalTokens:18400000,cache:'78%',value:'$14.60',
        latencyMs:138,throughput:'94 tok/s',throughputCompact:'94 t/s',tpsTone:'',cacheTone:'' };
      const item = { name:'Station',label:'Station',group:'API',plan:'API',windows:[],relay };
      const codex = { id:'codex',total:2,canRefresh:true,current:item,alternates:[{...item,name:'Standby'}] };
      snapshot={groups:[codex],countdown:true}; agent='codex'; render();
      updateQuotaClock();
      const cells = () => [...document.querySelectorAll('#current .period')].map(c=>[
        c.querySelector('.period-label').textContent, c.querySelector('.period-reset').textContent, c.querySelector('.amount').textContent]);
      const groups = () => [...choices.querySelectorAll('.plan-group')].map(g=>[...g.children].map(c=>c.textContent));
      const result = [
        innerWidth, $('current').offsetHeight, !!document.querySelector('#current .plan.plan-api'),
        document.querySelector('.tray-latency.note').textContent, cells(), groups(),
        choices.querySelector('.alternative').offsetHeight,choices.querySelector('.alternative').title,
        [...choices.querySelectorAll('.relay-chip')].map(node=>[node.offsetWidth,node.offsetHeight,node.textContent])
      ];
      Object.assign(relay,{hasBalance:true,balanceText:'$1,284.50',balanceCompact:'$1.28K',balanceTight:'$1.3K',balanceTone:'ample'});
      codex.alternates.push({ name:'Plus',label:'Plus',group:'Plus',plan:'Plus',windows:[] },{ name:'Free',label:'Free',group:'Free',plan:'Free',free:true,windows:[] });
      render();
      result.push($('current').offsetHeight, cells(), choices.querySelector('.plan-group').offsetHeight, groups());
      Object.assign(relay,{balanceUnlimited:true,balanceUsedText:'$17.31',balanceText:'不限额',balanceCompact:'不限额',balanceTight:'不限额'});
      render();
      result.push(cells()[0], choices.querySelector('.alternative').title.includes('令牌为无限额度（已用 $17.31），在网站控制台改为具体额度可显示余额'));
      Object.assign(relay,{hasBalance:false,balanceUnlimited:undefined,balanceUsedText:undefined,probeError:'连接超时',detail:'超时详情',latencyMs:undefined});
      render();
      result.push($('current').offsetHeight,document.querySelector('.tray-latency.relay-error').innerText,
        document.querySelector('#current .relay-failed').textContent,choices.querySelector('.relay-failed').innerText,
        choices.querySelector('.relay-chip').parentNode.title);
      Object.assign(relay,{probeError:undefined,totalTokens:0,host:'local.test/v1',throughputCompact:'—'});
      render();
      return [...result,$('current').offsetHeight,!!document.querySelector('.tray-latency'),cells()];
    })()`);
    const title='Station · API · 吞吐 94 tok/s · 缓存 78% · 已用 18.4M';
    assert.deepEqual(relayLayout,[272,76,true,'138ms',[['吞吐速率','约 $14.60','94 t/s'],['缓存命中','已用 18.4M','78%']],
      [['API','1','吞吐','缓存']],32,title+' · 上次连通测速 138ms',[[46,20,'94 t/s'],[46,20,'78%']],
      76,[['剩余余额','已用 18.4M','$1.28K'],['吞吐速率','缓存 78%','94 t/s']],20,
      [['API','1','吞吐','余额'],['Plus','1','5h','7d'],['Free','1','5h','7d']],
      ['剩余余额','已用 $17.31','不限额'],true,
      76,'连接超时','连接超时','超时',title+' · 连接超时 · 超时详情',76,false,
      [['吞吐速率','local.test/v1','—'],['缓存命中','','78%']]]);

    // Unsaved official login (pre-fetch and post-fetch), pendingSyncProfile masking, and unsaved external API
    await run(`{
      const original=agentsData[0], a=agentsData[0]=structuredClone(original);
      a.profiles.forEach(p=>p.isActive=false); delete a.active;
      a.profiles[0].name='local@example.test'; delete a.profiles[0].meta.label; a.profiles[0].meta.email='local@example.test';
      a.pendingSyncProfile='local@example.test';
      a.status={state:'ok',available:true,account:'local@example.test'};
      syncTray(true); agentsData[0]=original;
    }`);
    await openPanel();
    await panelUntil("$('current').innerText.includes('账号 1（待应用新凭据）')");
    assert.equal(await panelRun("!$(\"panel\").innerText.includes('@')"), true);
    await run(`{
      const original=agentsData[0], a=agentsData[0]=structuredClone(original);
      a.profiles.forEach((p,i)=>{p.isActive=i===0; if(i>0)p.meta.snapshot={state:'expired',authExpired:true,available:true};});
      a.active=a.profiles[0].name;
      a.status={...original.status,state:'error',available:true,extra:'官方服务暂不可用（HTTP 503），无需重新登录，请稍后刷新重试'};
      syncTray(true); agentsData[0]=original;
    }`);
    await panelUntil("document.querySelector('#current .identity')?.dataset.state==='error' && !$('empty').hidden");
    assert.deepEqual(await panelRun("[document.querySelector('#current .cached')?.textContent, document.querySelector('#current .cached')?.title.includes('503'), $('empty').textContent, !$('panel').innerHTML.includes('@')]"),
      ['服务暂忙', true, '暂无可切换备用项，请在主窗口更新凭据', true]);
    await run(`{
      const original=agentsData[0], a=agentsData[0]=structuredClone(original);
      a.profiles.forEach(p=>p.isActive=false); delete a.active;
      a.status={state:'unverified',available:true,account:'unsaved@example.test',plan:'Plus'};
      a.management={...a.management,canSaveCurrent:true,notice:undefined};
      syncTray(true); agentsData[0]=original;
    }`);
    await panelUntil("$('current').querySelector('.nickname')?.textContent==='当前登录' && $('current').innerText.includes('暂无额度数据')");
    assert.deepEqual(await panelRun("[$('current').offsetHeight, !$('panel').innerText.includes('@'), document.querySelectorAll('#current .meter').length]"), [76, true, 0]);
    await run(`{
      const original=agentsData[0], a=agentsData[0]=structuredClone(original);
      a.profiles.forEach(p=>p.isActive=false); delete a.active;
      a.status={...original.status,state:'ok',available:true,account:'unsaved@example.test',plan:'Plus'};
      a.management={...a.management,canSaveCurrent:true,notice:undefined};
      syncTray(true); agentsData[0]=original;
    }`);
    await panelUntil("document.querySelectorAll('#current .meter').length===2");
    assert.deepEqual(await panelRun("[$('current').offsetHeight, !$('panel').innerText.includes('@'), document.querySelectorAll('#current .meter').length]"), [76, true, 2]);
    await run(`{
      const a=agentsData[0];
      a.profiles.forEach(p=>p.isActive=false); delete a.active;
      a.status={state:'ok',available:true,relay:{name:'user@ext-relay.test',baseUrl:'https://ext-relay.test/v1',host:'ext-relay.test/v1',
        needsKey:true,hasBalance:true,balanceText:'$18.04',balanceCompact:'$18.04',balanceTone:'ample',
        throughput:'88 tok/s',throughputCompact:'88 t/s',tpsTone:'',cache:'91%',cacheTone:'',used:'2.1M',totalTokens:2100000}};
      a.management={...a.management,canSaveCurrent:true,notice:undefined};
      syncTray(true);
    }`);
    await panelUntil("!!$('current').querySelector('.plan-api') && !!$('current').querySelector('.save-inline')");
    assert.deepEqual(await panelRun("[$('current').offsetHeight, !$('panel').innerText.includes('@'), [...document.querySelectorAll('#current .amount')].map(n=>n.textContent)]"),
      [76, true, ['$18.04', '88 t/s']]);
    await panelRun("$('current').querySelector('.save-inline').click()");
    await until("!!document.querySelector('#saveModalOverlay[open]') && activeDialog?.tab==='relay' && $('addPanel-relay').querySelector('.relay-url').value==='https://ext-relay.test/v1'");
    await run("closeSaveModal(); loadStatus(); localStorage.clear()");
  },
);
