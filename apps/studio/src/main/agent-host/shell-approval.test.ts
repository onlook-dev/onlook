import { expect, test } from 'bun:test';
import { requiresShellApproval } from './shell-approval.js';
import { windowsShellCommand, windowsShellRules } from './shell-approval.js';
import { classifyDestructiveGit, externallyVisibleGit } from './destructive-git.js';
import { POWERSHELL_NATIVE_ARGUMENT_CASES } from './windows-shell.test-cases.js';

test('PowerShell asks for argument forms that differ between native argument passing versions', () => {
  for (const { command } of POWERSHELL_NATIVE_ARGUMENT_CASES) {
    expect({ command, asks: requiresShellApproval('PowerShell', 'win32', { command }) }).toEqual({ command, asks: true });
  }
  expect(requiresShellApproval('PowerShell', 'win32', { command: 'git status C:\\topic\\' })).toBe(false);
});

test('PowerShell asks for chain operators unsupported by Windows PowerShell', () => {
  for (const command of ['git status && git diff', 'git status --exit-one || git diff']) {
    expect(requiresShellApproval('PowerShell', 'win32', { command })).toBe(true);
    expect(requiresShellApproval('Bash', 'win32', { command })).toBe(false);
  }
});

test('Windows shells leave routine commands to the selected permission mode', () => {
  for (const prefix of ['bun --cwd project', 'npm --prefix project', 'yarn --cwd project', 'pnpm --dir project']) {
    for (const tool of ['Bash', 'PowerShell']) {
      expect(requiresShellApproval(tool, 'win32', { command: `${prefix} run build` })).toBe(false);
    }
  }
  for (const tool of ['Bash', 'PowerShell', 'powershell']) {
    for (const command of ['git status', 'git\tstatus', 'git status\nbun run build', 'bun run build', 'pnpm run build', 'pnpm build', 'pnpm run custom-task', 'pnpm run custom-task ordinary-argument', 'bun run custom-task ordinary-argument', 'npm run custom-task ordinary-argument', 'yarn run custom-task ordinary-argument', 'pnpm bash -c "git status"', 'pnpm bash -lc "git status"', 'git -C project status', 'git -Cproject -C next status']) {
      expect({ tool, command, asks: requiresShellApproval(tool, 'win32', { command }) })
        .toEqual({ tool, command, asks: false });
    }
  }
});

test('Windows shells ask for non-ASCII and control characters inside and outside quoted arguments', () => {
  const codePoints = [
    ...Array.from({ length: 32 }, (_unused, codePoint) => codePoint).filter((codePoint) => codePoint !== 9 && codePoint !== 10),
    0x7f, 0x85, 0xa0, 0xe9, 0x200b, 0x201a, 0x201b, 0x201e, 0x4e2d,
  ];
  for (const tool of ['Bash', 'PowerShell']) {
    for (const codePoint of codePoints) {
      const character = String.fromCodePoint(codePoint);
      for (const command of [
        `git status topic${character}name`,
        `git status "topic${character}name"`,
        `git status 'topic${character}name'`,
      ]) {
        expect({ tool, command, asks: requiresShellApproval(tool, 'win32', { command }) })
          .toEqual({ tool, command, asks: true });
      }
    }
  }
});

test('Windows classification consumes the tokenizer output without reprinting commands', () => {
  for (const powershell of [false, true]) {
    expect(windowsShellCommand('git "status"; echo \'a,b\'\nbun run build', powershell)).toEqual({
      shell: powershell ? 'powershell' : 'bash',
      commands: [['git', 'status'], ['echo', 'a,b'], ['bun', 'run', 'build']],
    });
    for (const command of [
      "git branch 'x'-D", 'git reset "HEAD~1"--hard', "git branch x'-D'",
      'git reset HEAD"~1" --hard', 'git branch topic,-D',
      'git branch –D topic', 'git branch —D topic', 'git branch ―D topic',
      'git branch −D topic', 'git branch ⁻D topic',
      'bun --eval=1', 'bun --print=1', 'bun -e1', 'bun -p1',
      'git.cmd reset --ha%EMPTY%rd', 'pnpm.cmd git reset --ha^rd',
    ]) {
      expect({ command, powershell, parsed: windowsShellCommand(command, powershell) }).toEqual({ command, powershell, parsed: undefined });
    }
  }
});

test('Windows shells ask when their command cannot be classified', () => {
  for (const tool of ['Bash', 'PowerShell']) {
    for (const command of ['', 'git "status', '$command', 'git $(echo push) --force', 'pwsh -EncodedCommand Z2l0', 'cmd /c git push --force', 'node -e "run()"', 'env git.exe push --force', 'bun -e "run()"', 'npm exec git -- push --force']) {
      expect({ tool, command, asks: requiresShellApproval(tool, 'win32', { command }) })
        .toEqual({ tool, command, asks: true });
    }
    expect(requiresShellApproval(tool, 'win32', {})).toBe(true);
  }
});

test('other platforms retain their shell approval policy', () => {
  expect(requiresShellApproval('Bash', 'darwin', { command: '$command' })).toBe(false);
  expect(requiresShellApproval('PowerShell', 'darwin', { command: 'git status' })).toBe(true);
  expect(requiresShellApproval('Read', 'win32', {})).toBe(false);
});

test('Windows destructive classification covers each shell and literal executable paths', () => {
  for (const powershell of [false, true]) {
    for (const command of ['git push --force', 'git.exe push -fu origin topic', 'git -C project push origin +HEAD:topic', 'git branch -D topic', 'git reset --hard', 'git status; git push --force', 'git status && git push --force', 'git status | git push --force']) {
      const parsed = windowsShellCommand(command, powershell);
      if (powershell && command.includes('&&')) {
        expect(parsed).toBeUndefined();
        expect(requiresShellApproval('PowerShell', 'win32', { command })).toBe(true);
      } else {
        expect({ command, powershell, classified: parsed !== undefined && classifyDestructiveGit(parsed) !== undefined })
          .toEqual({ command, powershell, classified: true });
      }
    }
    for (const command of ['git push origin topic', 'gh pr create', 'gh.exe pr merge']) {
      expect(externallyVisibleGit(windowsShellCommand(command, powershell)!)).toBe(true);
    }
    for (const command of ['git checkout main', 'git restore src/app.ts', 'git clean -fd']) {
      expect(classifyDestructiveGit(windowsShellCommand(command, powershell)!, 'in-place')).toBe('discard_or_switch');
    }
  }
  expect(classifyDestructiveGit(windowsShellCommand('& "C:\\Program Files\\Git\\git.exe" push --force', true)!)).toBe('force_push');
  expect(classifyDestructiveGit(windowsShellCommand('GIT.EXE push --force', true)!)).toBe('force_push');
});

test('Windows shells ask for continuations, control flow and opaque Git invocations', () => {
  for (const tool of ['Bash', 'PowerShell']) {
    for (const command of [
      'gi\\\nt push --force', 'git pu\\\nsh --force', 'git reset --ha\\\nrd',
      'gi`\nt push --force', 'git pu`\nsh --force', 'git reset --ha`\nrd',
      'for item in git; do git.exe push --force; done', 'if true; then git.exe reset --hard; fi',
      'while true; do git.exe push --force; done', 'coproc git.exe push --force',
      "trap 'git.exe push --force' EXIT", 'deno eval script', 'unknown-runner git.exe push --force',
      'git\rstatus', 'git\u00a0status',
      "git -c alias.publish='push --force' publish", 'git -calias.publish=push publish',
      'git publish', 'git --config-env core.editor=COMSPEC reset --hard',
      'git --config-env=core.editor=COMSPEC push --force', 'git --unknown-option value push --force',
    ]) {
      expect({ tool, command, asks: requiresShellApproval(tool, 'win32', { command }) }).toEqual({ tool, command, asks: true });
    }
  }
});

test('Windows shell syntax outside literal commands always asks', () => {
  for (const command of ['& $program status', 'git pu`sh --force', 'git --% push --force', 'iex "git push --force"', '. ./script.ps1', 'git @(\'push\', \'--force\')', 'git push > output.txt', 'git push # comment', "git 'push", 'git status &', 'git status ||', 'git status && && git push --force']) {
    expect({ command, parsed: windowsShellCommand(command, true) }).toEqual({ command, parsed: undefined });
  }
});

test('Windows ask and deny rules cover PowerShell without widening allow rules', () => {
  const rules = ['Bash(git push:*)', 'Bash(git reset *--hard*)', 'Read(./.env)', 'Bash'];
  expect(windowsShellRules(rules, 'win32')).toEqual([
    'Bash(git push:*)', 'PowerShell(git push:*)', 'Bash(git reset *--hard*)', 'PowerShell(git reset *--hard*)', 'Read(./.env)', 'Bash', 'PowerShell',
  ]);
  expect(windowsShellRules(rules, 'darwin')).toEqual(rules);
});
