import { spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import { Codex } from '@openai/codex-sdk';

const authStore = 'cli_auth_credentials_store = "file"';

export function checkCodexProfile(requestedHome: string, binary: string, workspace: string) {
  if (!isAbsolute(requestedHome)) throw new Error('An absolute test Codex profile is required');
  const info = lstatSync(requestedHome);
  if (!info.isDirectory() || (info.mode & 0o077) || info.uid !== process.getuid?.()) {
    throw new Error('Test Codex profile must be owned and private');
  }
  const home = realpathSync(requestedHome);
  const developmentHomes = [join(homedir(), '.codex'), '/root/.codex', process.env.CODEX_HOME]
    .filter((path): path is string => Boolean(path && isAbsolute(path)))
    .map(path => { try { return realpathSync(path); } catch { return path; } });
  if (developmentHomes.some(path => home === path || home.startsWith(path + sep))) {
    throw new Error('A separate Codex profile is required');
  }
  const configPath = join(home, 'config.toml');
  let config = '';
  try {
    const configInfo = lstatSync(configPath);
    if (!configInfo.isFile()) throw new Error('Unexpected Codex config type');
    config = readFileSync(configPath, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (config && config !== authStore) throw new Error('Test Codex profile must have no tool configuration');

  const credential = lstatSync(join(home, 'auth.json'), { throwIfNoEntry: false });
  if (!credential?.isFile() || (credential.mode & 0o077) || credential.uid !== process.getuid?.()) {
    throw new Error('A private Codex sign-in file in the test profile is required');
  }
  const environment = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: workspace, CODEX_HOME: home,
    XDG_CONFIG_HOME: join(workspace, '.config') };
  // Login status is a local credential check. Never surface CLI output, especially in key mode.
  const status = spawnSync(binary, ['-c', authStore, 'login', 'status'], {
    cwd: workspace, env: environment, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5_000,
  });
  const report = `${status.stdout ?? ''}\n${status.stderr ?? ''}`;
  if (status.status !== 0 || !report.split(/\r?\n/).some(line => line.trim() === 'Logged in using ChatGPT')) {
    throw new Error('Sign in to the test profile with ChatGPT');
  }
  return environment;
}

export function subscriptionBackend(state: string, requestedHome: string, binary: string) {
  const workspace = mkdtempSync(join(state, 'isolated-codex-'));
  const env = checkCodexProfile(requestedHome, binary, workspace);
  const executor = new Codex({
    codexPathOverride: binary,
    env,
    config: {
      cli_auth_credentials_store: 'file',
      forced_login_method: 'chatgpt',
      features: { shell_tool: false, apps: false, plugins: false, browser_use: false,
        multi_agent: false, multi_agent_v2: false, view_image: false, goals: false, skill_mcp_dependency_install: false },
    },
  });
  return async (signal: AbortSignal) => {
    const thread = executor.startThread({
      workingDirectory: workspace, skipGitRepoCheck: true, sandboxMode: 'read-only',
      networkAccessEnabled: false, approvalPolicy: 'never', webSearchMode: 'disabled',
    });
    const turn = await thread.run('Synthetic order fixture: ready. Return exactly READY.', { signal });
    const unexpectedTools = turn.items.some(item =>
      ['command_execution', 'file_change', 'mcp_tool_call', 'web_search'].includes(item.type));
    return !unexpectedTools && turn.finalResponse.trim() === 'READY';
  };
}
