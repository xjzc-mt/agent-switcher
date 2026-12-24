const test = require('node:test');
const assert = require('node:assert/strict');
const policy = require('../renderer/account-policy');
const now = Date.now();
function account(name, used, weekly, overrides = {}) {
  return { name, status: { state:'ok', plan:'plus', fetchedAt:new Date(now).toISOString(), quota:{primaryWindow:{usedPercent:used,windowMins:300,resetsAt:now/1000+3600},secondaryWindow:{usedPercent:weekly,windowMins:10080,resetsAt:now/1000+86400}}, ...overrides } };
}
test('Plus compares short remaining quota first, then weekly quota without a low-quota bucket', () => {
  const profiles = [account('short-98',2,0), account('week-5',0,95), account('week-55',0,45), account('empty-week',0,100), account('empty-short',100,42)];
  assert.deepEqual(profiles.sort((a,b)=>policy.compare(a,b,now)).map(a=>a.name), ['week-55','week-5','short-98','empty-short','empty-week']);
});
test('plans stay grouped instead of comparing percentages across tiers', () => {
  const plus = account('plus',95,95), pro = account('pro',0,0,{plan:'pro'});
  assert.equal(Math.sign(policy.compare(plus,pro,now)), Math.sign('plus'.localeCompare('pro','zh-CN')));
});
test('reset periods and unsuccessful samples do not have confirmed quota', () => {
  const sample = account('sample', 0, 0).status;
  for (const overrides of [{ fetchedAt:'invalid' }, { state:'error' }, { state:'unverified' }, { quota:undefined }]) {
    assert.equal(policy.quotaConfirmed({ ...sample, ...overrides }, now), false);
  }
  sample.quota.secondaryWindow.resetsAt = now / 1000;
  assert.equal(policy.quotaConfirmed(sample, now), false);
});
test('quota window formatting keeps fractional balances, query failures and independent reset times', () => {
  const status = account('windows', 99.8, 8).status;
  const {primaryWindow:short, secondaryWindow:week} = status.quota;
  const atReset = short.resetsAt * 1000;
  const view = (w, at) => policy.quotaWindowView(w, policy.queryInvalidated(status), at);
  assert.deepEqual([view(short, now).text, view(short, now).tone], ['<1%', 'low']);
  assert.equal(view(short, atReset).tone, 'cached');
  assert.equal(view(week, atReset).tone, 'ample');
  status.state = 'error';
  assert.deepEqual(view(week, now), { remaining:92, text:'92%', invalidated:true, tone:'cached' });
});
test('refresh age preserves last successful values and their comparison order', () => {
  const ample=account('z-ample',5,10), low=account('a-low',80,95), empty=account('b-empty',0,100);
  const sorted=()=>[low,empty,ample].sort((a,b)=>policy.compare(a,b,now)).map(a=>a.name);
  const original=sorted();
  for(const a of [ample,low,empty])a.status.fetchedAt=new Date(now-600000).toISOString();
  assert.equal(policy.stale(ample.status,now),true);
  assert.equal(policy.invalidated(ample.status,now),false);
  assert.deepEqual(sorted(),original);
  low.status.fetchedAt=new Date(now).toISOString();
  assert.deepEqual(sorted(),original,'One refreshed account must not jump ahead of older successful samples');
});
test('weekly-only and monthly-only quotas align with the long-window column', () => {
  for (const minutes of [10080,43200]) {
    const status={quota:{primaryWindow:{usedPercent:10,windowMins:minutes}}};
    assert.equal(policy.columns(status)[0],undefined);
    assert.equal(policy.columns(status)[1].windowMins,minutes);
  }
});
test('official Pro plan IDs display their price tiers in one family', () => {
  for(const [plan,tier] of [['prolite','100'],['pro','200'],['promax','500'],['pro_200','200'],['Pro·500','500'],['pro $100','100']]) {
    assert.deepEqual(policy.planInfo({plan}),{key:'pro',label:'Pro',tier});
  }
  assert.equal(policy.planInfo({plan:'self_serve_business_prolite'}).key,'self_serve_business_prolite');
  assert.equal(policy.planInfo({plan:'unknown'}).tier,'');
});
test('Pro uses weighted remaining amounts across tiers and keeps unconfirmed quota last', () => {
  const pro = (name, plan, percent, overrides = {}) => {
    const a = account(name,0,100-percent,{plan,...overrides});
    delete a.status.quota.primaryWindow;
    return a;
  };
  const profiles = [pro('200-30','pro',30),pro('100-100','prolite',100),pro('200-80','pro',80),pro('500-9','promax',9),pro('100-40','prolite',40),pro('500-failed','promax',100,{state:'error'})];
  assert.deepEqual(profiles.sort((a,b)=>policy.compare(a,b,now)).map(a=>a.name), ['200-80','100-100','200-30','500-9','100-40','500-failed']);
});
test('Plus incomplete periods retain known values and sort after complete exhausted accounts', () => {
  const shortOnly=account('short-only',0,0),weekOnly=account('week-only',0,10),empty=account('empty',100,100);
  delete shortOnly.status.quota.secondaryWindow;
  delete weekOnly.status.quota.primaryWindow;
  assert.deepEqual([weekOnly,empty,shortOnly].sort((a,b)=>policy.compare(a,b,now)).map(a=>a.name),['empty','short-only','week-only']);
  assert.deepEqual(policy.quotaSlots(weekOnly.status).map(w=>[w.windowMins,w.usedPercent]),[[300,undefined],[10080,10]]);
  assert.deepEqual(policy.quotaSlots(shortOnly.status).map(w=>[w.windowMins,w.usedPercent]),[[300,0],[10080,undefined]]);
  assert.deepEqual(policy.quotaSlots({state:'error',plan:'plus'}),[]);
});
test('Codex period placeholders and tier weights do not apply to other Agents', () => {
  const a=account('a',0,10,{plan:'pro'}),b=account('b',0,20,{plan:'pro'});
  delete a.status.quota.primaryWindow;delete b.status.quota.primaryWindow;
  for(const p of [a,b])p.status.quota.buckets=[{id:'Gemini Models',label:'Gemini',windows:[p.status.quota.secondaryWindow]}];
  assert.ok(policy.compare(a,b,now,'agy')<0);
  a.status.plan='plus';
  assert.equal(policy.quotaSlots(a.status,'agy').length,1);
  assert.equal(policy.quotaConfirmed(a.status,now,'agy'),true);
});
test('reset-card expiry compares calendar dates rather than a rolling 24 hours', () => {
  const now = new Date(2026, 10, 6, 0, 5).getTime();
  const expiry = (day, hour) => ({status:'available', expiresAt:new Date(2026, 10, day, hour).getTime()/1000});
  assert.equal(policy.resetExpiryDays({credits:[expiry(7,23)]},now),1,'Tomorrow counts even when almost 48 hours away');
  assert.equal(policy.resetExpiryDays({credits:[expiry(8,0)]},now),2);
  assert.equal(policy.resetExpiryDays({credits:[expiry(6,0)]},now),0,'All of today uses the same label');
  assert.equal(policy.resetExpiryDays({credits:[expiry(10,12),expiry(7,23)]},now),1,'Report the nearest card');
  assert.equal(policy.resetExpiryDays({credits:[expiry(5,23),{...expiry(6,12),status:'redeemed'},expiry(8,0)]},now),2);
});
test('reset-card dates cross month boundaries and preserve unknown expiry', () => {
  const now = new Date(2026, 9, 31, 23, 59).getTime();
  assert.equal(policy.resetExpiryDays({credits:[{status:'available',expiresAt:new Date(2026,10,1,0,1).getTime()/1000}]},now),1);
  for(const credits of [null,[],[{status:'available',expiresAt:null}],[{status:'available',expiresAt:Infinity}],[{status:'available',expiresAt:-1}]])assert.equal(policy.resetExpiryDays({credits},now),null);
});

test('Antigravity ranks Gemini independently and keeps other limits available for refresh', () => {
  const now = Date.now(), future = now / 1000 + 3600;
  const make = (short, week) => ({state:'ok',plan:'Google AI Pro',fetchedAt:new Date(now).toISOString(),quota:{buckets:[
    {id:'Gemini 4 Argon Models',label:'Gemini 4 Argon',windows:[{windowMins:10080,usedPercent:100,resetsAt:future}]},
    {id:'Claude and GPT Models',label:'Claude / GPT',windows:[{windowMins:300,usedPercent:100,resetsAt:future}]},
    {id:'Gemini Models',label:'Gemini',windows:[{windowMins:300,usedPercent:100-short,resetsAt:future},{windowMins:10080,usedPercent:100-week,resetsAt:future}]},
  ]}});
  const high=make(90,20), low=make(70,80), exhausted=make(100,0);
  assert.equal(policy.windows(high,'codex').length,0,'Codex model buckets are separate from account limits');
  assert.equal(policy.modelBucket(high,'gemini').id,'Gemini Models');
  assert.equal(policy.modelBucket(high,'claude').id,'Claude and GPT Models');
  assert.ok(policy.compare({name:'high',status:high},{name:'low',status:low},now,'agy')<0);
  assert.ok(policy.compare({name:'empty',status:exhausted},{name:'low',status:low},now,'agy')>0);
  high.quota.buckets[0].windows[0].resetsAt=now/1000-1;
  assert.equal(policy.quotaConfirmed(high,now,'agy'),true,'An Argon reset must not invalidate Gemini ranking');
  assert.equal(policy.invalidated(high,now,'agy'),true,'All model groups still trigger refresh');
  assert.equal(policy.windows(high,'agy').length,4);
  high.quota.buckets.pop();
  assert.deepEqual(policy.quotaSlots(high,'agy'),[],'Argon must never stand in for a missing Gemini group');
  assert.equal(policy.quotaConfirmed(high,now,'agy'),false);
  const missing=make(90,80);delete missing.quota.buckets[2].windows[0].usedPercent;
  assert.equal(policy.quotaSlots(missing,'agy').length,2,'Keep an explicitly missing period for display');
  assert.equal(policy.quotaConfirmed(missing,now,'agy'),false);
});

test('subscription expiry defaults edit date to savedAt+1m without false alarms and extracts Codex JWT until', () => {
  const refNow = new Date(2026, 11, 3, 12, 0).getTime(); // 2026-12-03
  const unset = policy.subscriptionInfo({ savedAt: new Date(2026, 0, 31, 12).toISOString() }, undefined, refNow);
  assert.equal(unset.unset, true);
  assert.equal(unset.cardBadge, undefined);
  assert.equal(unset.detailDate, '未设置');
  assert.equal(unset.defaultExpiresAt, '2026-02-28');

  const autoFar = policy.subscriptionInfo({ savedAt: '2026-11-12T00:00:00Z' }, '2026-12-18', refNow);
  assert.equal(autoFar.cardBadge, undefined);
  assert.deepEqual(autoFar.detailTag, { text: '剩 15 天', level: 'normal' });
  assert.equal(autoFar.detailDate, '2026-12-18');

  const tomorrow = policy.subscriptionInfo({}, '2026-12-04', refNow);
  assert.deepEqual(tomorrow.cardBadge, { text: '明日到期', level: 'urgent' });
  const soon = policy.subscriptionInfo({ subscription: { mode: 'date', expiresAt: '2026-12-08' } }, '2026-12-04', refNow);
  assert.deepEqual(soon.cardBadge, { text: '剩 5 天', level: 'soon' });
  const expired = policy.subscriptionInfo({ subscription: { mode: 'date', expiresAt: '2026-12-01' } }, undefined, refNow);
  assert.deepEqual(expired.cardBadge, { text: '已到期', level: 'expired' });
  const perpetual = policy.subscriptionInfo({ subscription: { mode: 'perpetual' } }, '2026-12-04', refNow);
  assert.equal(perpetual.cardBadge, undefined);
  assert.equal(perpetual.detailDate, '长期');

  const { codexAgent } = require('../dist/agents/codex');
  const { jwt } = require('./helpers/test-env.cjs');
  const billing = (value, start, plan) => codexAgent.subscriptionBilling(Buffer.from(JSON.stringify({tokens:{access_token:'a', refresh_token:'r',
    id_token:jwt({sub:'u','https://api.openai.com/auth':{
      ...(plan !== undefined ? { chatgpt_plan_type: plan } : {}),
      ...(start !== undefined ? { chatgpt_subscription_active_start: start } : {}),
      chatgpt_subscription_active_until: value,
    }})}})));
  const until = value => billing(value)?.expiresAt;
  const previousZone = process.env.TZ;
  try {
    process.env.TZ = 'Asia/Shanghai';
    for (const value of ['2026-12-03T20:00:00Z', Date.UTC(2026,11,3,20)/1000]) assert.equal(until(value), '2026-12-04');
    assert.equal(until('2028-02-29'), '2028-02-29');
    for (const value of ['2026-02-31','2026-02-31T20:00:00Z']) assert.equal(until(value), undefined);
    assert.deepEqual(billing('2026-11-02T17:32:56+00:00', '2026-10-02T16:32:56+00:00'), { expiresAt: '2026-11-03', monthly: true, anchorDay: 3 });
    assert.deepEqual(billing('2026-02-28', '2026-01-31'), { expiresAt: '2026-02-28', monthly: true, anchorDay: 31 });
    assert.deepEqual(billing('2028-02-29', '2028-01-31'), { expiresAt: '2028-02-29', monthly: true, anchorDay: 31 });
    assert.deepEqual(billing('2026-04-30', '2026-03-31'), { expiresAt: '2026-04-30', monthly: true, anchorDay: 31 });
    assert.deepEqual(billing('2026-11-21T04:23:24+00:00', '2026-09-21T04:23:24+00:00'), { expiresAt: '2026-11-21' });
    assert.deepEqual(billing('2026-11-03', '2025-11-03'), { expiresAt: '2026-11-03' });

    const shortFeb = billing('2026-02-28', '2026-01-31');
    const mar30 = policy.subscriptionInfo({}, { ...shortFeb,
      status: { plan: 'plus', state: 'ok', fetchedAt: '2026-03-30T04:00:00Z' } }, new Date(2026, 2, 30, 12).getTime());
    assert.equal(mar30.detailDate, '2026-03-31');
    assert.deepEqual(mar30.cardBadge, { text: '明日到期', level: 'urgent' });
    assert.equal(policy.subscriptionInfo({}, { ...shortFeb,
      status: { plan: 'plus', state: 'ok', fetchedAt: '2026-04-01T04:00:00Z' } }, new Date(2026, 3, 1, 12).getTime()).detailDate, '2026-04-30');
    assert.equal(policy.subscriptionInfo({}, { ...shortFeb,
      status: { plan: 'plus', state: 'ok', fetchedAt: '2026-05-01T04:00:00Z' } }, new Date(2026, 4, 1, 12).getTime()).detailDate, '2026-05-31');

    const leapFeb = billing('2028-02-29', '2028-01-31');
    const leapMar30 = policy.subscriptionInfo({}, { ...leapFeb,
      status: { plan: 'pro', state: 'ok', fetchedAt: '2028-03-30T04:00:00Z' } }, new Date(2028, 2, 30, 12).getTime());
    assert.equal(leapMar30.detailDate, '2028-03-31');
    assert.deepEqual(leapMar30.cardBadge, { text: '明日到期', level: 'urgent' });

    const rolledToday = policy.subscriptionInfo({}, { expiresAt: '2026-11-03', monthly: true, anchorDay: 3,
      status: { plan: 'plus', state: 'ok', fetchedAt: '2026-12-03T13:20:20.517Z' } }, refNow);
    assert.equal(rolledToday.detailDate, '2026-12-03');
    assert.equal(rolledToday.defaultExpiresAt, '2026-12-03');
    assert.deepEqual(rolledToday.cardBadge, { text: '今日到期', level: 'urgent' });

    const nextDayUnrenewed = policy.subscriptionInfo({}, { expiresAt: '2026-11-03', monthly: true, anchorDay: 3,
      status: { plan: 'plus', state: 'error', fetchedAt: '2026-12-03T13:20:20.517Z' } }, new Date(2026, 11, 4, 12).getTime());
    assert.equal(nextDayUnrenewed.detailDate, '2026-12-03');
    assert.deepEqual(nextDayUnrenewed.cardBadge, { text: '已到期', level: 'expired' });

    const nextDayRenewed = policy.subscriptionInfo({}, { expiresAt: '2026-11-03', monthly: true, anchorDay: 3,
      status: { plan: 'plus', state: 'ok', fetchedAt: '2026-12-04T02:00:00Z' } }, new Date(2026, 11, 4, 12).getTime());
    assert.equal(nextDayRenewed.detailDate, '2027-01-03');
    assert.equal(nextDayRenewed.cardBadge, undefined);
    assert.deepEqual(nextDayRenewed.detailTag, { text: '剩 30 天', level: 'normal' });

    // Same-day until across id_token and access_token preserves whichever token carries subscriptionStart.
    const dualBilling = (idAuth, accessAuth) => codexAgent.subscriptionBilling(Buffer.from(JSON.stringify({tokens:{
      refresh_token:'r', id_token:jwt({sub:'u','https://api.openai.com/auth':idAuth}),
      access_token:jwt({sub:'u','https://api.openai.com/auth':accessAuth}),
    }})));
    assert.deepEqual(dualBilling(
      { chatgpt_subscription_active_until: '2026-11-03' },
      { chatgpt_subscription_active_start: '2026-10-03', chatgpt_subscription_active_until: '2026-11-03' },
    ), { expiresAt: '2026-11-03', monthly: true, anchorDay: 3 });

    // Free plan accounts suppress all subscription expiry badges and detail rows (including before first quota refresh).
    assert.deepEqual(billing('2026-11-21T04:23:24+00:00', '2026-09-21T04:23:24+00:00', 'free'), { plan: 'free' });
    assert.deepEqual(policy.subscriptionInfo({ subscription: { mode: 'date', expiresAt: '2026-12-05' } },
      { plan: 'free', status: { available: true, state: 'unverified' } }, new Date(2026, 11, 4, 12).getTime()), { mode: 'free', free: true });
    assert.deepEqual(policy.subscriptionInfo({},
      { plan: 'free', status: { plan: 'plus', state: 'ok', planUnconfirmed: true } }, new Date(2026, 11, 4, 12).getTime()), { mode: 'free', free: true });
    assert.equal(policy.subscriptionInfo({ subscription: { mode: 'date', expiresAt: '2026-12-20' } },
      { plan: 'free', status: { plan: 'plus', state: 'ok', fetchedAt: '2026-12-04T02:00:00Z' } }, new Date(2026, 11, 4, 12).getTime()).detailDate, '2026-12-20');
    const downgradedFree = policy.subscriptionInfo({ subscription: { mode: 'date', expiresAt: '2026-12-03' } },
      { expiresAt: '2026-11-03', monthly: true, anchorDay: 3,
        status: { plan: 'free', state: 'ok', fetchedAt: '2026-12-04T02:00:00Z', paidAt: '2026-12-03T13:20:20.517Z' } }, new Date(2026, 11, 4, 12).getTime());
    assert.deepEqual(downgradedFree, { mode: 'free', free: true });

    // Non-free unrecognized plan retains prior paidAt cutoff without advancing further.
    const unrecognizedPlan = policy.subscriptionInfo({}, { expiresAt: '2026-11-03', monthly: true, anchorDay: 3,
      status: { plan: 'unlisted_future_tier', state: 'ok', fetchedAt: '2026-12-05T02:00:00Z', paidAt: '2026-12-03T13:20:20.517Z' } }, new Date(2026, 11, 5, 12).getTime());
    assert.equal(unrecognizedPlan.detailDate, '2026-12-03');
    assert.equal(policy.subscriptionInfo({}, { expiresAt: '2026-11-03', monthly: true, anchorDay: 3,
      status: { plan: 'unlisted_future_tier', state: 'ok', fetchedAt: '2026-12-05T02:00:00Z' } }, new Date(2026, 11, 5, 12).getTime()).detailDate, '2026-11-03');

    process.env.TZ = 'America/Los_Angeles';
    const suggestion = savedAt => policy.subscriptionInfo({savedAt}, undefined, new Date(2026,2,15,12).getTime()).defaultExpiresAt;
    assert.equal(suggestion('2026-06-01'), '2026-07-01');
    assert.equal(suggestion('2026-06-01T00:00:00Z'), '2026-06-30');
    assert.equal(suggestion('2026-02-31'), '2026-04-15');
  } finally {
    if (previousZone === undefined) delete process.env.TZ; else process.env.TZ = previousZone;
  }
});

test('Antigravity ranks named plans above unknown and keeps the Starter group key', () => {
  const plans = ['Google AI Ultra 20×', 'Google AI Ultra 5×', 'Google AI Ultra', 'Google AI Pro',
    'Google AI Plus', 'Antigravity Starter Quota', 'Enterprise', 'unknown'];
  const info = plans.map(plan => policy.planInfo({ plan }, 'agy'));
  for (let i = 1; i < info.length; i++) {
    assert.ok(policy.defaultPlanRank(info[i-1], 'agy') < policy.defaultPlanRank(info[i], 'agy'));
  }
  assert.deepEqual(info[5], { key:'antigravity starter quota', label:'Starter', tier:'' });
  assert.equal(info[4].label, 'Plus');
  assert.equal(policy.isFreePlan({ plan:plans[5] }, 'agy'), true);
  assert.equal(policy.isFreePlan({ plan:plans[4] }, 'agy'), false);
});

test('errorLabel derives four-character categories without misclassifying unknown fallback guidance', () => {
  assert.equal(policy.errorLabel({ state: 'ok', extra: '网络连接异常' }), '');
  for (const [extra, expected] of [
    ['网络连接或官方服务响应异常，无需重新登录，请检查网络或代理后点击刷新重试', '网络异常'],
    ['无法连接 Antigravity 额度服务，请检查网络后重试', '网络异常'],
    ['Antigravity 额度查询超时，请稍后重试', '网络异常'],
    ['官方接口请求过于频繁（429），无需重新登录', '接口限流'],
    ['Antigravity 暂时限制了额度查询，请稍后重试', '接口限流'],
    ['Antigravity 额度服务暂不可用，请稍后重试', '服务暂忙'],
    ['官方服务暂不可用（HTTP 503），无需重新登录，请稍后刷新重试', '服务暂忙'],
    ['官方返回访问受限（403），已暂停自动刷新；请在官方客户端确认状态或申诉，恢复后手动刷新', '访问受限'],
    ['账号暂无可用订阅或工作区受限，请在网页端确认订阅状态或重新登录', '订阅受限'],
    ['账号暂无可用订阅或工作区受限，已暂停自动刷新；请在网页端确认恢复后在详情中单独刷新或重新登录', '订阅受限'],
    ['Codex 凭据与登记身份或工作区冲突，已保留原凭据', '身份冲突'],
    ['额度查询未完成（RPC -32603），多为网络或服务瞬断，请稍后刷新重试', '查询失败'],
    [undefined, '查询失败'],
  ]) {
    assert.equal(policy.errorLabel({ state: 'error', extra }), expected, String(extra));
  }
  assert.equal(policy.isAccessRestricted({ state: 'error', accessRestricted: true }), true);
  assert.equal(policy.errorLabel({ state: 'error', accessRestricted: true, extra: '网络连接异常（尚未确认限制解除）' }, 'agy'), '访问受限');
  assert.equal(policy.errorLabel({ state: 'error', accessRestricted: true, extra: '网络连接异常（尚未确认限制解除）' }, 'codex'), '订阅受限');
  assert.equal(policy.isAccessRestricted({ state: 'error', extra: '官方返回访问受限（403）' }), true);
  assert.equal(policy.isAccessRestricted({ state: 'error', extra: '账号暂无可用订阅或工作区受限' }), true);
  assert.equal(policy.isAccessRestricted({ state: 'error', extra: '官方接口请求过于频繁（429）' }), false);
  assert.equal(policy.unverifiedLabel({ state: 'unverified', extra: '含续期字样的其他文本' }), '');
  assert.equal(policy.unverifiedLabel({ state: 'unverified', unverifiedReason: 'client-renewal' }), '待客户端续期');
  assert.equal(policy.unverifiedLabel({ state: 'unverified', unverifiedReason: 'sources-unknown' }), '来源待确认');
  assert.equal(policy.unverifiedLabel({ state: 'unverified', unverifiedReason: 'pending-apply' }), '待应用新凭据');
});

test('AccountRefreshQueue dispatches the first job and detail jobs immediately while staggering consecutive batch jobs', async () => {
  const AccountRefreshQueue = require('../renderer/refresh-queue.js');
  const starts = [];
  const queue = new AccountRefreshQueue({
    concurrency: 3,
    staggerMs: job => (job.automatic ? 90 : 40),
    run: async payload => {
      starts.push({ key: payload.profile, at: Date.now() });
      await new Promise(resolve => setTimeout(resolve, 15));
      return { state: 'ok' };
    },
  });
  const t0 = Date.now();
  const p1 = queue.request('k1', { id: 'codex', profile: 'A', source: 'manual' }, { force: true, automatic: false });
  const p2 = queue.request('k2', { id: 'codex', profile: 'B', source: 'manual' }, { force: true, automatic: false });
  const p3 = queue.request('k3', { id: 'codex', profile: 'C', source: 'detail' }, { force: true, priority: 4, automatic: false });
  await Promise.all([p1, p2, p3]);
  const byKey = Object.fromEntries(starts.map(s => [s.key, s.at - t0]));
  assert.ok(byKey.C < 25, `detail refresh should bypass stagger (${byKey.C}ms)`);
  assert.ok(byKey.A < 25, `first batch dispatch should start immediately (${byKey.A}ms)`);
  assert.ok(byKey.B >= 32, `second batch dispatch should stagger by ~40ms (${byKey.B}ms)`);

  // Local cache reuse rolls back stagger, while drained automatic jobs keep spacing without blocking manual requests.
  const events = [];
  const q2 = new AccountRefreshQueue({
    concurrency: 3,
    staggerMs: job => (job.automatic ? 120 : 30),
    run: async payload => {
      events.push({ key: payload.profile, at: Date.now() });
      return payload.cached ? { state: 'ok', reusedCache: true } : { state: 'ok' };
    },
  });
  const base = Date.now();
  await Promise.all([
    q2.request('c1', { id: 'codex', profile: 'Cached', cached: true, source: 'automatic' }, { automatic: true }),
    q2.request('c2', { id: 'codex', profile: 'Auto1', source: 'automatic' }, { automatic: true }),
  ]);
  assert.ok(events[1].at - base < 30, 'Cache-hit job must release stagger immediately for the next real query');
  await q2.request('c3', { id: 'codex', profile: 'ManualFast', source: 'manual' }, { force: true, automatic: false });
  assert.ok(events[2].at - events[1].at < 40, 'Manual request must not wait behind a long automatic stagger window');
  await q2.request('c4', { id: 'codex', profile: 'Auto2', source: 'automatic' }, { automatic: true });
  assert.ok(events[3].at - events[1].at >= 100, 'Automatic job after queue drain still respects the automatic stagger gap');
});

test('Claude API entries share the API (__relay__) plan group and sort by name without falling into unknown plan', () => {
  const relayStatus = { state: 'ok', relay: { baseUrl: 'https://api.deepseek.com/anthropic' } };
  const modeOnlyStatus = { state: 'unverified', authMode: 'ags_relay' };
  for (const status of [relayStatus, modeOnlyStatus]) {
    assert.deepEqual(policy.planInfo(status, 'claude'), { key: '__relay__', label: 'API', tier: '' });
  }
  assert.equal(policy.defaultPlanRank(policy.planInfo(relayStatus, 'claude'), 'claude'),
    policy.defaultPlanRank(policy.planInfo(relayStatus, 'codex'), 'codex'));
  const items = [
    { name: '智谱 GLM', status: relayStatus },
    { name: 'Anthropic 官方', status: modeOnlyStatus },
    { name: 'DeepSeek', status: relayStatus },
  ];
  assert.deepEqual(items.sort((a, b) => policy.compare(a, b, now, 'claude')).map(x => x.name),
    ['智谱 GLM', 'Anthropic 官方', 'DeepSeek'].sort((a, b) => a.localeCompare(b, 'zh-CN')));
});
