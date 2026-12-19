import { BaseAgent } from '../agents/base';
import { useAccount } from '../accounts';
export async function runUse(agent: BaseAgent, name: string, options: { restoreConfig?: boolean; saveUnmanaged?: boolean; allowFileMigration?: boolean; allowRestricted?: boolean } = {}): Promise<void> {
  const result = await useAccount(agent, name, options);
  console.log(`✔ 已切换 ${agent.label} / ${name}`);
  [...(result.notes || []), ...result.warnings].forEach(message => console.log(message));
}
