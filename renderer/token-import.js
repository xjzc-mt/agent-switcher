/* Shared refresh-token and short-lived token parser for UI count and main-process import. */
(function () {
  const B64U = '[A-Za-z0-9._~+/-]';
  const HAS_ALNUM = '(?=[A-Za-z0-9._~+/-]*[A-Za-z0-9])';
  const CODEX_OPAQUE_RT = 'rt-(?![a-z]+(?:-[a-z]+)*$)(?=[A-Za-z0-9._~+/-]*[A-Z0-9_])[A-Za-z0-9._~+/-]{20,}';
  const CODEX_CORE = `(?:rt_${HAS_ALNUM}${B64U}+|rt\\.[A-Za-z0-9]{1,8}\\.${HAS_ALNUM}${B64U}+|rt-\\d{1,4}-${HAS_ALNUM}${B64U}+|${CODEX_OPAQUE_RT})={0,2}`;
  const AGY_LEGACY = '1\\/(?!\\/)(?=[A-Za-z0-9_-]*[A-Za-z0-9])[A-Za-z0-9_-]{32,}={0,2}';
  const AGY_CORE = `(?:1\\/\\/${HAS_ALNUM}${B64U}+={0,2}|${AGY_LEGACY})`;
  const TOKEN_CORE = `(?:${CODEX_CORE}|${AGY_CORE})`;
  const TOKEN_START = `(?:1\\/\\/|${AGY_LEGACY}|rt_|rt\\.[A-Za-z0-9]{1,8}\\.|rt-\\d{1,4}-|${CODEX_OPAQUE_RT})`;
  const TOKEN_PREFIX = new RegExp(`^${TOKEN_START}`);
  const KNOWN_NEXT_TOKEN = `(?:${TOKEN_START}|ya29\\.[A-Za-z0-9._~+/=-]{12,}|sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}|(?:v1\\.)?eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.)`;
  const KNOWN_NEXT_PREFIX = new RegExp(`^${KNOWN_NEXT_TOKEN}`);
  const INNER_TOKEN_SPLIT = new RegExp(`(?:-{2,}|\\u2014+)(?=${KNOWN_NEXT_TOKEN})`);
  const RT_EXACT = new RegExp(`^${TOKEN_CORE}$`);
  const AGY_EXACT = new RegExp(`^${AGY_CORE}$`);
  const RT_GLOBAL = new RegExp(`(?<![A-Za-z0-9._~+/-])(${TOKEN_CORE})(?![A-Za-z0-9._~+/=@-])`, 'g');
  const DELIM_BEFORE = new RegExp(`-{2,3}(?=\\s*["'\`]*(?:${TOKEN_START}|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}|[^\\x00-\\x7F]))`, 'g');
  const EMAIL_EXACT = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
  const EMAIL_IN_TEXT = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
  const OPENCODE_AGY_RT = /^(1\/\/(?=[A-Za-z0-9._~+/-]*[A-Za-z0-9])[A-Za-z0-9._~+/-]+={0,2})\|[A-Za-z0-9._:-]*(?:\|[A-Za-z0-9._:-]*)?$/;
  const RESERVED_KEY = /^(?:export\s+)?(?:[A-Z0-9_]*REFRESH[_-]?TOKENS?|[A-Z0-9_]*_RT|rt|refresh[_-]?tokens?|tokens?|auth|credentials?|data|accounts?|profiles?|users?|items?|list|records?|entries|entry|remark|notes?|emails?|mail|username|name|label|nickname|id|bearer)$/i;
  const IGNORED_JSON_KEY = /^(?:metadata|meta|settings|config|configuration|stats|statistics|usage|history|logs|cookies|headers|cache|proto|constructor|prototype)$/i;
  const METADATA_STRING_KEY = /^(?:name|label|nickname|display[_-]?name|profile[_-]?name|remark|notes?|description|title|emails?|mail|username|id[_-]?token[_-]?email|account[_-]?id|login[_-]?owner[_-]?id|auth[_-]?mode|auth[_-]?method|type|platform|provider|agent|task[_-]?type|task[_-]?id|status|state|error[_-]?message|failure[_-]?reason|err[_-]?msg|scope|client[_-]?id|token[_-]?type|expiry|expiry[_-]?date|expires[_-]?at|expire[_-]?at|expired|last[_-]?refresh)$/i;
  const CREDENTIAL_CONTAINER_KEY = /^(?:tokens?|auth|auth[_-]?json|auth[_-]?data|credentials?|credentials?[_-]?json|oauth|oauth[_-]?token|oauth[_-]?creds|session|session[_-]?json|data|result|results|payload|response|export|accounts?|profiles?|users?|records?|entries|entry|items?|list)$/i;
  const NOISE_CELL = /^(?:\d{1,4}|\d{9,14}|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T\s][\d:.+-Z]+)?|[A-Z2-7]{16,64}=*|https?:\/\/\S+)$/i;
  const INVALID_HINT = '请输入有效的续期 Token（Codex 为 rt_ / rt. / rt-，Antigravity 为 1//）；短期访问令牌与网页 Cookie 无法导入。';
  const CONFLICT_HINT = '同一项包含冲突的凭据字段，请检查后重新导入';
  const DUPLICATE_KEY_HINT = '同一个 JSON 对象中出现重复字段，无法确定应使用哪份内容，请拆分为独立账号';
  const AMBIGUOUS_DASH_HINT = '此行在 Token 后含连续连字符「----」，无法区分属于 Token 载荷还是分列符；请为 Token 加上引号或改用 JSON 导入。';

  const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
  const unwrapJsonRt = s => (typeof s === 'string' ? s.trim().replace(OPENCODE_AGY_RT, '$1') : '');
  const tokenPlatform = token => (token.startsWith('1/') ? 'agy' : 'codex');

  function isStrictBase64Json(rawLine) {
    if (typeof rawLine !== 'string' || /[\r\n]/.test(rawLine)) return false;
    const clean = rawLine.replace(/^["']|["'],?$/g, '').trim();
    const hasPrefix = clean.startsWith('go-keyring-base64:');
    const payload = hasPrefix ? clean.slice(18).trim() : clean;
    if (payload.length < (hasPrefix ? 4 : 16) || payload.length % 4 === 1) return false;
    const isUrl = /[-_]/.test(payload);
    if (isUrl && /[+/]/.test(payload)) return false;
    if (!(isUrl ? /^[A-Za-z0-9_-]+={0,2}$/ : /^[A-Za-z0-9+/]+={0,2}$/).test(payload)) return false;
    if (payload.includes('=') && payload.length % 4 !== 0) return false;
    const stripped = payload.replace(/=+$/, '');
    const std = (isUrl ? stripped.replace(/-/g, '+').replace(/_/g, '/') : stripped) + '='.repeat((4 - (stripped.length % 4)) % 4);
    try {
      let bytes, roundTrip;
      if (typeof Buffer !== 'undefined') {
        bytes = Buffer.from(std, 'base64');
        roundTrip = bytes.toString(isUrl ? 'base64url' : 'base64').replace(/=+$/, '');
      } else {
        const bin = atob(std);
        bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
        const reenc = btoa(bin).replace(/=+$/, '');
        roundTrip = isUrl ? reenc.replace(/\+/g, '-').replace(/\//g, '_') : reenc;
      }
      if (roundTrip !== stripped) return false;
      const body = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '').trim();
      return (body.startsWith('{') && body.endsWith('}')) || (body.startsWith('[') && body.endsWith(']'));
    } catch { return false; }
  }

  function isEncodedJsonPayload(text) {
    if (typeof text !== 'string') return false;
    const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    return lines.length > 0 && lines.every(isStrictBase64Json);
  }

  const isEncodedContainerString = s => typeof s === 'string' && (/^[\s\uFEFF]*go-keyring-base64:/.test(s) || isStrictBase64Json(s));
  const isJsonContainerString = s => typeof s === 'string' && /^[\s\uFEFF]*(?:[\[{]|`{3,}|~{3,}|"[\s\\]*[\[{])/.test(s);
  const isSerializedContainer = s => isEncodedContainerString(s) || isJsonContainerString(s);
  const isContainerFieldName = k => CREDENTIAL_CONTAINER_KEY.test(k) || /oauth[_-]?token$/i.test(k);
  const unwrapDoubleEncodedString = s => {
    const trimmed = stripCodeFences(s);
    if (!trimmed.startsWith('"')) return trimmed;
    try { const inner = JSON.parse(trimmed); return typeof inner === 'string' ? inner : trimmed; } catch { return trimmed; }
  };

  function hasJwtEmail(jwt) {
    if (typeof jwt !== 'string' || !jwt) return false;
    const parts = (jwt.startsWith('v1.') ? jwt.slice(3) : jwt).split('.');
    if (parts.length !== 3) return false;
    try {
      const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const raw = typeof Buffer !== 'undefined' ? Buffer.from(b64, 'base64').toString('utf8')
        : new TextDecoder().decode(Uint8Array.from(atob(b64), c => c.charCodeAt(0)));
      const payload = JSON.parse(raw);
      return typeof payload?.email === 'string' && payload.email.includes('@');
    } catch { return false; }
  }

  function hasAgyIdentity(node, src) {
    for (const obj of [node, src]) {
      if (!isObj(obj)) continue;
      for (const k of ['email', 'id_token_email', 'idTokenEmail']) {
        if (typeof obj[k] === 'string' && EMAIL_EXACT.test(obj[k].trim())) return true;
      }
      if (hasJwtEmail(obj.id_token ?? obj.idToken)) return true;
    }
    return false;
  }

  function shortLivedTokenError(text, options) {
    if (typeof text !== 'string' || !text) return '';
    if (/(?<![A-Za-z0-9_])ya29\.[A-Za-z0-9._~+/=-]{12,}/.test(text)) {
      return '检测到 Google 短期 Access Token（ya29... 约 1 小时即失效），无法持久登录或切换账号；请粘贴 1// 开头的 refresh_token 或完整凭据 JSON。';
    }
    if (/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}\b/.test(text)) {
      return options?.relayTabVisible
        ? '检测到 API Key（sk-...），请切换到上方「API」标签页填写地址与密钥保存。'
        : '检测到 API Key（sk-...），不能用于导入或更新登录凭据；如需接入 API，请前往「Codex → + 添加 → API」。';
    }
    if (/\b(?:v1\.)?eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(text) || /["']?access[_-]?token["']?\s*[:=]/i.test(text)) {
      return '检测到短期 Access Token（无法持久保存或自动续期），请粘贴 refresh_token（Codex 为 rt_ / rt. / rt-，Antigravity 为 1//）或完整凭据 JSON。';
    }
    return '';
  }

  function stripCodeFences(input) {
    const trimmed = input.replace(/^\uFEFF/, '').trim();
    if (!/^(?:```|~~~)/.test(trimmed)) return trimmed;
    const lines = trimmed.split(/\r?\n/), out = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const open = line.match(/^(`{3,}|~{3,})[A-Za-z0-9_-]*\s*$/);
      if (!open) return trimmed;
      const start = ++i;
      while (i < lines.length && lines[i].trim() !== open[1]) i++;
      if (i === lines.length) return trimmed;
      out.push(lines.slice(start, i).join('\n'));
    }
    return out.length ? out.join('\n').trim() : trimmed;
  }

  function stripLeadingJsonComments(text) {
    let i = 0;
    while (i < text.length) {
      while (i < text.length && /\s/.test(text[i])) i++;
      if (text[i] === '/' && text[i + 1] === '/') {
        while (i < text.length && text[i] !== '\n') i++;
      } else if (text[i] === '/' && text[i + 1] === '*') {
        const end = text.indexOf('*/', i + 2);
        if (end < 0) return { unclosedComment: true, body: '' };
        i = end + 2;
      } else break;
    }
    return { unclosedComment: false, body: text.slice(i) };
  }

  function stripJsonComments(text) {
    let out = '', inStr = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        out += ch;
        if (ch === '\\') { if (i + 1 < text.length) out += text[++i]; }
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; out += ch; continue; }
      if (ch === '/' && text[i + 1] === '/') {
        while (i < text.length && text[i] !== '\n') i++;
        if (i < text.length) out += '\n';
        continue;
      }
      if (ch === '/' && text[i + 1] === '*') {
        const end = text.indexOf('*/', i + 2);
        if (end < 0) return null;
        i = end + 1; out += ' '; continue;
      }
      out += ch;
    }
    return inStr ? null : out;
  }

  function cleanJsonText(text) {
    const noComments = stripJsonComments(text);
    if (noComments === null) return null;
    let out = '', inStr = false;
    for (let i = 0; i < noComments.length; i++) {
      const ch = noComments[i];
      if (inStr) {
        out += ch;
        if (ch === '\\') { if (i + 1 < noComments.length) out += noComments[++i]; }
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; out += ch; continue; }
      if (ch === ',') {
        let j = i + 1;
        while (j < noComments.length && /\s/.test(noComments[j])) j++;
        if (noComments[j] === '}' || noComments[j] === ']') continue;
      }
      out += ch;
    }
    return out;
  }

  function jsonStringEnd(text, start) {
    for (let i = start + 1; i < text.length; i++) {
      if (text[i] === '\\') i++;
      else if (text[i] === '"') return i + 1;
    }
    return -1;
  }

  function hasDuplicateJsonKeys(text) {
    const stack = [];
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '{' || ch === '[') stack.push(ch === '{' ? new Set() : null);
      else if (ch === '}' || ch === ']') stack.pop();
      else if (ch === '"') {
        const end = jsonStringEnd(text, i);
        if (end < 0) return false;
        let next = end;
        while (next < text.length && /\s/.test(text[next])) next++;
        const keys = stack[stack.length - 1];
        if (keys && text[next] === ':') {
          const key = JSON.parse(text.slice(i, end));
          if (keys.has(key)) return true;
          keys.add(key);
        }
        i = end - 1;
      }
    }
    return false;
  }

  function parseJsonValues(text) {
    const cleaned = cleanJsonText(text);
    if (!cleaned) return null;
    try {
      const single = JSON.parse(cleaned);
      return hasDuplicateJsonKeys(cleaned) ? { duplicateError: DUPLICATE_KEY_HINT } : { values: [single] };
    } catch {}
    const items = [];
    let i = 0;
    const skip = () => { while (i < cleaned.length && /[\s,]/.test(cleaned[i])) i++; };
    skip();
    while (i < cleaned.length) {
      if (cleaned[i] !== '{' && cleaned[i] !== '[') return null;
      const start = i, stack = [];
      let inStr = false;
      for (; i < cleaned.length; i++) {
        const ch = cleaned[i];
        if (inStr) { if (ch === '\\') i++; else if (ch === '"') inStr = false; continue; }
        if (ch === '"') { inStr = true; continue; }
        if (ch === '{' || ch === '[') stack.push(ch);
        else if (ch === '}' || ch === ']') {
          if (stack.pop() !== (ch === '}' ? '{' : '[')) return null;
          if (!stack.length) { i++; break; }
        }
      }
      if (stack.length) return null;
      const slice = cleaned.slice(start, i);
      try { items.push(JSON.parse(slice)); } catch { return null; }
      if (hasDuplicateJsonKeys(slice)) return { duplicateError: DUPLICATE_KEY_HINT };
      skip();
    }
    return items.length ? { values: items } : null;
  }

  function objectMeta(obj, inheritedLabel) {
    let custom, email;
    for (const key of ['name', 'label', 'nickname', 'displayName', 'display_name', 'profile', 'profileName']) {
      if (typeof obj[key] === 'string' && obj[key].trim()) { custom = obj[key].trim(); break; }
    }
    if (!custom && typeof obj.remark === 'string' && isRemarkCell(obj.remark.trim())) {
      custom = obj.remark.trim();
    }
    for (const key of ['email', 'id_token_email', 'idTokenEmail']) {
      if (typeof obj[key] === 'string' && EMAIL_EXACT.test(obj[key].trim())) { email = obj[key].trim(); break; }
    }
    if (!email && inheritedLabel && EMAIL_EXACT.test(inheritedLabel)) {
      email = inheritedLabel;
      inheritedLabel = undefined;
    }
    const label = custom || inheritedLabel || (email ? email.split('@')[0] : undefined);
    return { label, email, custom: Boolean(custom), fromEmail: Boolean(!custom && !inheritedLabel && email) };
  }

  function readUniqueAlias(obj, keys) {
    if (!isObj(obj)) return { value: undefined };
    const present = keys.filter(k => Object.prototype.hasOwnProperty.call(obj, k) && obj[k] != null && obj[k] !== '');
    if (present.some(k => typeof obj[k] !== 'string')) return { error: '凭据字段类型不正确' };
    const vals = present.map(k => obj[k].trim()).filter(Boolean);
    if (new Set(vals).size > 1) return { error: CONFLICT_HINT };
    return { value: vals[0] };
  }

  const hasKnownTokenField = obj => isObj(obj) && ['access_token', 'accessToken', 'refresh_token', 'refreshToken', 'rt']
    .some(k => Object.prototype.hasOwnProperty.call(obj, k) && obj[k] != null && obj[k] !== '');

  function inspectJsonValues(values, internal = false, options) {
    const tokens = [], errors = [];
    let hasFull = false, duplicateError = '', idx = 0;
    const visit = (node, inheritedLabel) => {
      if (hasFull || duplicateError || node == null) return;
      if (typeof node === 'string') {
        const rawStr = node.trim();
        if (!rawStr) return;
        if (isEncodedContainerString(rawStr)) { hasFull = true; return; }
        if (isJsonContainerString(rawStr)) {
          const nestedParsed = parseJsonValues(unwrapDoubleEncodedString(rawStr));
          if (!nestedParsed) { hasFull = true; return; }
          if (nestedParsed.duplicateError) { duplicateError = nestedParsed.duplicateError; return; }
          nestedParsed.values.forEach(child => visit(child, inheritedLabel));
          return;
        }
        const s = unwrapJsonRt(rawStr);
        idx++;
        const email = inheritedLabel && EMAIL_EXACT.test(inheritedLabel) ? inheritedLabel : undefined;
        const label = email ? email.split('@')[0] : inheritedLabel;
        if (RT_EXACT.test(s)) tokens.push({ label, ...(email ? { email, fromEmail: true } : {}), token: s, platform: tokenPlatform(s), sourceIndex: idx });
        else {
          const err = shortLivedTokenError(rawStr, options);
          if (err) errors.push({ sourceIndex: idx, error: err });
        }
        return;
      }
      if (Array.isArray(node)) { node.forEach(child => visit(child)); return; }
      if (!isObj(node)) return;
      if (typeof node.OPENAI_API_KEY === 'string' && node.OPENAI_API_KEY.trim()) { hasFull = true; return; }
      const tokensObj = hasKnownTokenField(node.tokens) ? node.tokens : null;
      const tokenObj = hasKnownTokenField(node.token) ? node.token : null;
      if (tokensObj && tokenObj) {
        if (tokensObj.access_token || tokensObj.accessToken || tokenObj.access_token || tokenObj.accessToken) { hasFull = true; return; }
        idx++; errors.push({ sourceIndex: idx, error: CONFLICT_HINT }); return;
      }
      const nested = tokensObj || tokenObj || (isObj(node.tokens) ? node.tokens : isObj(node.token) ? node.token : null);
      if (!nested && (isEncodedContainerString(node.tokens) || isEncodedContainerString(node.token) ||
          isJsonContainerString(node.tokens) || isJsonContainerString(node.token))) {
        hasFull = true; return;
      }
      const src = nested || node;
      const accessField = readUniqueAlias(src, ['access_token', 'accessToken']);
      const outerAccessField = nested ? readUniqueAlias(node, ['access_token', 'accessToken']) : { value: undefined };
      const refreshField = readUniqueAlias(src, ['refresh_token', 'refreshToken', 'rt']);
      const outerRefreshField = nested ? readUniqueAlias(node, ['refresh_token', 'refreshToken', 'rt']) : { value: undefined };
      const scalarToken = !isObj(node.token) && typeof node.token === 'string' && !isSerializedContainer(node.token) && RT_EXACT.test(unwrapJsonRt(node.token))
        ? node.token.trim() : undefined;
      const aliasError = accessField.error || outerAccessField.error || refreshField.error || outerRefreshField.error ||
        (accessField.value && outerAccessField.value && accessField.value !== outerAccessField.value ? CONFLICT_HINT : '') ||
        (refreshField.value && outerRefreshField.value && refreshField.value !== outerRefreshField.value ? CONFLICT_HINT : '') ||
        (refreshField.value && scalarToken && unwrapJsonRt(refreshField.value) !== unwrapJsonRt(scalarToken) ? CONFLICT_HINT : '') ||
        (outerRefreshField.value && scalarToken && unwrapJsonRt(outerRefreshField.value) !== unwrapJsonRt(scalarToken) ? CONFLICT_HINT : '');
      const access = accessField.value ?? outerAccessField.value;
      const refresh = refreshField.value ?? outerRefreshField.value ?? scalarToken;
      if (aliasError) {
        if (access) { hasFull = true; return; }
        idx++;
        errors.push({ sourceIndex: idx, error: aliasError });
        return;
      }
      if (typeof access === 'string' && access && typeof refresh === 'string' && refresh) { hasFull = true; return; }
      if (typeof refresh === 'string' && AGY_EXACT.test(unwrapJsonRt(refresh)) && hasAgyIdentity(node, src)) { hasFull = true; return; }
      if (typeof refresh === 'string' && refresh) {
        if (isSerializedContainer(refresh)) { hasFull = true; return; }
        const rt = unwrapJsonRt(refresh), meta = objectMeta(node, inheritedLabel);
        for (const [ck, cv] of Object.entries(node)) {
          if (cv === nested || IGNORED_JSON_KEY.test(ck) || (typeof cv === 'string' && METADATA_STRING_KEY.test(ck))) continue;
          if (typeof cv === 'string' && !isSerializedContainer(cv)) {
            if (RT_EXACT.test(unwrapJsonRt(cv)) && unwrapJsonRt(cv) !== rt) {
              idx++; errors.push({ sourceIndex: idx, error: CONFLICT_HINT }); return;
            }
            continue;
          }
          if (typeof cv === 'string' && isJsonContainerString(cv) && !isEncodedContainerString(cv)) {
            const nestedParsed = parseJsonValues(unwrapDoubleEncodedString(cv));
            if (!nestedParsed) {
              if (isContainerFieldName(ck)) { hasFull = true; return; }
              continue;
            }
            if (nestedParsed.duplicateError) { duplicateError = nestedParsed.duplicateError; return; }
            const sub = inspectJsonValues(nestedParsed.values, true, options);
            if (sub.duplicateError) { duplicateError = sub.duplicateError; return; }
            if (sub.hasFull) { hasFull = true; return; }
            if (sub.errors.length || sub.tokens.some(t => t.token !== rt)) {
              idx++; errors.push({ sourceIndex: idx, error: CONFLICT_HINT }); return;
            }
            continue;
          }
          if (!(Array.isArray(cv) || isObj(cv) || (typeof cv === 'string' && isEncodedContainerString(cv)))) continue;
          const sub = inspectJsonValues([cv], true, options);
          if (sub.duplicateError) { duplicateError = sub.duplicateError; return; }
          if (sub.hasFull) { hasFull = true; return; }
          if (sub.errors.length || sub.tokens.some(t => t.token !== rt)) {
            idx++; errors.push({ sourceIndex: idx, error: CONFLICT_HINT }); return;
          }
        }
        idx++;
        if (RT_EXACT.test(rt)) {
          tokens.push({ label: meta.label, ...(meta.email ? { email: meta.email, fromEmail: meta.fromEmail } : {}), token: rt, platform: tokenPlatform(rt), sourceIndex: idx });
        } else errors.push({ sourceIndex: idx, error: shortLivedTokenError(refresh, options) || INVALID_HINT });
        return;
      }
      if (typeof access === 'string' && access) {
        idx++;
        errors.push({ sourceIndex: idx, error: shortLivedTokenError(access, options) || shortLivedTokenError('access_token:', options) });
        return;
      }
      const entries = Object.entries(node).filter(([k]) => !IGNORED_JSON_KEY.test(k));
      if (!nested && typeof node.token === 'string' && !entries.some(([, v]) => Array.isArray(v) || isObj(v) || isSerializedContainer(v))) {
        const err = shortLivedTokenError(node.token, options);
        if (err) { idx++; errors.push({ sourceIndex: idx, error: err }); return; }
      }
      const directRts = entries.filter(([k, v]) => !METADATA_STRING_KEY.test(k) && typeof v === 'string' && !isSerializedContainer(v) && RT_EXACT.test(unwrapJsonRt(v)));
      const singleAccountMeta = objectMeta(node, inheritedLabel);
      if (directRts.length > 1 && singleAccountMeta.email && new Set(directRts.map(([, v]) => unwrapJsonRt(v))).size > 1) {
        idx++;
        errors.push({ sourceIndex: idx, error: CONFLICT_HINT });
        return;
      }
      const nodeMeta = directRts.length === 1 ? singleAccountMeta : null;
      const useNodeMeta = Boolean(nodeMeta && (nodeMeta.email || nodeMeta.custom));
      const nextInherited = singleAccountMeta.custom ? singleAccountMeta.label : inheritedLabel;
      for (const [k, v] of entries) {
        if (typeof v === 'string' && METADATA_STRING_KEY.test(k)) continue;
        const keyLabel = RESERVED_KEY.test(k) ? nextInherited : k.trim() || nextInherited;
        if (typeof v === 'string') {
          const rawVal = v.trim();
          if (!rawVal) continue;
          if (isEncodedContainerString(rawVal)) { hasFull = true; return; }
          if (isJsonContainerString(rawVal)) {
            const nestedParsed = parseJsonValues(unwrapDoubleEncodedString(rawVal));
            if (!nestedParsed) {
              if (isContainerFieldName(k)) { hasFull = true; return; }
              continue;
            }
            if (nestedParsed.duplicateError) { duplicateError = nestedParsed.duplicateError; return; }
            nestedParsed.values.forEach(child => visit(child, keyLabel));
            if (hasFull || duplicateError) return;
            continue;
          }
          const s = unwrapJsonRt(rawVal);
          if (RT_EXACT.test(s)) {
            idx++;
            if (useNodeMeta) {
              tokens.push({ label: nodeMeta.label, ...(nodeMeta.email ? { email: nodeMeta.email, fromEmail: nodeMeta.fromEmail } : {}), token: s, platform: tokenPlatform(s), sourceIndex: idx });
            } else {
              const email = keyLabel && EMAIL_EXACT.test(keyLabel) ? keyLabel : undefined;
              const label = email ? email.split('@')[0] : keyLabel;
              tokens.push({ label, ...(email ? { email, fromEmail: true } : {}), token: s, platform: tokenPlatform(s), sourceIndex: idx });
            }
          }
        } else if (Array.isArray(v) || isObj(v)) {
          visit(v, keyLabel);
          if (hasFull || duplicateError) return;
        }
      }
    };
    values.forEach(v => visit(v));
    if (internal) return { tokens, errors, hasFull, duplicateError };
    if (duplicateError) return { tokens: [], errors: [{ sourceIndex: 1, error: duplicateError }] };
    if (hasFull || (!tokens.length && !errors.length)) return null;
    return { tokens, errors };
  }

  function splitCells(segment, splitWhitespace) {
    const pattern = splitWhitespace
      ? /(?:\t|[|｜;；,，]|(?<!https?):|：|=|\s+)/i
      : /(?:\t|[|｜;；,，]|(?<!https?):|：|=|\s+\/\s+|\s+-\s+)/i;
    return segment.split(pattern)
      .map(cell => cell.replace(/^[{\[\s"'`]+/, '').replace(/[\s"'`}\]]+$/, '').replace(/^-+|-+$/g, '').trim())
      .filter(Boolean);
  }

  function isRemarkCell(cell) {
    return Boolean(cell) && !RESERVED_KEY.test(cell) && !NOISE_CELL.test(cell) &&
      !RT_EXACT.test(cell) && !EMAIL_EXACT.test(cell) && !shortLivedTokenError(cell);
  }

  function replaceOutsideQuotes(line, pattern) {
    const quotes = [...line.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g)]
      .map(m => [m.index, m.index + m[0].length]);
    return line.replace(pattern, (m, ...rest) => {
      const idx = rest.at(-2);
      return quotes.some(([s, e]) => idx > s && idx < e) ? m : '\t';
    });
  }

  function normalizeLineDelimiters(line) {
    let out = replaceOutsideQuotes(line, /-{4,}|\u2014+/g);
    out = replaceOutsideQuotes(out, DELIM_BEFORE);
    return replaceOutsideQuotes(out, /(?<=@[A-Za-z0-9.-]+\.[A-Za-z]{2,})-{2,3}/g);
  }

  function stripSingleOuterQuote(s) {
    const trimmed = s.replace(/[,;；]+$/, '').trim();
    const m = trimmed.match(/^(['"`])([\s\S]+)\1$/);
    if (!m) return trimmed;
    const q = m[1], inner = m[2];
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '\\') i++;
      else if (inner[i] === q) return trimmed;
    }
    return inner.trim();
  }

  const isStandaloneValidRt = candidate => Boolean(candidate) && !INNER_TOKEN_SPLIT.test(candidate) && RT_EXACT.test(candidate);

  function hasAmbiguousFourDashAfterToken(line) {
    const quotes = [...line.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g)]
      .map(m => [m.index, m.index + m[0].length]);
    const inQuote = idx => quotes.some(([s, e]) => idx >= s && idx < e);
    for (const m of line.matchAll(/-{4,}/g)) {
      const start = m.index, end = start + m[0].length;
      if (inQuote(start)) continue;
      const leftChunk = (line.slice(0, start).replace(/={1,2}$/, '').split(/(?:\s|\t|[|｜;；,，]|(?<!https?):|：|=|\u2014+|-{4,})/).pop() || '').replace(/^["'`]+/, '');
      const rightChunk = (line.slice(end).split(/(?:\s|\t|[|｜;；,，]|\u2014+|-{4,})/, 1)[0] || '').replace(/["'`,;；}\]]+$/, '');
      if (!TOKEN_PREFIX.test(leftChunk) && !TOKEN_PREFIX.test(leftChunk + m[0] + rightChunk)) continue;
      if (!rightChunk) return true;
      if (inQuote(end) || EMAIL_EXACT.test(rightChunk) || KNOWN_NEXT_PREFIX.test(rightChunk) || /[^\x00-\x7F]/.test(rightChunk)) continue;
      return true;
    }
    return false;
  }

  const hasStructuralJsonLine = active =>
    active.some(l => /^[{}[\]]+\s*,?\s*$/.test(l) || /^["']?[A-Za-z0-9_.-]+["']?\s*:\s*[{\[]/.test(l) || /[{\[]\s*["'][A-Za-z0-9_.-]+["']\s*:/.test(l));

  function isPlainBracketRemarkList(text, body) {
    if (!/^\[[^\]"'{}\r\n]{1,32}\](?=\s+[^\s,\]])/.test(body)) return false;
    const active = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !/^(?:#|\/\/)/.test(l));
    return active.length > 0 && !hasStructuralJsonLine(active);
  }

  function isStructuredPaste(raw) {
    if (typeof raw !== 'string') return false;
    if (/^\s*(?:`{3,}|~{3,})/.test(raw)) return true;
    const text = stripCodeFences(raw);
    if (!text) return false;
    if (isEncodedJsonPayload(text)) return true;
    const lead = stripLeadingJsonComments(text);
    if (lead.unclosedComment || lead.body[0] === '{') return true;
    if (lead.body[0] === '[') return Boolean(parseJsonValues(text)) || !isPlainBracketRemarkList(text, lead.body);
    const active = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !/^(?:#|\/\/)/.test(l));
    return hasStructuralJsonLine(active);
  }

  function parseRefreshTokenInput(raw, options) {
    if (typeof raw !== 'string') return null;
    const text = stripCodeFences(raw);
    if (!text || isEncodedJsonPayload(text) || /^(?:`{3,}|~{3,})/.test(text)) return null;
    const lead = stripLeadingJsonComments(text);
    if (lead.unclosedComment) return null;
    if (lead.body[0] === '{' || lead.body[0] === '[') {
      const parsedJson = parseJsonValues(text);
      if (parsedJson) {
        if (parsedJson.duplicateError) return { tokens: [], errors: [{ sourceIndex: 1, error: parsedJson.duplicateError }] };
        return inspectJsonValues(parsedJson.values, false, options);
      }
      if (lead.body[0] === '{' || !isPlainBracketRemarkList(text, lead.body)) return null;
    }
    const activeLines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !/^(?:#|\/\/)/.test(l));
    if (hasStructuralJsonLine(activeLines)) return null;

    const tokens = [], errors = [];
    const lines = text.split(/\r?\n/);
    let sawCandidate = false;
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx].trim();
      if (!line || /^(?:#|\/\/)/.test(line)) continue;
      const cleanLine = line.replace(/\s+(?:#|\/\/).*$/, '').trim();
      const unquoted = stripSingleOuterQuote(cleanLine);
      if (isStandaloneValidRt(unquoted)) {
        sawCandidate = true;
        tokens.push({ label: undefined, token: unquoted, platform: tokenPlatform(unquoted), sourceIndex: idx + 1 });
        continue;
      }
      const emailPair = cleanLine.match(/^([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})(?:-{2,}|\u2014+)(\S+)$/);
      if (emailPair && isStandaloneValidRt(stripSingleOuterQuote(emailPair[2]))) {
        sawCandidate = true;
        const email = emailPair[1], pairToken = stripSingleOuterQuote(emailPair[2]);
        tokens.push({ label: email.split('@')[0], email, fromEmail: true, token: pairToken, platform: tokenPlatform(pairToken), sourceIndex: idx + 1 });
        continue;
      }
      const kvPair = cleanLine.match(/^(?:export\s+)?["']?([A-Za-z_][A-Za-z0-9_-]*)["']?\s*[:=：]\s*(\S+)$/);
      if (kvPair && isStandaloneValidRt(stripSingleOuterQuote(kvPair[2]))) {
        sawCandidate = true;
        const kvToken = stripSingleOuterQuote(kvPair[2]);
        tokens.push({ label: RESERVED_KEY.test(kvPair[1]) ? undefined : kvPair[1], token: kvToken, platform: tokenPlatform(kvToken), sourceIndex: idx + 1 });
        continue;
      }
      if (hasAmbiguousFourDashAfterToken(cleanLine)) {
        sawCandidate = true;
        errors.push({ sourceIndex: idx + 1, error: AMBIGUOUS_DASH_HINT });
        continue;
      }
      const normalized = normalizeLineDelimiters(cleanLine);
      RT_GLOBAL.lastIndex = 0;
      const matches = [...normalized.matchAll(RT_GLOBAL)];
      if (!matches.length) {
        const slErr = shortLivedTokenError(cleanLine, options);
        if (slErr) sawCandidate = true;
        errors.push({ sourceIndex: idx + 1, error: slErr || INVALID_HINT });
        continue;
      }
      sawCandidate = true;
      if (matches.length === 1) {
        const token = matches[0][1], platform = tokenPlatform(token);
        const before = normalized.slice(0, matches[0].index), after = normalized.slice(matches[0].index + token.length);
        if (EMAIL_IN_TEXT.test(before) || EMAIL_IN_TEXT.test(after)) {
          const beforeCells = splitCells(before, true), afterCells = splitCells(after, true);
          const emailIdx = beforeCells.findIndex(c => EMAIL_EXACT.test(c));
          const email = emailIdx >= 0 ? beforeCells[emailIdx] : afterCells.find(c => EMAIL_EXACT.test(c));
          if (email) {
            const remark = (emailIdx >= 0 ? beforeCells.slice(0, emailIdx) : beforeCells).find(isRemarkCell);
            tokens.push({ label: remark || email.split('@')[0], email, fromEmail: !remark, token, platform, sourceIndex: idx + 1 });
            continue;
          }
        }
        const remark = [...splitCells(before, false)].reverse().find(isRemarkCell);
        const afterTrim = after.replace(/^["'`]+/, '');
        if (/^[\t|｜]/.test(afterTrim)) {
          const afterRemark = !remark ? splitCells(afterTrim, false).find(isRemarkCell) : undefined;
          tokens.push({ label: remark || afterRemark, token, platform, sourceIndex: idx + 1 });
          continue;
        }
        tokens.push({ label: remark, token, platform, sourceIndex: idx + 1 });
        const tail = after.replace(/["'`,;；\s}\]]+/g, '');
        if (tail && !(platform === 'agy' && /^ya29\./.test(tail))) {
          errors.push({ sourceIndex: idx + 1, error: shortLivedTokenError(tail, options) || INVALID_HINT });
        }
        continue;
      }
      let prevEnd = 0;
      for (const m of matches) {
        const chunk = normalized.slice(prevEnd, m.index).split(/[\t,，;；|｜]/).pop() || '';
        const cells = splitCells(chunk, EMAIL_IN_TEXT.test(chunk));
        const email = cells.find(c => EMAIL_EXACT.test(c));
        const remark = (email ? cells.slice(0, cells.indexOf(email)) : [...cells].reverse()).find(isRemarkCell);
        const token = m[1];
        tokens.push({
          label: remark || (email ? email.split('@')[0] : undefined),
          ...(email ? { email, fromEmail: !remark } : {}),
          token, platform: tokenPlatform(token), sourceIndex: idx + 1,
        });
        prevEnd = m.index + token.length;
      }
      const tail = normalized.slice(prevEnd).replace(/["'`,;；\s}\]]+/g, '');
      if (tail) errors.push({ sourceIndex: idx + 1, error: shortLivedTokenError(tail, options) || INVALID_HINT });
    }
    if (!sawCandidate) return null;
    return tokens.length || errors.length ? { tokens, errors } : null;
  }

  function countRefreshTokens(raw, options) {
    const parsed = parseRefreshTokenInput(raw, options);
    return parsed ? new Set(parsed.tokens.map(item => item.token)).size : 0;
  }

  const api = { parseRefreshTokenInput, countRefreshTokens, shortLivedTokenError, isEncodedJsonPayload, isStructuredPaste, INVALID_HINT };
  if (typeof window !== 'undefined') window.TokenImport = api;
  if (typeof module !== 'undefined') module.exports = api;
})();
