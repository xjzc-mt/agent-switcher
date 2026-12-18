const suite = require('./ui-support.cjs');
const assert = require('node:assert/strict');

module.exports = suite(
  { width: 880, height: 700 },
  async ({ window: w, run, load, pause, capture }) => {
    await load();
    await run(`localStorage.clear();openSaveModal('codex')`);
    assert.deepEqual(await run(`[...document.querySelectorAll('[data-add-tab]')].map(tab => tab.textContent)`), ['本地登录','导入','API']);
    await run(`const transfer = new DataTransfer(); transfer.items.add(new File(['test'], 'drop.ags'));
      $('saveModalOverlay').dispatchEvent(new DragEvent('drop', { bubbles:true, dataTransfer:transfer }));`);
    await pause(45);
    assert.equal(await run("activeDialog.tab"), 'session');
    assert.equal(await run("$('backupPasswordField').hidden"), false);
    assert.equal(await run("$('backupFileName').textContent"), 'drop.ags');
    assert.equal(await run("$('backupFileBar').hidden"), false);
    await run("resetAddImport()");
    assert.equal(await run("$('btnConfirmSave').textContent"), '导入');
    assert.equal(await run("$('btnConfirmSave').disabled"), true);
    await run(`$('sessionCredentials').value='备用 rt_synthetic'; $('sessionCredentials').dispatchEvent(new Event('input'));`);
    assert.equal(await run("$('btnConfirmSave').textContent"), '导入 1 个账号');
    assert.equal(await run("$('btnConfirmSave').disabled"), false);
    assert.equal(await run("testApi.calls().some(c=>c.method==='import-tokens')"), false);
    await run(`$('sessionCredentials').value='["rt.1.synthetic_dot_one", "rt_synthetic_two"]'; $('sessionCredentials').dispatchEvent(new Event('input'));`);
    assert.equal(await run("$('tokenImportCount').textContent"), '已识别 2 个 Token');
    assert.equal(await run("$('btnConfirmSave').textContent"), '导入 2 个账号');
    // Browser-side regressions: standalone '----' token, conflicting refresh aliases, mixed keyring+RT array, and indented array bare Base64 ('Wwog...')
    await run(`$('sessionCredentials').value='rt_uiAlpha----uiBeta'; $('sessionCredentials').dispatchEvent(new Event('input'));`);
    assert.equal(await run("$('tokenImportCount').textContent"), '已识别 1 个 Token');
    await run(`$('sessionCredentials').value='alpha@example.test----rt-LongStartA01----restMoreThan32Chars1234123451234567890'; $('sessionCredentials').dispatchEvent(new Event('input'));`);
    assert.equal(await run("$('tokenImportCount').textContent"), '已识别 1 个 Token');
    for (const [badJson, errRe] of [
      ['{"refresh_token":"rt_ui_1","rt":"rt_ui_2"}', /冲突的凭据字段/],
      ['{"tokens":{"refresh_token":"rt_Inner"},"token":"rt_Outer"}', /冲突的凭据字段/],
      ['{"refresh_token":"rt_DupA","refresh_token":"rt_DupB"}', /重复字段/],
      ['// 备用账号\n{"refresh_token":"rt_First","refresh_token":"rt_Last"}', /重复字段/],
    ]) {
      await run(`$('addAccountError').textContent=''; $('sessionCredentials').value=${JSON.stringify(badJson)}; $('sessionCredentials').dispatchEvent(new Event('input'));`);
      assert.equal(await run("$('tokenImportCount').hidden"), true, badJson);
      await run("submitAddAccount({preventDefault(){}})");
      assert.match(await run("$('addAccountError').textContent"), errRe, badJson);
      assert.equal(await run("testApi.calls().some(c=>c.method==='import-tokens'||c.method==='preview-credentials')"), false, badJson);
    }
    await run(`$('addAccountError').textContent=''; $('sessionCredentials').value='{"refresh_token":"rt_Unfinished"'; $('sessionCredentials').dispatchEvent(new Event('input'));`);
    assert.equal(await run("$('tokenImportCount').hidden"), true);
    await run("submitAddAccount({preventDefault(){}})");
    assert.equal(await run("testApi.calls().some(c=>c.method==='import-tokens')"), false);
    assert.match(await run("$('addAccountError').textContent"), /客户端凭据 JSON/);
    await run(`$('addAccountError').textContent=''; $('sessionCredentials').value='{"rt":"rt_SyntheticFixtureWork12345","remark":"[工作] 备用"}'; $('sessionCredentials').dispatchEvent(new Event('input'));`);
    assert.equal(await run("$('tokenImportCount').textContent"), '已识别 1 个 Token');
    assert.equal(await run("$('btnConfirmSave').textContent"), '导入 1 个账号');
    assert.equal(await run(`window.TokenImport.isStructuredPaste('// 注释头\\n{"email":"a@example.test","rt":"1//04abc", // 尾逗号\\n}')`), true);
    const prettyB64 = Buffer.from(JSON.stringify([{ tokens: { refresh_token: 'rt_pretty' } }], null, 2)).toString('base64');
    assert.equal(await run(`window.TokenImport.isEncodedJsonPayload(${JSON.stringify(prettyB64)})`), true);
    assert.equal(await run(`window.TokenImport.isEncodedJsonPayload(${JSON.stringify(prettyB64 + 'EXTRA')})`), false);
    const mixedUi = JSON.stringify(['go-keyring-base64:' + Buffer.from('{"tokens":{"refresh_token":"rt_kr"}}').toString('base64'), 'rt_bare_ui']);
    await run(`$('addAccountError').textContent=''; $('sessionCredentials').value=${JSON.stringify(mixedUi)}; $('sessionCredentials').dispatchEvent(new Event('input'));`);
    assert.equal(await run("$('tokenImportCount').hidden"), true);
    await run("submitAddAccount({preventDefault(){}})");
    assert.equal(await run("testApi.calls().some(c=>c.method==='import-tokens')"), false);
    assert.equal(await run("testApi.calls().at(-1)?.method"), 'preview-credentials');
    await run(`$('sessionCredentials').value='"access_token": "ya29.a0SyntheticShortLivedToken123456",'; $('sessionCredentials').dispatchEvent(new Event('input'));`);
    assert.equal(await run("$('tokenImportCount').hidden"), true);
    await run("submitAddAccount({preventDefault(){}})");
    assert.match(await run("$('addAccountError').textContent"), /短期 Access Token.*1\/\/ 开头的 refresh_token/);
    await run(`$('addAccountError').textContent=''; $('sessionCredentials').value='备用 rt_synthetic'; $('sessionCredentials').dispatchEvent(new Event('input'));`);
    await run("submitAddAccount({preventDefault(){}})");
    assert.equal(await run("testApi.calls().some(c=>c.method==='import-tokens')"), true);
    await run("openSaveModal('codex');selectAddTab('session')");
    const entry=await run(`(()=>{const text=$('sessionCredentials').getBoundingClientRect(),button=$('btnChooseSessionFile').getBoundingClientRect(),toggle=$('btnToggleExtract').getBoundingClientRect();return {below:button.top>=text.bottom,compact:button.width<text.width/2,sameRow:Math.abs(button.top+button.height/2-(toggle.top+toggle.height/2))<6};})()`);
    assert.deepEqual(entry,{below:true,compact:true,sameRow:true});
    await capture('credential-import-entry.png');
    // Native form validation must not intercept choosing files with an empty textarea.
    await run(`window.testApi.setImportMode('canceled');$('btnChooseSessionFile').click()`);await pause(30);
    assert.equal(await run(`!!activeDialog.preview`),false);
    await run(`window.testApi.setImportMode('batch');$('btnChooseSessionFile').click()`);await pause(60);
    await run(`window.testApi.setImportMode('canceled'); chooseImportFile()`);
    assert.equal(await run(`activeDialog.preview.kind`),'credentials', 'Canceling a picker must keep the open preview');
    assert.equal(await run(`$('sessionCredentials').required`),false);
    assert.equal(await run(`document.querySelectorAll('.credential-import-row').length`),4);
    assert.equal(await run(`document.querySelectorAll('[name="import-name"]').length`),2);
    assert.equal(await run(`document.querySelectorAll('[name="account"][data-unavailable]:disabled').length`),2);
    assert.match(await run(`$('credentialImportSummary').textContent`),/2 个待导入 · 1 个重复 · 1 个无法导入/);
    assert.equal(await run(`$('btnConfirmSave').textContent`),'导入 2 个账号');
    const change=`(index,value)=>{const input=document.querySelectorAll('[name="import-name"]')[index];input.value=value;input.dispatchEvent(new Event('input',{bubbles:true}));}`;
    await run(`(${change})(0,'个人主力')`);
    assert.match(await run(`$('credentialImportSummary').textContent`),/已被使用/);
    assert.equal(await run(`$('btnConfirmSave').disabled`),true);
    await run(`(${change})(0,'新名称')`);await run(`(${change})(1,'新名称')`);
    assert.match(await run(`$('credentialImportSummary').textContent`),/重复/);
    await run(`(${change})(1,'另一个名称')`);
    assert.equal(await run(`$('btnConfirmSave').disabled`),false);
    await run(`document.querySelectorAll('[name="account"]')[1].click()`);
    assert.equal(await run(`$('btnConfirmSave').textContent`),'导入 1 个账号');
    assert.equal(await run(`document.querySelector('.credential-import-heading').textContent`),'已识别 3 个账号账号合集.json');
    assert.equal(await run(`document.querySelector('[data-state="error"] .credential-import-identity').textContent`),'第 4 项');
    await run(`$('importSelectAll').click()`);
    assert.equal(await run(`document.querySelectorAll('[name="account"]:checked').length`),2);
    assert.equal(await run(`document.querySelector('[data-state="duplicate"] input').checked`),false);
    await run(`document.querySelectorAll('[name="account"]')[1].click()`);
    const measure=await run(`(()=>{const dialog=$('saveModalOverlay'),head=document.querySelector('.credential-import-head'),row=document.querySelector('.credential-import-row');return {overflow:dialog.scrollWidth>dialog.clientWidth+1,inside:dialog.getBoundingClientRect().bottom<=innerHeight,align:Math.abs(head.children[2].getBoundingClientRect().left-row.children[2].getBoundingClientRect().left)};})()`);
    assert.equal(measure.overflow,false);assert.equal(measure.inside,true);assert.ok(measure.align<=1);
    await capture('credential-batch-import.png');
    await run(`$('addAccountForm').requestSubmit()`);await pause(100);
    assert.equal(await run(`$('saveModalOverlay').open`),false);
    const committed=await run(`window.testApi.calls().filter(call=>call.method==='import').at(-1)`);
    assert.equal(committed.keys.length,1);assert.equal(committed.names['codex/import-A'],'新名称');
    assert.equal(committed.names['codex/import-B'],undefined);
    assert.match(await run(`$('toastBox').textContent`),/新增 1 个，跳过重复 1 个，无法导入 1 个/);
    assert.equal(await run(`window.testApi.calls().filter(call=>call.method==='switch'||call.method==='login').length`),0);

    // A failed existing identity stays selectable and retains its original name.
    await run(`window.loginTestApi.expire('工作账号');loadStatus()`);
    await run(`openSaveModal('codex');selectAddTab('session')`);
    await run(`window.testApi.setImportMode('batch-update');$('btnChooseSessionFile').click()`);await pause(80);
    assert.match(await run(`document.querySelector('[data-state="update"]').textContent`),/更新 · 工作账号/);
    assert.equal(await run(`document.querySelector('[data-state="update"] input').checked`),true);
    assert.equal(await run(`document.querySelector('[data-state="update"] [name="import-name"]')`),null);
    assert.match(await run(`$('credentialImportSummary').textContent`),/1 个待新增 · 1 个待更新/);
    await run(`document.querySelector('[data-state="ready"] [name="account"]').click()`);
    assert.equal(await run(`$('btnConfirmSave').textContent`),'更新 1 个账号');
    await capture('credential-import-recovery.png');
    const refreshBefore=await run(`window.testApi.calls().filter(c=>c.method==='refresh').length`);
    await run(`submitAddAccount({preventDefault(){}})`);
    assert.match(await run(`$('toastBox').textContent`),/新增 0 个，更新 1 个，跳过重复 1 个/);
    assert.deepEqual(await run(`window.testApi.calls().filter(c=>c.method==='import').at(-1).names`),{'codex/import-A':'工作账号'});
    assert.deepEqual(await run(`window.testApi.calls().filter(c=>c.method==='refresh').slice(${refreshBefore}).map(c=>c.name)`),['工作账号']);

    // When a running client defers live sync during normal import, toast displays the switch warning.
    await run(`openSaveModal('codex');selectAddTab('session')`);
    await run(`window.testApi.setImportMode('batch-update-busy');$('btnChooseSessionFile').click()`);await pause(80);
    await run(`document.querySelector('[data-state="ready"] [name="account"]').click()`);
    await run(`submitAddAccount({preventDefault(){}})`);
    assert.match(await run(`$('toastBox').textContent`),/更新 1 个.*切换到此账号/);
    assert.equal(await run(`!!$('toastBox').querySelector('.toast-item.warn')`),true);

    // Manual refresh preference still triggers automatic verification for updated credentials (both batch and single-card), while preview distinguishes older pool copies and updated .ags wording.
    await run(`openSaveModal('codex');selectAddTab('session')`);
    await run(`showAddPreview({id:'older-preview',kind:'credentials',items:[{key:'codex/older',agent:'codex',profile:'老备份',email:'old@example.test',state:'duplicate',duplicate:{key:'codex/个人主力',profile:'个人主力',source:'pool',reason:'older'}}]})`);
    assert.match(await run(`document.querySelector('[data-state="duplicate"] .credential-import-state').textContent`),/本机较新 · 个人主力/);
    await run(`showAddPreview({id:'ags-note',items:[{key:'codex/a',agent:'codex',profile:'工作账号',email:'account-2@example.test',state:'update'},{key:'codex/c',agent:'codex',profile:'工作账号',sourceProfile:'backup-1',email:'account-2@example.test',state:'update'},{key:'codex/b',agent:'codex',profile:'老备份',email:'old@example.test',state:'duplicate',duplicate:{key:'codex/个人主力',profile:'个人主力',source:'pool',reason:'older'}}]})`);
    assert.equal(await run(`document.querySelector('.add-account-tabs').hidden`),true);
    assert.match(await run(`$('archiveImportSummary').textContent`),/2 个更新 · 1 个重复/);
    assert.match(await run(`document.querySelectorAll('[data-state="update"]')[0].textContent`),/更新 · 工作账号/);
    assert.match(await run(`document.querySelectorAll('[data-state="update"]')[1].textContent`),/更新 · 工作账号（backup-1）/);
    assert.match(await run(`document.querySelector('[data-state="duplicate"]').textContent`),/本机较新 · 个人主力/);
    assert.equal(await run(`document.querySelector('[data-state="duplicate"] input').disabled`),true);
    assert.equal(await run(`$('btnConfirmSave').textContent`),'更新 2 个账号');
    await run(`document.querySelectorAll('[data-state="update"] input').forEach(el=>el.click())`);
    assert.equal(await run(`$('btnConfirmSave').disabled`),true);
    await run(`closeSaveModal()`);
    await run(`settings.liveRefreshInterval='manual';settings.spareRefreshInterval='manual'`);
    await run(`openSaveModal('codex');selectAddTab('session')`);
    await run(`window.testApi.setImportMode('batch-update');$('btnChooseSessionFile').click()`);await pause(80);
    const manualBatchBefore=await run(`window.testApi.calls().filter(c=>c.method==='refresh').length`);
    await run(`submitAddAccount({preventDefault(){}})`);
    assert.deepEqual(await run(`window.testApi.calls().filter(c=>c.method==='refresh').slice(${manualBatchBefore}).map(c=>c.name)`),['工作账号']);
    await run(`window.loginTestApi.expire('工作账号');loadStatus()`);
    await run(`openCredentialUpdate('codex','工作账号')`);
    await run(`selectAddTab('session')`);
    await run(`$('sessionCredentials').value='{"tokens":{"account_id":"matching"}}';submitAddAccount({preventDefault(){}})`);
    const manualSingleBefore=await run(`window.testApi.calls().filter(c=>c.method==='refresh').length`);
    await run(`submitAddAccount({preventDefault(){}})`);
    assert.deepEqual(await run(`window.testApi.calls().filter(c=>c.method==='refresh').slice(${manualSingleBefore}).map(c=>c.name)`),['工作账号']);
    await run(`settings.liveRefreshInterval='10m';settings.spareRefreshInterval='30m'`);

    // The local-login page also offers an in-place update, even after typing another name.
    await run(`window.loginTestApi.expire('工作账号');loadStatus()`);
    await run(`openSaveModal('codex');handleLaunchLogin('codex','copy')`);
    await run(`$('modalProfileInput').value='随手输入的名称';window.loginTestApi.complete('account-2@example.test');handleModalDetect()`);
    assert.equal(await run(`$('modalProfileInput').value`),'工作账号');
    assert.equal(await run(`$('modalProfileInput').readOnly`),true);
    assert.equal(await run(`$('btnConfirmSave').disabled`),false);
    assert.equal(await run(`$('btnConfirmSave').textContent`),'更新账号凭据');
    assert.match(await run(`$('modalAccountEmail').textContent`),/将更新「工作账号」/);
    const refreshBeforeLogin=await run(`window.testApi.calls().filter(c=>c.method==='refresh').length`);
    await run(`submitAddAccount({preventDefault(){}})`);
    assert.equal(await run(`$('saveModalOverlay').open`),false);
    assert.equal(await run(`window.testApi.calls().filter(c=>c.method==='save').at(-1).name`),'工作账号');
    assert.deepEqual(await run(`window.testApi.calls().filter(c=>c.method==='refresh').slice(${refreshBeforeLogin}).map(c=>c.name)`),['工作账号']);
    // Long names and filenames are escaped and stay contained at the smallest supported window.
    await run(`openSaveModal('codex');selectAddTab('session')`);
    await run(`showAddPreview({id:'fake',kind:'credentials',items:[{key:'codex/fixture',agent:'codex',profile:'<img src=x onerror=window.injected=true>',email:'very-long-account-identity@example.test',fileName:'很长的文件名称'.repeat(15)+'.json',state:'ready'},{key:'broken',profile:'',fileName:'错误.json',state:'error',error:'<img src=x onerror=window.injected=true>'}]})`);
    w.setSize(760,620);await pause(80);
    assert.equal(await run(`!!window.injected||!!$('addImportPreview').querySelector('img')`),false);
    assert.equal(await run(`$('saveModalOverlay').scrollWidth>$('saveModalOverlay').clientWidth+1`),false);
    await run(`showAddPreview({id:'many',kind:'credentials',items:[...Array.from({length:20},(_,i)=>({key:'codex/item-'+i,agent:'codex',profile:'账号 '+i,email:'account-'+i+'@example.test',fileName:'auth.json',state:'ready'})),{key:'repeat',agent:'codex',profile:'重复',email:'account-0@example.test',state:'duplicate',duplicate:{key:'codex/item-0',profile:'账号 0',source:'batch'}}]})`);
    await run(`(${change})(0,'修改后的名字')`);
    assert.match(await run(`document.querySelector('[data-state="duplicate"]').textContent`),/修改后的名字/);
    const scroll=await run(`(()=>{const list=document.querySelector('.credential-import-list');list.scrollTop=120;const h=document.querySelector('.credential-import-head').getBoundingClientRect(),r=list.getBoundingClientRect(),footer=$('btnConfirmSave').getBoundingClientRect();return {scroll:list.scrollHeight>list.clientHeight,sticky:Math.abs(h.top-r.top)<1,footer:footer.bottom<=innerHeight,overflow:$('saveModalOverlay').scrollWidth>$('saveModalOverlay').clientWidth+1};})()`);
    assert.deepEqual(scroll,{scroll:true,sticky:true,footer:true,overflow:false});
    await run(`$('btnAddBack').click()`);await pause(30);
    assert.equal(await run(`!!activeDialog.preview`),false);
    assert.equal(await run(`$('addPanel-session').hidden`),false);
    await run(`closeSaveModal();localStorage.clear()`);
  },
);
