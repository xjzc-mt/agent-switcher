const suite = require('./ui-support.cjs');
const assert = require('node:assert/strict');

module.exports = suite(
  { width: 880, height: 740 },
  async ({ run, load, pause, until, click, capture }) => {
    const preview = async name => {
      await run(`openAccountDetails('codex',${JSON.stringify(name)})`);
      await click('[data-action="handleDeleteProfile"]');
      await until(`!!document.querySelector('dialog[data-account-details]').deletePreview`);
    };

    await load();
    await run(`window.accountTestApi.alias('工作账号','备份<&>');loadStatus()`);
    await preview('工作账号');
    assert.deepEqual(await run(`document.querySelector('dialog[data-account-details]').deletePreview.profiles`), ['工作账号']);
    assert.equal(await run(`!!document.querySelector('[data-delete-logout]')`), false);
    assert.equal(await run(`window.testApi.calls().filter(c=>c.method==='delete').length`), 0);
    assert.equal(await run(`document.querySelector('.account-detail-dialog').scrollWidth>document.querySelector('.account-detail-dialog').clientWidth`), false);
    await capture('delete-scope-preview.png');
    await click('[data-action="cancelDeleteProfile"]');

    await run(`window.accountTestApi.failDeletePreview()`);
    await click('[data-action="handleDeleteProfile"]');
    await until(`!!document.querySelector('.detail-delete-error')`);
    assert.equal(await run(`document.querySelector('[data-action="confirmDeleteProfile"]').disabled`), true);
    assert.match(await run(`document.querySelector('.detail-delete-error').textContent`), /范围核对失败/);
    await click('[data-action="cancelDeleteProfile"]');
    await run(`window.accountTestApi.blockDeletePreview()`);
    await click('[data-action="handleDeleteProfile"]');
    assert.equal(await run(`document.querySelector('[data-action="confirmDeleteProfile"]').disabled`), true);
    await click('[data-action="cancelDeleteProfile"]');
    await run(`window.accountTestApi.releaseDeletePreview()`);
    await pause(30);
    assert.equal(await run(`!!document.querySelector('.detail-delete-confirm')`), false, 'Canceled preview cannot reopen the confirmation');
    await run(`document.querySelector('dialog[data-account-details]').dismissAccountDialog()`);

    await run(`window.accountTestApi.logoutUnsupported('无法确认客户端认证存储，请在官方客户端退出')`);
    await preview('个人主力');
    assert.equal(await run(`document.querySelector('[data-delete-logout]').disabled`), true);
    assert.match(await run(`document.querySelector('.detail-delete-confirm').textContent`), /官方客户端退出/);
    await click('[data-action="cancelDeleteProfile"]');
    await run(`window.accountTestApi.logoutUnsupported(undefined)`);
    await click('[data-action="handleDeleteProfile"]');
    await until(`!!document.querySelector('dialog[data-account-details]').deletePreview`);
    assert.equal(await run(`document.querySelector('[data-delete-logout]').checked`), false);
    await click('[data-delete-logout]');
    await run(`loadStatus()`);
    assert.equal(await run(`document.querySelector('[data-delete-logout]').checked`), true, 'Live status updates preserve explicit logout choice');
    assert.equal(await run(`document.activeElement.matches('[data-delete-logout]')`), true);
    assert.equal(await run(`document.querySelector('[data-action="confirmDeleteProfile"]').textContent`), '退出并移除');
    await capture('delete-current-logout.png');
    await click('[data-action="confirmDeleteProfile"]');
    await until(`!document.querySelector('dialog[data-account-details]')`);
    assert.equal(await run(`agentsData[0].status.available`), false);
    assert.equal(await run(`window.testApi.calls().find(c=>c.method==='delete').options.logout`), true);

    await run(`startSelection();exportSelection.add(profileKey('codex','工作账号'));exportSelection.add(profileKey('codex','备份<&>'));window.confirm=text=>{window.batchConfirmation=text;return true};handleDeleteSelected()`);
    await until(`!agentsData[0].profiles.some(p=>['工作账号','备份<&>'].includes(p.name))`);
    assert.match(await run(`window.batchConfirmation`), /2 份备份/);
    assert.match(await run(`window.batchConfirmation`), /备份<&>/);
    assert.deepEqual(await run(`window.testApi.calls().filter(c=>c.method==='delete').slice(-2).map(c=>c.name)`), ['工作账号', '备份<&>']);
    assert.equal(await run(`window.testApi.calls().filter(c=>c.method==='delete').at(-1).options.logout`), false);

    await run(`selectTab('settings')`);
    assert.equal(await run(`document.querySelector('#cleanupSettingsTitle').textContent`), '本机数据');
    assert.equal(await run(`document.querySelectorAll('[data-action="copyCleanupPrompt"]').length`), 1);
    assert.doesNotMatch(await run(`document.querySelector('#workspaceContent').textContent`), /个人主力|工作账号|备份<&>/);
    assert.match(await run(`document.querySelector('#fullBackupHint').textContent`), /^将已保存的 Codex（\d+） 打包导出$/);
    // Live multi-platform status update while on settings updates backup count in place without rebuilding DOM.
    await run(`window.savedSettingsCard=document.querySelector('#appUpdatePanel');window.providerTestApi.native();loadStatus()`);
    await until(`document.querySelector('#fullBackupHint').textContent.includes('Antigravity（2）')`);
    assert.equal(await run(`document.querySelector('#appUpdatePanel')===window.savedSettingsCard`), true);
    const expectedAll = await run(`agentsData.flatMap(a => a.profiles.map(p => ({ agent: a.id, profile: p.name })))`);
    assert.ok(expectedAll.some(i => i.agent === 'codex') && expectedAll.some(i => i.agent === 'agy'), 'Fixture has profiles across both platforms');
    assert.equal(await run(`document.querySelector('#btnExportAllBackup').disabled`), false);
    assert.deepEqual(await run(`(()=>{const r=document.querySelector('.settings-preferences .setting-options').getBoundingClientRect();return {w:Math.round(r.width),h:Math.round(r.height)};})()`), { w: 168, h: 32 });
    await click('#btnExportAllBackup');
    await until(`!!document.querySelector('dialog.export-dialog[open]')`);
    assert.deepEqual(await run(`(()=>{const d=document.querySelector('dialog.export-dialog[open]'),tabs=d.querySelector('.export-mode-tabs').getBoundingClientRect(),pw=d.querySelector('[name="password"]'),sub=d.querySelector('[type="submit"]'),act=d.querySelector('.detail-actions');return {w:Math.round(d.getBoundingClientRect().width),tabsW:Math.round(tabs.width),tabsH:Math.round(tabs.height),pwH:Math.round(pw.getBoundingClientRect().height),btnH:Math.round(sub.getBoundingClientRect().height),softSubmit:sub.classList.contains('btn-brand-soft'),noDivider:getComputedStyle(act).borderTopWidth==='0px',placeholder:pw.placeholder,hasNote:!!d.querySelector('.detail-note'),promoteHidden:d.querySelector('[data-export-promote]').hidden};})()`), { w: 316, tabsW: 92, tabsH: 25, pwH: 30, btnH: 28, softSubmit: true, noDivider: true, placeholder: '备份密码（至少 6 位）', hasNote: false, promoteHidden: true });
    // Hovering "免密" >= 750ms reveals the one-click set-default bar and syncs Settings in place.
    await run(`document.querySelector('dialog.export-dialog[open] [data-export-tab="plain"]').dispatchEvent(new PointerEvent('pointerenter'))`);
    await until(`!document.querySelector('dialog.export-dialog[open] [data-export-promote]').hidden`);
    await run(`{const d=document.querySelector('dialog.export-dialog[open]');d.querySelector('[name="password"]').value='test-password';d.querySelector('[name="repeat"]').value='test-password';d.querySelector('[type="submit"]').click();}`);
    await until(`window.testApi.calls().some(c=>c.method==='export')`);
    assert.deepEqual(await run(`window.testApi.calls().filter(c=>c.method==='export').at(-1)`), { method: 'export', items: expectedAll, options: { mode: 'encrypted', password: 'test-password' } });
    assert.match(await run(`document.querySelector('#toastBox').textContent`), new RegExp(`已加密导出 ${expectedAll.length} 个账号`));
    await run(`document.querySelector('#toastBox').hidePopover()`);

    // 3rd selection of "免密" across dialog opens also reveals set-default, persists default plain mode, and allows RT-only export.
    for (let i = 1; i <= 3; i++) {
      await click('#btnExportAllBackup');
      await until(`!!document.querySelector('dialog.export-dialog[open]')`);
      await click('dialog.export-dialog[open] [data-export-tab="plain"] input');
      const hidden = await run(`document.querySelector('dialog.export-dialog[open] [data-export-promote]').hidden`);
      assert.equal(hidden, i < 3, `Promote visibility on plain click #${i}`);
      if (i < 3) await click('dialog.export-dialog[open] [data-cancel]');
    }
    await click('dialog.export-dialog[open] [data-export-set-default]');
    await until(`settings.passwordlessExport===true && document.querySelector('.settings-preferences input[name="passwordlessExport"][value="true"]').checked`);
    await click('dialog.export-dialog[open] [data-export-format="rt"]');
    await click('dialog.export-dialog[open] [type="submit"]');
    await until(`window.testApi.calls().filter(c=>c.method==='export').length===2`);
    assert.deepEqual(await run(`window.testApi.calls().filter(c=>c.method==='export').at(-1)`), { method: 'export', items: expectedAll, options: { mode: 'rt' } });
    assert.match(await run(`document.querySelector('#toastBox').textContent`), new RegExp(`已导出 ${expectedAll.length} 个 RT`));
    await run(`document.querySelector('#toastBox').hidePopover()`);

    // Switching back to default encrypted in Settings resets the counter and opens in encrypted mode again.
    await click('.settings-preferences input[name="passwordlessExport"][value="false"]');
    await until(`settings.passwordlessExport===false && readLayout('plainExportCount','0')==='0'`);

    const deletes = await run(`window.testApi.calls().filter(c=>c.method==='delete').length`);
    await click('[data-action="copyCleanupPrompt"]');
    await until(`window.testApi.calls().some(c=>c.method==='copy-cleanup')`);
    assert.equal(await run(`window.testApi.calls().filter(c=>c.method==='delete').length`), deletes, 'Copying cleanup instructions performs no deletion');
    assert.match(await run(`document.querySelector('#toastBox').textContent`), /尚未执行清理/);
    await run(`document.querySelector('#toastBox').hidePopover()`);
    await capture('cleanup-settings.png');

    await run(`window.savedProfilesBackup=agentsData.map(a=>a.profiles);agentsData.forEach(a=>a.profiles=[]);renderWorkbench()`);
    assert.equal(await run(`document.querySelector('#appUpdatePanel')===window.savedSettingsCard`), true);
    assert.equal(await run(`document.querySelector('#btnExportAllBackup').disabled`), true);
    assert.equal(await run(`document.querySelector('#fullBackupHint').textContent`), '暂无已保存账号');
    await run(`agentsData.forEach((a,i)=>a.profiles=window.savedProfilesBackup[i]);delete window.savedSettingsCard;delete window.savedProfilesBackup;renderWorkbench()`);
  },
);
