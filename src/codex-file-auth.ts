import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'smol-toml';

function config(dir: string, file: string) {
  try { return parse(fs.readFileSync(path.join(dir, file), 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

/** Local Codex startup layers. The isolated app-server has its own home
 * and file override; system requirements and managed defaults still apply. */
export function codexFileIssue(home: string, isolated = false,
  system = process.platform === 'win32' ? path.join(process.env.ProgramData || 'C:\\ProgramData', 'OpenAI', 'Codex') : '/etc/codex'): string | undefined {
  // Key overrides are shown in relay details. Federated/token logins require a different auth backend.
  if (!isolated && (process.env.OPENAI_FEDERATION_RULE_ID !== undefined || process.env.OPENAI_IDENTITY_TOKEN_FILE !== undefined ||
      process.env.CODEX_ACCESS_TOKEN?.trim())) {
    return 'Codex 检测到环境变量认证，无法用本地文件确认或切换当前账号';
  }
  try {
    const systemRequirements = config(system, 'requirements.toml');
    const requirements = { ...config(home, 'requirements.toml'), ...systemRequirements };
    const base = { ...config(system, 'config.toml'), ...(isolated ? {} : config(home, 'config.toml')) };
    const name = base.profile;
    let profile = {};
    if (name && !isolated) {
      if (typeof name !== 'string' || !/^[\p{L}\p{N}_.-]+$/u.test(name)) return '无法识别 Codex 配置档案名称，请核对登录配置';
      const legacy = base.profiles;
      if (legacy && typeof legacy === 'object' && !Array.isArray(legacy) && name in legacy) {
        const layer = (legacy as Record<string, unknown>)[name];
        if (layer && typeof layer === 'object') profile = layer;
      }
      profile = { ...profile, ...config(home, name + '.config.toml') };
    }
    const settings: Record<string, unknown> = { ...base, ...profile,
      ...(isolated ? { cli_auth_credentials_store: 'file' } : {}), ...config(home, 'managed_config.toml'), ...config(system, 'managed_config.toml') };
    if (requirements.allowed_login_methods !== undefined || requirements.allowed_chatgpt_workspaces !== undefined ||
        settings.forced_login_method !== undefined || settings.forced_chatgpt_workspace_id !== undefined) {
      return 'Codex 配置限制了登录方式或工作区，请在官方客户端管理账号';
    }
    const service = requirements.chatgpt_base_url ?? settings.chatgpt_base_url;
    if (service !== undefined && service !== 'https://chatgpt.com/backend-api' && service !== 'https://chatgpt.com/backend-api/') {
      return 'Codex 使用自定义 ChatGPT 服务，AGS 无法核实该登录';
    }
    if (settings.model_provider && settings.model_provider !== 'openai') {
      const providers = settings.model_providers as Record<string, { base_url?: string }> | undefined;
      if (typeof settings.model_provider !== 'string' || !providers?.[settings.model_provider]?.base_url) {
        return 'Codex 缺少当前模型服务定义或接口地址，请检查 config.toml';
      }
      if (isolated || settings.model_provider !== config(home, 'config.toml').model_provider) {
        return '当前模型服务由配置档案或管理策略指定，请先核对 Codex 配置';
      }
    }
    const store = requirements.cli_auth_credentials_store ?? settings.cli_auth_credentials_store ?? 'file';
    if (store !== 'file') return 'Codex 当前未使用可确认的文件凭据存储，请在官方客户端管理当前登录';
  } catch { return '无法读取 Codex 登录配置，请检查 TOML 文件和读取权限后重试'; }
}
