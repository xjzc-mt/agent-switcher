/* Shared refresh-token and short-lived token parser for UI count and main-process import. */
(function () {
  const TOKEN_BODY = '[A-Za-z0-9._~+/]+(?:-(?:-(?!-))?[A-Za-z0-9._~+/]+)*={0,2}';
  const TOKEN_CORE = `(?:rt(?:_|[.-][A-Za-z0-9]+[._-])${TOKEN_BODY}|1\\/\\/${TOKEN_BODY})`;
  const RT_EXACT = new RegExp(`^${TOKEN_CORE}$`);
  const RT_ANY = new RegExp(`(?<![A-Za-z0-9._~+/]|(?<=[A-Za-z0-9._~+/])-)${TOKEN_CORE}(?![A-Za-z0-9._~+/=@])`);
  const RT_GLOBAL = new RegExp(`(?<![A-Za-z0-9._~+/]|(?<=[A-Za-z0-9._~+/])-)(${TOKEN_CORE})(?![A-Za-z0-9._~+/=@])`, 'g');
  const EMAIL_EXACT = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
  const EMAIL_IN_TEXT = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
  const RESERVED_KEY = /^(?:export\s+)?(?:[A-Z0-9_]*REFRESH[_-]?TOKENS?|[A-Z0-9_]*_RT|refresh[_-]?tokens?|tokens?|auth|credentials?|data|accounts?|items?|list|records?|bearer)$/i;
  const NOISE_CELL = /^(?:\d{1,4}|\d{9,14}|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T\s][\d:.+-Z]+)?|[A-Z2-7]{16,64}=*|https?:\/\/\S+)$/i;
  const INVALID_HINT = '请输入有效的续期 Token（Codex 为 rt_ / rt.，Antigravity 为 1//）；短期访问令牌与网页 Cookie 无法导入。';

  const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
  const tokenPlatform = token => (token.startsWith('1//') ? 'agy' : 'codex');

  function isEncodedJsonPayload(text) {
    const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (!lines.length) return false;
    return lines.every(line => {
      const clean = line.replace(/^["']|["'],?$/g, '').trim();
      if (clean.startsWith('go-keyring-base64:')) return !clean.slice(18).includes('.');
      return /^(?:eyJ|ew|W3|Wy)[A-Za-z0-9+/=_-]{20,}$/.test(clean);
    });
  }

  function hasJwtEmail(jwt) {
    if (typeof jwt !== 'string' || jwt.split('.').length !== 3) return false;
    try {
      const b64 = jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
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

  function shortLivedTokenError(text) {
    if (typeof text !== 'string' || !text) return '';
    if (/(?<![A-Za-z0-9_])ya29\.[A-Za-z0-9._~+/=-]{12,}/.test(text)) {
      return '检测到 Google 短期 Access Token（ya29... 约 1 小时即失效），无法持久登录或切换账号；请粘贴 1// 开头的 refresh_token 或完整凭据 JSON。';
    }
    if (/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}\b/.test(text)) {
      return '检测到 API Key（sk-...），不支持订阅额度与多账号切换；请粘贴 OAuth 凭据 JSON 或 refresh_token。';
    }
    if (/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(text) || /["']?access[_-]?token["']?\s*[:=]/i.test(text)) {
      return '检测到短期 Access Token（无法持久保存或自动续期），请粘贴 refresh_token（Codex 为 rt_ / rt.，Antigravity 为 1//）或完整凭据 JSON。';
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

  function cleanJsonText(text) {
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
        out += '\n'; continue;
      }
      if (ch === '/' && text[i + 1] === '*') {
        const end = text.indexOf('*/', i + 2);
        if (end < 0) return null;
        i = end + 1; out += ' '; continue;
      }
      if (ch === ',') {
        let j = i + 1;
        while (j < text.length && /\s/.test(text[j])) j++;
        if (text[j] === '}' || text[j] === ']') continue;
      }
      out += ch;
    }
    return out;
  }

  function parseJsonValues(text) {
    const cleaned = cleanJsonText(text);
    if (!cleaned) return null;
    try { return [JSON.parse(cleaned)]; } catch {}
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
      try { items.push(JSON.parse(cleaned.slice(start, i))); } catch { return null; }
      skip();
    }
    return items.length ? items : null;
  }

  function objectMeta(obj, inheritedLabel) {
    let custom, email;
    for (const key of ['name', 'label', 'nickname', 'displayName', 'display_name', 'profile', 'profileName']) {
      if (typeof obj[key] === 'string' && obj[key].trim()) { custom = obj[key].trim(); break; }
    }
    for (const key of ['email', 'id_token_email', 'idTokenEmail']) {
      if (typeof obj[key] === 'string' && EMAIL_EXACT.test(obj[key].trim())) { email = obj[key].trim(); break; }
    }
    if (!email && inheritedLabel && EMAIL_EXACT.test(inheritedLabel)) {
      email = inheritedLabel;
      inheritedLabel = undefined;
    }
    const label = custom || inheritedLabel || (email ? email.split('@')[0] : undefined);
    return { label, email, fromEmail: Boolean(!custom && !inheritedLabel && email) };
  }

  function inspectJsonValues(values) {
    const tokens = [], errors = [];
    let hasFull = false, idx = 0;
    const visit = (node, inheritedLabel) => {
      if (hasFull || node == null) return;
      if (typeof node === 'string') {
        const s = node.trim();
        if (!s) return;
        idx++;
        const email = inheritedLabel && EMAIL_EXACT.test(inheritedLabel) ? inheritedLabel : undefined;
        const label = email ? email.split('@')[0] : inheritedLabel;
        if (RT_EXACT.test(s)) tokens.push({ label, ...(email ? { email, fromEmail: true } : {}), token: s, platform: tokenPlatform(s), sourceIndex: idx });
        else {
          const err = shortLivedTokenError(s);
          if (err) errors.push({ sourceIndex: idx, error: err });
        }
        return;
      }
      if (Array.isArray(node)) { node.forEach(child => visit(child)); return; }
      if (!isObj(node)) return;
      if (typeof node.OPENAI_API_KEY === 'string' && node.OPENAI_API_KEY.trim()) { hasFull = true; return; }
      const nested = isObj(node.tokens) ? node.tokens : isObj(node.token) ? node.token : null;
      const src = nested || node;
      const access = src.access_token ?? src.accessToken;
      const refresh = src.refresh_token ?? src.refreshToken;
      if (typeof access === 'string' && access.trim() && typeof refresh === 'string' && refresh.trim()) { hasFull = true; return; }
      if (typeof refresh === 'string' && refresh.trim().startsWith('1//') && hasAgyIdentity(node, src)) { hasFull = true; return; }
      if (typeof refresh === 'string' && refresh.trim()) {
        idx++;
        const rt = refresh.trim(), meta = objectMeta(node, inheritedLabel);
        if (RT_EXACT.test(rt)) {
          tokens.push({ label: meta.label, ...(meta.email ? { email: meta.email, fromEmail: meta.fromEmail } : {}), token: rt, platform: tokenPlatform(rt), sourceIndex: idx });
        } else errors.push({ sourceIndex: idx, error: shortLivedTokenError(rt) || INVALID_HINT });
        return;
      }
      if (typeof access === 'string' && access.trim()) {
        idx++;
        errors.push({ sourceIndex: idx, error: shortLivedTokenError(access) || shortLivedTokenError('access_token:') });
        return;
      }
      for (const [k, v] of Object.entries(node)) {
        const keyLabel = RESERVED_KEY.test(k) ? inheritedLabel : k.trim() || inheritedLabel;
        if (typeof v === 'string') {
          const s = v.trim();
          if (RT_EXACT.test(s)) {
            idx++;
            const email = keyLabel && EMAIL_EXACT.test(keyLabel) ? keyLabel : undefined;
            const label = email ? email.split('@')[0] : keyLabel;
            tokens.push({ label, ...(email ? { email, fromEmail: true } : {}), token: s, platform: tokenPlatform(s), sourceIndex: idx });
          }
        } else if (Array.isArray(v) || isObj(v)) {
          visit(v, keyLabel);
        }
      }
    };
    values.forEach(v => visit(v));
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

  function normalizeLineDelimiters(line) {
    return line
      .replace(/-{3,}|\u2014+/g, '\t')
      .replace(/-{2}(?=\s*(?:["'`]*(?:1\/\/|rt(?:_|[.-][A-Za-z0-9]+[._-]))|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}))/g, '\t')
      .replace(/(?<=@[A-Za-z0-9.-]+\.[A-Za-z]{2,})-{2}/g, '\t');
  }

  function parseRefreshTokenInput(raw) {
    if (typeof raw !== 'string') return null;
    const text = stripCodeFences(raw);
    if (!text || isEncodedJsonPayload(text)) return null;
    if (text[0] === '{' || text[0] === '[') {
      const values = parseJsonValues(text);
      if (values) return inspectJsonValues(values);
    }
    if (/["']?access[_-]?token["']?\s*:/i.test(text) && /["']?refresh[_-]?token["']?\s*:/i.test(text)) return null;
    if (!RT_ANY.test(text) && !shortLivedTokenError(text)) return null;

    const tokens = [], errors = [];
    const lines = text.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx].trim();
      if (!line || /^(?:#|\/\/)/.test(line)) continue;
      if (/^[{\[\]}\s,;]*$/.test(line) || /^["']?[A-Za-z0-9_.-]+["']?\s*:\s*[{\[]\s*,?\s*$/.test(line)) continue;
      const cleanLine = line.replace(/\s+(?:#|\/\/).*$/, '').trim();
      const normalized = normalizeLineDelimiters(cleanLine);
      RT_GLOBAL.lastIndex = 0;
      const matches = [...normalized.matchAll(RT_GLOBAL)];
      if (!matches.length) {
        errors.push({ sourceIndex: idx + 1, error: shortLivedTokenError(cleanLine) || INVALID_HINT });
        continue;
      }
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
          errors.push({ sourceIndex: idx + 1, error: shortLivedTokenError(tail) || INVALID_HINT });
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
      if (tail) errors.push({ sourceIndex: idx + 1, error: shortLivedTokenError(tail) || INVALID_HINT });
    }
    return tokens.length || errors.length ? { tokens, errors } : null;
  }

  function countRefreshTokens(raw) {
    const parsed = parseRefreshTokenInput(raw);
    return parsed ? new Set(parsed.tokens.map(item => item.token)).size : 0;
  }

  const api = { parseRefreshTokenInput, countRefreshTokens, shortLivedTokenError, INVALID_HINT };
  if (typeof window !== 'undefined') window.TokenImport = api;
  if (typeof module !== 'undefined') module.exports = api;
})();
