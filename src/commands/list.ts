import { BaseAgent } from '../agents/base';
import { readRelay, relayStatus, relaySummary } from '../codex-relay';
import { scanRelayUsage } from '../codex-relay-usage';
import { scanClaudeRelayUsage } from '../claude-relay-usage';
import { listProfiles, profileDir, readProfileMeta } from '../store';
import { activeProfile } from '../accounts';

export async function runList(agents: BaseAgent[], filterAgentId?: string): Promise<void> {
  const chalk = (await import('chalk')).default;

  const targets = filterAgentId
    ? agents.filter((a) => a.id === filterAgentId)
    : agents;

  if (filterAgentId && targets.length === 0) {
    console.error(chalk.red(`✖  Unknown agent: "${filterAgentId}"`));
    process.exit(1);
  }

  let anyProfiles = false;

  for (const agent of targets) {
    const profiles = listProfiles(agent.id, { includeInvalid: true });
    const active = activeProfile(agent);

    console.log(chalk.bold.cyan(`\n${agent.label}  `) + chalk.dim(`(${agent.id})`));

    if (profiles.length === 0) {
      console.log(chalk.dim('  (no profiles saved)'));
      continue;
    }

    anyProfiles = true;
    let scan: ReturnType<typeof scanRelayUsage> | undefined;
    for (const p of profiles) {
      let detail = '';
      let brokenReason: string | undefined;
      try {
        const dir = profileDir(agent.id, p);
        const files = agent.readCredentials(dir);
        if (!agent.identity(dir, files)) brokenReason = '凭据不可用';
        const auth = (agent.id === 'codex' || agent.id === 'claude') && readRelay(files['auth.json']);
        if (auth) {
          const scanner = scan ??= (agent.id === 'claude' ? scanClaudeRelayUsage(agent.homeDir) : scanRelayUsage(agent.homeDir));
          const { relay } = relayStatus(auth, scanner, readProfileMeta(agent.id, p).relayProbe, undefined, agent.id === 'claude' ? 'anthropic' : 'openai');
          detail = ` [API] ${relay.host} · ${relaySummary(relay)}`;
        }
      } catch (error) {
        brokenReason = (error as Error).message || '凭据读取失败';
      }
      if (brokenReason) {
        console.log(`  ${chalk.red('✖ ')}${p} ${chalk.yellow(`(${brokenReason})`)}`);
        continue;
      }
      const isActive = p === active;
      const marker = isActive ? chalk.green('● ') : chalk.dim('○ ');
      const name = isActive ? chalk.bold.green(p) : p;
      console.log(`  ${marker}${name}${detail}`);
    }
  }

  if (!anyProfiles) {
    console.log(chalk.dim('\nNo profiles saved yet. Run: ags save <agent> <name>'));
  }
}
