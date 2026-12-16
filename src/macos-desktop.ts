import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { processProbeError } from './diagnostics';

const run = promisify(execFile);
const appReference = (name: string) => name === 'Codex' ? 'application id "com.openai.codex"' : `application ${JSON.stringify(name)}`;

async function isRunning(name: string): Promise<boolean> {
  const { stdout } = await run('osascript', ['-e', `${appReference(name)} is running`], { timeout: 2000 });
  const result = stdout.trim();
  if (result !== 'true' && result !== 'false') throw new Error('无效的客户端状态');
  return result === 'true';
}

export async function macDesktopRunning(name: string, failClosed = false): Promise<boolean> {
  try { return await isRunning(name); }
  catch (error) {
    const missing = /-1728|-10814|can['’]t get application|unable to find application/i.test(String((error as Error)?.message || ''));
    if (failClosed && !missing) throw processProbeError(error, `无法检测 ${name} 桌面状态，请手动退出该客户端后重试`,
      `检测 ${name} 桌面状态超时，请稍后重试`);
    return false;
  }
}

// comm contains the executable path without arguments, so a CLI argument can't match a bundle.
async function executablePaths() {
  const { stdout } = await run('/bin/ps', ['-xww', '-o', 'comm='], { timeout: 400 });
  return stdout;
}

export async function drainMacCodexChildren(probe = executablePaths, wait: (ms: number) => Promise<void> = delay) {
  for (let attempt = 0; attempt < 16; attempt++) {
    const started = performance.now();
    let paths: string;
    try { paths = await probe(); }
    catch { return; }
    if (!/\/(?:ChatGPT|Codex)\.app\/(?:.*\/)?codex[ \t]*$/m.test(paths)) {
      await wait(250);
      return;
    }
    if (attempt < 15) await wait(Math.max(0, 150 - (performance.now() - started)));
  }
}

export async function quitMacDesktop(name: string): Promise<void> {
  await run('osascript', ['-e', `tell ${appReference(name)} to quit`], { timeout: 10000 });
  for (let attempt = 0; attempt < 50; attempt++) {
    if (!(await macDesktopRunning(name, true))) {
      if (name === 'Codex') await drainMacCodexChildren();
      return;
    }
    if (attempt === 49) throw new Error(`${name} 未能正常退出，请手动退出后重试`);
    await delay(200);
  }
}

export async function openMacDesktop(name: string): Promise<void> {
  await run('open', name === 'Codex' ? ['-b', 'com.openai.codex'] : ['-a', name]);
}
