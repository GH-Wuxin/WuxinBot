import fs from 'node:fs';
import path from 'node:path';
import { loopbackListeners } from './process-inspection.mjs';

const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
const canonical = (file) => {
  if (!file || !path.isAbsolute(file)) return '';
  try { return fs.realpathSync.native(file).toLowerCase(); } catch { return ''; }
};

export function napcatConfig(definition) {
  const root = definition.cwd;
  const versions = path.join(root, 'versions', 'config.json');
  let base = root;
  if (fs.existsSync(versions)) {
    const version = json(versions).curVersion;
    if (!/^[\d.-]+$/u.test(version) || version.includes('..')) throw new Error('无效的 QQ 版本目录');
    base = path.join(root, 'versions', version, 'resources', 'app', 'napcat');
  }
  const { port, token, disableWebUI } = json(path.join(base, 'config', 'webui.json'));
  if (disableWebUI || !Number.isInteger(Number(port)) || port < 1 || port > 65535 || typeof token !== 'string' || !token) {
    throw new Error('NapCat WebUI 未配置');
  }
  return { port: Number(port), token };
}

// The launcher quotes the whole argument. QQ can forward the same path with
// spaces unquoted, followed by another switch. Reject duplicate profiles.
function profileArgument(commandLine) {
  const matches = [...String(commandLine).matchAll(/(?:^|\s)"?--user-data-dir=(?:"([^"]+)"|([^"]+?)(?="|\s+--|$))/giu)];
  return matches.length === 1 ? (matches[0][1] || matches[0][2]).trim() : '';
}
const profileOf = commandLine => canonical(profileArgument(commandLine));

export function botPaths(definition) {
  const args = definition.args.filter((arg) => arg.toLowerCase().startsWith('--user-data-dir='));
  const profile = args.length === 1 ? canonical(args[0].slice('--user-data-dir='.length)) : '';
  const launcher = canonical(definition.command);
  const qq = canonical(path.join(definition.cwd, 'QQ.exe'));
  if (!profile || !launcher || !qq || path.dirname(launcher) !== path.dirname(qq)
    || !/^NapCatWinBootMain(?:-patched)?\.exe$/iu.test(path.basename(launcher))) return null;
  return { launcher, qq, profile };
}

// A PID, a QQ.exe name, a port or a surviving child alone cannot authorize
// control. Verify the dedicated QQ executable, profile and live path to the
// listener. The launcher itself can exit when Desktop closes, leaving the
// authenticated QQ main process running. Never adopt an orphan helper.
export function identifyNapcat(definition, snapshot, port) {
  const paths = botPaths(definition);
  const listeners = loopbackListeners(snapshot.listeners, port);
  const blocked = { kind: 'unverified', targets: [] };
  if (!paths) return blocked;
  const rows = snapshot.processes.filter(row => ['qq.exe', path.basename(paths.launcher)].includes(path.basename(row.executablePath || '').toLowerCase()));
  const local = rows.filter(row => [paths.launcher, paths.qq].includes(canonical(row.executablePath)));
  if (!local.length && !listeners.length) return { kind: 'stopped', targets: [] };
  const launchers = local.filter(row => canonical(row.executablePath) === paths.launcher);
  const mains = local.filter(row => canonical(row.executablePath) === paths.qq && !row.commandLine?.includes('--type='));
  if (launchers.length > 1 || mains.length > 1 || (!launchers.length && (!mains.length || !listeners.length))) return blocked;
  const targets = [...launchers, ...mains];
  const root = targets[0];
  if (targets.some(row => profileOf(row.commandLine) !== paths.profile || !Number.isFinite(row.createdAt))) return blocked;
  if (launchers.length && mains.length && (mains[0].ppid !== root.pid || mains[0].createdAt < root.createdAt)) return blocked;
  // QQ 9.9 forwards only the first word of an unquoted profile path to
  // Chromium helpers. Accept that exact prefix only below the verified QQ
  // main process, for a typed helper running the same private executable.
  const mainProfile = profileArgument(mains[0]?.commandLine);
  const truncated = mainProfile.includes(' ') ? mainProfile.split(' ')[0].toLowerCase() : '';
  for (let i = launchers.length; i < targets.length; i++) {
    const parent = targets[i];
    for (const row of local.filter(item => item.ppid === parent.pid)) {
      if (targets.includes(row) || !(row.createdAt >= parent.createdAt) || !row.commandLine?.includes('--type=')
        || (row.commandLine.toLowerCase().includes('--user-data-dir=') && profileOf(row.commandLine) !== paths.profile
          && (!truncated || profileArgument(row.commandLine).toLowerCase() !== truncated))) return blocked;
      targets.push(row);
    }
  }
  if (targets.length !== local.length) return blocked;
  const ids = [...new Set(listeners.map(item => item.pid))];
  if (!ids.length) return { kind: 'starting', targets, identity: [root.pid, root.createdAt, 'starting', port].join('/') };
  const owner = targets.slice(launchers.length).find(item => item.pid === ids[0]);
  if (ids.length !== 1 || !owner) return blocked;
  return { kind: 'ready', targets, identity: [root.pid, root.createdAt, owner.pid, owner.createdAt, port].join('/') };
}

// Pin every Windows process handle and check its birth time and executable
// before terminating any of them. Never use taskkill /T or kill by image name.
export async function stopNapcatTargets(targets, runFile) {
  if (!targets.length || targets.some(row => !Number.isSafeInteger(row.pid) || row.pid <= 4 || row.pid === process.pid
    || !Number.isFinite(row.createdAt) || !row.executablePath)) throw new Error('无法确认机器人进程');
  const evidence = Buffer.from(JSON.stringify(targets.map(({ pid, createdAt, executablePath }) => ({ pid, createdAt, executablePath })))).toString('base64');
  const script = [
    "$ErrorActionPreference='Stop'",
    "$rows=([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + evidence + "')) | ConvertFrom-Json)",
    '$held=@()',
    'foreach($r in $rows){$p=Get-Process -Id $r.pid -ErrorAction SilentlyContinue; if(!$p){continue}; $null=$p.Handle; if(([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() -ne $r.createdAt -or $p.Path -ne $r.executablePath){throw "identity changed"}; $held+=$p}',
    'foreach($p in $held){if(!$p.HasExited){try{$p.Kill()}catch{if(!$p.HasExited){throw}}}}',
    '$deadline=[DateTime]::UtcNow.AddSeconds(15)',
    'foreach($p in $held){while(!$p.HasExited){if([DateTime]::UtcNow -ge $deadline){throw "still running"}; Start-Sleep -Milliseconds 100}; $p.Dispose()}',
  ].join('\n');
  try {
    await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 25000 });
  } catch {
    throw new Error('无法确认机器人 QQ 已退出，请刷新账号状态后重试。');
  }
}
