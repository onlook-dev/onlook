import { describe, expect, test } from 'bun:test';

import { classifyDestructiveGit, externallyVisibleGit, knownWindowsInvocations, windowsCommandTokens } from './destructive-git.js';

describe('package runners preserve the commands they execute', () => {
  test('Windows runner directory option values cannot hide a program', () => {
    for (const prefix of ['bun --cwd project run', 'npm --prefix project run', 'yarn --cwd project run', 'pnpm --dir project run']) {
      for (const command of ['git reset --hard', 'git push --force', 'git branch -D topic', 'git clean -fd', 'gh pr create']) {
        for (const shell of ['bash', 'powershell'] as const) {
          const parsed = windowsCommandTokens(`${prefix} ${command}`, shell)!;
          const direct = windowsCommandTokens(command, shell)!;
          for (const placement of [undefined, 'in-place'] as const) {
            expect(classifyDestructiveGit(parsed, placement)).toBe(classifyDestructiveGit(direct, placement));
          }
          expect(externallyVisibleGit(parsed)).toBe(externallyVisibleGit(direct));
        }
      }
    }
  });

  test('Windows runner directory options consume their value before resolving the target', () => {
    for (const [runner, option] of [['pnpm', '--dir'], ['pnpm', '-C'], ['npm', '--prefix'], ['yarn', '--cwd'], ['bun', '--cwd']]) {
      for (const directory of [`${option} project`, `${option}=project`]) {
        for (const prefix of ['', 'run ', 'run -- ']) {
          for (const shell of ['bash', 'powershell'] as const) {
            const destructive = windowsCommandTokens(`${runner} ${directory} ${prefix}git reset --hard`, shell)!;
            expect(classifyDestructiveGit(destructive)).toBe('hard_reset');
            const routine = windowsCommandTokens(`${runner} ${directory} run build -- --mode production`, shell)!;
            expect(knownWindowsInvocations(routine, () => undefined)).toBe(true);
            expect(classifyDestructiveGit(routine)).toBeUndefined();
          }
        }
      }
      for (const suffix of [option, `${option}=`, `${option} --`, '--unknown project run build']) {
        for (const shell of ['bash', 'powershell'] as const) {
          const parsed = windowsCommandTokens(`${runner} ${suffix}`, shell)!;
          expect(knownWindowsInvocations(parsed, () => undefined)).toBe(false);
        }
      }
    }
  });

  const commands = [
    'git push --force',
    'git reset --hard',
    'git branch -D topic',
    'git clean -fd',
    'git restore tracked.txt',
    'git push origin topic',
    'gh pr create',
    'gh pr merge 12',
    'gh pr checkout 12',
    'bash -c "git push -f"',
    "sh -c 'git reset --hard'",
  ];

  test('Windows runners unwrap direct programs, run, separators and task prefixes', () => {
    for (const runner of ['pnpm', 'npm', 'yarn', 'bun']) {
      for (const prefix of ['', 'run ', '-- ', 'run -- ', 'build ', 'run build ', 'run build -- ', 'run custom-task ']) {
        for (const command of commands) {
          for (const shell of ['bash', 'powershell'] as const) {
            const wrapped = windowsCommandTokens(`${runner} ${prefix}${command}`, shell)!;
            const direct = windowsCommandTokens(command, shell)!;
            for (const placement of [undefined, 'in-place'] as const) {
              expect({ wrapped, placement, found: classifyDestructiveGit(wrapped, placement) }).toEqual({
                wrapped, placement, found: classifyDestructiveGit(direct, placement),
              });
            }
            expect({ wrapped, visible: externallyVisibleGit(wrapped) }).toEqual({
              wrapped, visible: externallyVisibleGit(direct),
            });
          }
        }
      }
    }
  });

  test('Windows token objects unwrap every runner spelling at nested depths', () => {
    for (const shell of ['bash', 'powershell'] as const) {
      for (const runner of ['pnpm', 'npm', 'yarn', 'bun']) {
        for (const program of [runner, `${runner}.exe`, `C:\\tools\\${runner.toUpperCase()}.CMD`, `./${runner}.bat`]) {
          for (const prefix of [[], ['run'], ['--'], ['run', '--'], ['build'], ['run', 'build', '--']]) {
            for (const nested of [[], ['npm.exe', 'run'], ['yarn.cmd', 'run', 'build', '--']]) {
              for (const [args, expected] of [
                [['GIT.EXE', 'reset', '--hard'], 'hard_reset'],
                [['C:\\tools\\git.exe', 'push', '--force'], 'force_push'],
                [['git.bat', 'branch', '-D', 'topic'], 'branch_delete'],
              ] as const) {
                const tokens = [program, ...prefix, ...nested, ...args];
                const parsed = { shell, commands: [tokens] };
                expect({ shell, tokens, found: classifyDestructiveGit(parsed) }).toEqual({ shell, tokens, found: expected });
              }
              const tokens = [program, ...prefix, ...nested, 'GH.EXE', 'pr', 'create'];
              expect({ shell, tokens, visible: externallyVisibleGit({ shell, commands: [tokens] }) }).toEqual({ shell, tokens, visible: true });
            }
          }
        }
      }
    }
  });

  test('nested Windows runners keep destructive and publishing decisions', () => {
    for (const outer of ['pnpm', 'npm', 'yarn', 'bun']) {
      for (const inner of ['pnpm', 'npm', 'yarn', 'bun']) {
        for (const prefix of [`${outer} run ${inner} run`, `${outer} build ${inner} --`, `${outer} run build -- ${inner} run`]) {
          for (const command of ['git reset --hard', 'git push --force', 'git clean -fd', 'gh pr create', 'gh pr checkout 12']) {
            for (const shell of ['bash', 'powershell'] as const) {
              const wrapped = windowsCommandTokens(`${prefix} ${command}`, shell)!;
              const direct = windowsCommandTokens(command, shell)!;
              for (const placement of [undefined, 'in-place'] as const) {
                expect({ wrapped, placement, found: classifyDestructiveGit(wrapped, placement) }).toEqual({ wrapped, placement, found: classifyDestructiveGit(direct, placement) });
              }
              expect({ wrapped, visible: externallyVisibleGit(wrapped) }).toEqual({ wrapped, visible: externallyVisibleGit(direct) });
            }
          }
        }
      }
    }
  });

  test('unsupported shells cannot inherit a routine package-script resolution', () => {
    for (const shell of ['bash', 'powershell'] as const) {
      for (const runner of ['pnpm', 'npm', 'yarn', 'bun']) {
        for (const prefix of [[], ['run'], ['run', '--'], ['build'], ['run', 'build']]) {
          for (const program of ['cmd', 'cmd.exe', 'powershell', 'pwsh', 'wsl']) {
            const tokens = [runner, ...prefix, program, '/c', 'git', 'reset', '--hard'];
            const known = knownWindowsInvocations({ shell, commands: [tokens] }, (name) => name === 'git' ? true : undefined);
            expect({ shell, tokens, known }).toEqual({ shell, tokens, known: false });
          }
        }
      }
    }
  });

  test('ordinary package scripts and their ordinary arguments stay routine', () => {
    for (const runner of ['pnpm', 'npm', 'yarn', 'bun']) {
      for (const task of ['build', 'run build', 'run custom-task']) {
        for (const args of ['', ' -- --mode production', ' --watch', ' output.txt']) {
          const command = `${runner} ${task}${args}`;
          for (const shell of ['bash', 'powershell'] as const) {
            const parsed = windowsCommandTokens(command, shell)!;
            for (const placement of [undefined, 'in-place'] as const) {
              expect({ command, shell, placement, found: classifyDestructiveGit(parsed, placement) }).toEqual({ command, shell, placement, found: undefined });
            }
            expect({ command, shell, visible: externallyVisibleGit(parsed) }).toEqual({ command, shell, visible: false });
            expect({ command, shell, known: knownWindowsInvocations(parsed, (name) => name === 'git' ? true : undefined) }).toEqual({ command, shell, known: true });
          }
        }
      }
    }
  });
});

test('Windows Git spellings preserve every destructive decision in each placement', () => {
  const commands = [
    'push --force', 'push --force-with-lease', 'push origin +main', 'push origin --delete topic',
    'branch -d topic', 'branch -D topic', 'reset --hard', 'reset HEAD~1 --hard',
    'clean -fd', 'clean -nfd', 'checkout .', 'switch main', 'restore tracked.txt', 'reset --soft HEAD~1',
    'stash', 'stash drop', 'pull --rebase', 'rebase main', 'merge --abort', 'commit --amend',
    'branch -m next', 'rm -f tracked.txt', 'checkout-index -fa', 'read-tree -u HEAD',
    'update-ref -d refs/heads/topic', 'symbolic-ref HEAD refs/heads/topic', 'worktree remove -f ../other',
  ];
  for (const shell of ['bash', 'powershell'] as const) {
    for (const program of ['git', 'git.exe', '.\\git.exe', 'C:\\tools\\git.exe', 'C:/tools/GIT.CMD', './git.bat']) {
      for (const args of commands) {
        const parsed = { shell, commands: [[program, ...args.split(' ')]] };
        for (const placement of [undefined, 'in-place'] as const) {
          expect({ shell, program, args, placement, found: classifyDestructiveGit(parsed, placement) }).toEqual({
            shell, program, args, placement, found: classifyDestructiveGit({ shell, commands: [['git', ...args.split(' ')]] }, placement),
          });
        }
        expect({ shell, program, args, visible: externallyVisibleGit(parsed) }).toEqual({ shell, program, args, visible: externallyVisibleGit({ shell, commands: [['git', ...args.split(' ')]] }) });
      }
    }
  }
  for (const program of ['git', 'git.exe', '.\\git.exe', '"C:\\Program Files\\Git\\git.exe"']) {
    for (const args of commands) {
      const parsed = windowsCommandTokens(`& ${program} ${args}`, 'powershell')!;
      for (const placement of [undefined, 'in-place'] as const) {
        expect({ program, args, placement, found: classifyDestructiveGit(parsed, placement) }).toEqual({
          program, args, placement, found: classifyDestructiveGit(windowsCommandTokens(`git ${args}`, 'powershell')!, placement),
        });
      }
    }
  }
});

test('Windows program names are normalized at every runner and shell depth', () => {
  for (const shell of ['bash', 'powershell'] as const) {
    for (const [command, expected] of [
      ['pnpm git.exe push --force', 'force_push'],
      ['pnpm.exe git reset --hard', 'hard_reset'],
      ['C:/tools/PNPM.CMD GIT.BAT reset --hard', 'hard_reset'],
      ['pnpm.exe bash -c "git push -f"', 'force_push'],
      ['PNPM.BAT /tools/BASH.EXE -c "GIT.EXE branch -D topic"', 'branch_delete'],
    ] as const) {
      const parsed = windowsCommandTokens(command, shell)!;
      expect({ command, shell, found: classifyDestructiveGit(parsed) }).toEqual({ command, shell, found: expected });
    }
  }
  expect(classifyDestructiveGit(windowsCommandTokens('C:\\tools\\pnpm.exe git reset --hard', 'powershell')!)).toBe('hard_reset');
  expect(classifyDestructiveGit('pnpm.exe git reset --hard')).toBeUndefined();
});

describe('the spellings a prefix rule already catches', () => {
  test('force-push, however it is written', () => {
    expect(classifyDestructiveGit('git push --force')).toBe('force_push');
    expect(classifyDestructiveGit('git push -f')).toBe('force_push');
    expect(classifyDestructiveGit('git push --force-with-lease')).toBe('force_push');
    expect(classifyDestructiveGit('git push origin +main')).toBe('force_push');
    expect(classifyDestructiveGit('git push --force origin main')).toBe('force_push');
  });

  test('a remote branch delete is a delete, not a push', () => {
    expect(classifyDestructiveGit('git push origin --delete topic')).toBe('branch_delete');
    expect(classifyDestructiveGit('git push origin -d topic')).toBe('branch_delete');
    expect(classifyDestructiveGit('git push origin :topic')).toBe('branch_delete');
  });

  test('a local branch delete, both cases', () => {
    expect(classifyDestructiveGit('git branch -d topic')).toBe('branch_delete');
    expect(classifyDestructiveGit('git branch -D topic')).toBe('branch_delete');
    expect(classifyDestructiveGit('git branch --delete topic')).toBe('branch_delete');
  });

  test('a hard reset, with or without a revision', () => {
    expect(classifyDestructiveGit('git reset --hard')).toBe('hard_reset');
    expect(classifyDestructiveGit('git reset --hard HEAD~1')).toBe('hard_reset');
    expect(classifyDestructiveGit('git reset --hard origin/main')).toBe('hard_reset');
  });

  test('flag order does not matter', () => {
    expect(classifyDestructiveGit('git push -f origin main')).toBe('force_push');
    expect(classifyDestructiveGit('git reset HEAD~1 --hard')).toBe('hard_reset');
  });
});

describe('the shapes a prefix rule cannot catch', () => {
  test('a repository given by flag', () => {
    expect(classifyDestructiveGit('git -C /tmp/x push -f')).toBe('force_push');
    expect(classifyDestructiveGit('git -c push.default=current push --force')).toBe('force_push');
  });

  test('an absolute path to git', () => {
    expect(classifyDestructiveGit('/usr/bin/git push -f')).toBe('force_push');
    expect(classifyDestructiveGit('/opt/homebrew/bin/git reset --hard')).toBe('hard_reset');
  });

  test('a quoted subcommand', () => {
    expect(classifyDestructiveGit("git 'push' -f")).toBe('force_push');
    expect(classifyDestructiveGit('git "reset" --hard')).toBe('hard_reset');
  });

  test('a shell wrapper', () => {
    expect(classifyDestructiveGit('bash -c "git push -f"')).toBe('force_push');
    expect(classifyDestructiveGit("sh -c 'git branch -D topic'")).toBe('branch_delete');
  });

  test('a runner that executes its arguments', () => {
    expect(classifyDestructiveGit('mise exec -- git push -f')).toBe('force_push');
    expect(classifyDestructiveGit('npx --no-install git reset --hard')).toBe('hard_reset');
  });

  test('a compound command, where only one part is destructive', () => {
    expect(classifyDestructiveGit('cd /tmp/x && git push -f')).toBe('force_push');
    expect(classifyDestructiveGit('git fetch; git reset --hard origin/main')).toBe('hard_reset');
  });

  test('short options bundled into one token', () => {
    expect(classifyDestructiveGit('git push -fu origin topic')).toBe('force_push');
    expect(classifyDestructiveGit('git push -uf origin topic')).toBe('force_push');
    expect(classifyDestructiveGit('git push -qf origin topic')).toBe('force_push');
    expect(classifyDestructiveGit('git branch -dr origin/topic')).toBe('branch_delete');
    expect(classifyDestructiveGit('git branch -qD topic')).toBe('branch_delete');
  });

  test('a wrapper that takes an operand of its own', () => {
    expect(classifyDestructiveGit('timeout 30 git push -f')).toBe('force_push');
    expect(classifyDestructiveGit('timeout 30s git push --force')).toBe('force_push');
    expect(classifyDestructiveGit('nice -n 10 git reset --hard')).toBe('hard_reset');
  });

  test('the compound spellings ordinary shell work produces', () => {
    expect(classifyDestructiveGit('git branch --merged | grep -v main | xargs git branch -d')).toBe(
      'branch_delete',
    );
    expect(classifyDestructiveGit('for b in x; do git branch -D "$b"; done')).toBe('branch_delete');
    expect(classifyDestructiveGit('if [ -n "$x" ]; then git reset --hard HEAD~1; fi')).toBe(
      'hard_reset',
    );
    expect(classifyDestructiveGit('(git push -f)')).toBe('force_push');
    expect(classifyDestructiveGit('{ git push --force origin main; }')).toBe('force_push');
    // The group closes on the last token, so the flag it carries is the one being read (ONL-2933).
    expect(classifyDestructiveGit('(cd app && git push --force)')).toBe('force_push');
    expect(classifyDestructiveGit('(cd app && git branch -D topic)')).toBe('branch_delete');
  });

  test('a compound whose opening keyword runs the command', () => {
    expect(classifyDestructiveGit('if git push -f origin main; then echo ok; fi')).toBe(
      'force_push',
    );
    expect(classifyDestructiveGit('while git branch -D foo; do :; done')).toBe('branch_delete');
    expect(classifyDestructiveGit('until git reset --hard HEAD~1; do :; done')).toBe('hard_reset');
  });

  test('a command continued across a line', () => {
    expect(classifyDestructiveGit('git push \\\n  --force origin main')).toBe('force_push');
  });

  test('a shell whose -c is bundled with other short options', () => {
    expect(classifyDestructiveGit('bash -lc "git push -f"')).toBe('force_push');
    expect(classifyDestructiveGit("sh -ec 'git branch -D topic'")).toBe('branch_delete');
  });
});

describe('what must stay quiet, so routine work does not ask', () => {
  test('a message that merely contains a destructive-looking fragment', () => {
    expect(classifyDestructiveGit('git commit -m "fix -f handling"')).toBeUndefined();
    expect(classifyDestructiveGit('git commit -m "revert the --hard reset"')).toBeUndefined();
  });

  test('ordinary read-only git', () => {
    expect(classifyDestructiveGit('git status --short')).toBeUndefined();
    expect(classifyDestructiveGit('git log --oneline')).toBeUndefined();
    expect(classifyDestructiveGit('git diff HEAD~1')).toBeUndefined();
  });

  test('ordinary writing git', () => {
    expect(classifyDestructiveGit('git push origin main')).toBeUndefined();
    expect(classifyDestructiveGit('git add -A')).toBeUndefined();
    expect(classifyDestructiveGit('git checkout -b topic')).toBeUndefined();
    expect(classifyDestructiveGit('git reset HEAD~1')).toBeUndefined();
    expect(classifyDestructiveGit('git reset --soft HEAD~1')).toBeUndefined();
  });

  test('short option bundles that carry no destructive letter', () => {
    expect(classifyDestructiveGit('git push -u origin main')).toBeUndefined();
    expect(classifyDestructiveGit('git push -qn origin main')).toBeUndefined();
    expect(classifyDestructiveGit('git push -o ci.skip origin main')).toBeUndefined();
    expect(classifyDestructiveGit('git branch -r')).toBeUndefined();
    expect(classifyDestructiveGit('git branch -M main')).toBeUndefined();
    expect(classifyDestructiveGit('git branch -av')).toBeUndefined();
  });

  test('a wrapper around routine work stays quiet', () => {
    expect(classifyDestructiveGit('timeout 30 git status')).toBeUndefined();
    expect(classifyDestructiveGit('bash -lc "git commit -m fix"')).toBeUndefined();
  });

  test('a branch whose name merely contains a dash and a letter', () => {
    expect(classifyDestructiveGit('git branch fix-dropdown')).toBeUndefined();
    expect(classifyDestructiveGit('git branch feature-docs')).toBeUndefined();
    expect(classifyDestructiveGit('git branch -m old new-Design')).toBeUndefined();
  });

  test('a different program whose name ends in git', () => {
    expect(classifyDestructiveGit('legit push -f')).toBeUndefined();
    expect(classifyDestructiveGit('gitk --all')).toBeUndefined();
  });

  test('nothing at all', () => {
    expect(classifyDestructiveGit('')).toBeUndefined();
    expect(classifyDestructiveGit('   ')).toBeUndefined();
  });
});

describe('a command that publishes work, which is asked about every time (ONL-2933)', () => {
  test('a push, however it is spelled', () => {
    expect(externallyVisibleGit('git push')).toBe(true);
    expect(externallyVisibleGit('git push origin main')).toBe(true);
    expect(externallyVisibleGit('git push -u origin topic')).toBe(true);
    expect(externallyVisibleGit('git -C /tmp/x push')).toBe(true);
    expect(externallyVisibleGit('/usr/bin/git push --dry-run')).toBe(true);
    expect(externallyVisibleGit("git 'push'")).toBe(true);
  });

  test('a pull request opened or merged', () => {
    expect(externallyVisibleGit('gh pr create --fill')).toBe(true);
    expect(externallyVisibleGit('gh pr merge 12 --squash')).toBe(true);
    expect(externallyVisibleGit('gh --repo onlook/studio pr create')).toBe(true);
    expect(externallyVisibleGit('gh pr -R onlook/studio create')).toBe(true);
  });

  test('the one part of a compound command that publishes, which is the reported case', () => {
    expect(
      externallyVisibleGit('git commit -m "wip" && git push origin topic; git log -1; git status'),
    ).toBe(true);
    expect(externallyVisibleGit('git add -A; git commit -m x; gh pr create')).toBe(true);
  });

  test('a wrapper, a runner or a shell around it', () => {
    expect(externallyVisibleGit('timeout 30s git push')).toBe(true);
    expect(externallyVisibleGit('bash -lc "git push origin main"')).toBe(true);
    expect(externallyVisibleGit('mise exec -- git push')).toBe(true);
    expect(externallyVisibleGit('if git push; then echo ok; fi')).toBe(true);
    // A group closing on the subcommand itself, which is the token being compared (ONL-2933).
    expect(externallyVisibleGit('(cd app && git push)')).toBe(true);
    expect(externallyVisibleGit('(gh pr create)')).toBe(true);
    expect(externallyVisibleGit('{ cd app && git push origin main; }')).toBe(true);
  });

  test('work that stays on the machine, so its card still offers a persistent choice', () => {
    expect(externallyVisibleGit('git status --short')).toBe(false);
    expect(externallyVisibleGit('git log --oneline')).toBe(false);
    expect(externallyVisibleGit('git commit -m "ship the push card"')).toBe(false);
    expect(externallyVisibleGit('npm run build')).toBe(false);
    expect(externallyVisibleGit('echo git push')).toBe(false);
    expect(externallyVisibleGit('gh pr view 12')).toBe(false);
    expect(externallyVisibleGit('gh pr list')).toBe(false);
    expect(externallyVisibleGit('gh issue create')).toBe(false);
    expect(externallyVisibleGit('git pushx')).toBe(false);
    // A closing quote sits past the paren, so stripping a group never reaches quoted text.
    expect(externallyVisibleGit('git commit -m "wip (push)"')).toBe(false);
    expect(externallyVisibleGit('')).toBe(false);
  });
});

describe("a folder shown in place, which is the person's own (ONL-3462)", () => {
  test('discarding changes, stashing, cleaning, resetting and switching branches ask there', () => {
    for (const command of ['git checkout -- .', 'git checkout feature', 'git checkout -b topic', 'git switch main', 'git restore --staged .', 'git clean -fdx', 'git stash push -m wip', 'git stash pop', 'git reset', 'git reset --soft HEAD~1']) {
      expect({ command, found: classifyDestructiveGit(command, 'in-place') }).toEqual({ command, found: 'discard_or_switch' });
    }
    expect(classifyDestructiveGit('git reset --hard', 'in-place')).toBe('hard_reset');
  });

  test('reading stays quiet there, and none of it asks in a worktree Onlook made', () => {
    for (const command of ['git status', 'git stash list', 'git stash show -p', 'git clean -n', 'git clean --dry-run -d', 'git diff']) {
      expect({ command, found: classifyDestructiveGit(command, 'in-place') }).toEqual({ command, found: undefined });
    }
    for (const command of ['git checkout -- .', 'git switch main', 'git stash', 'git clean -fd', 'git reset HEAD~1']) {
      expect({ command, found: classifyDestructiveGit(command) }).toEqual({ command, found: undefined });
    }
  });
});

describe('what else drops work or moves HEAD in a folder shown in place', () => {
  test('a clean whose -e or --exclude value holds an n still deletes, so it asks', () => {
    for (const command of ['git clean -fdx -enode_modules', 'git clean -fdx -e node_modules', 'git clean -fdxenone', 'git clean -fd --exclude=dist', 'git clean -fd --exclude dist']) {
      expect({ command, found: classifyDestructiveGit(command, 'in-place') }).toEqual({ command, found: 'discard_or_switch' });
    }
    for (const command of ['git clean -fdn', 'git clean -nfd -e node_modules', 'git clean -fd --dry-run --exclude=dist']) {
      expect({ command, found: classifyDestructiveGit(command, 'in-place') }).toEqual({ command, found: undefined });
    }
  });

  test('pulling with a rebase or an autostash, aborting a merge or a rebase, rebasing and amending ask', () => {
    for (const command of ['git pull --rebase', 'git pull -r origin main', 'git pull --rebase=interactive', 'git pull --autostash', 'git merge --abort', 'git rebase --abort', 'git rebase main', 'git cherry-pick --abort', 'git commit --amend --no-edit']) {
      expect({ command, found: classifyDestructiveGit(command, 'in-place') }).toEqual({ command, found: 'discard_or_switch' });
    }
  });

  test("committing everything takes another agent's changes too, so it asks", () => {
    for (const command of ['git commit -a -m wip', 'git commit -am wip', 'git commit --all -m wip']) {
      expect({ command, found: classifyDestructiveGit(command, 'in-place') }).toEqual({ command, found: 'discard_or_switch' });
    }
  });

  test('renaming, forcing or deleting a branch, and the plumbing that rewrites refs or the working tree, ask', () => {
    for (const command of ['git branch -m new', 'git branch -M new', 'git branch --move old new', 'git branch -f main HEAD~3', 'git branch --force main HEAD~3', 'git rm -f index.html', 'git rm --force index.html', 'git checkout-index -f -a', 'git read-tree -u --reset HEAD', 'git update-ref -d refs/heads/main', 'git update-ref refs/heads/main HEAD~2', 'git symbolic-ref HEAD refs/heads/x', 'git symbolic-ref --delete HEAD', 'git worktree remove --force ../x', 'git worktree remove -f ../x', 'gh pr checkout 12']) {
      expect({ command, found: classifyDestructiveGit(command, 'in-place') }).toEqual({ command, found: 'discard_or_switch' });
    }
    expect(classifyDestructiveGit('git branch -D old', 'in-place')).toBe('branch_delete');
  });

  test('the wrappers a parser sees through ask too', () => {
    for (const command of ['exec git checkout main', 'eval "git stash"', 'echo $(git stash)', 'echo `git stash`', '\\git checkout .', 'sudo git checkout .', 'sudo -u someone git checkout .', 'timeout -s KILL 30 git checkout .', 'git -c alias.co=checkout co main', 'find . -name x -exec git checkout {} \\;']) {
      expect({ command, found: classifyDestructiveGit(command, 'in-place') }).toEqual({ command, found: 'discard_or_switch' });
    }
  });

  test('reading and ordinary writing stay quiet there', () => {
    for (const command of ['git commit -m "a message"', 'git commit -m "all done"', 'git commit -mamend', 'git pull', 'git branch', 'git branch --list', 'git branch -a', 'git branch -v', 'git rm --cached a.txt', 'git symbolic-ref HEAD', 'git symbolic-ref --short HEAD', 'git worktree list', 'git rebase --show-current-patch', 'git merge feature', 'echo "$(git status)"', 'echo `git rev-parse HEAD`', 'gh pr view 12', 'git log']) {
      expect({ command, found: classifyDestructiveGit(command, 'in-place') }).toEqual({ command, found: undefined });
    }
  });

  test('none of the new spellings change what asks in a worktree Onlook made', () => {
    for (const command of ['git clean -fdx -enode_modules', 'git pull --rebase', 'git merge --abort', 'git commit -am wip', 'git branch -m new', 'git rm -f a', 'git update-ref -d refs/heads/x', 'gh pr checkout 12', 'exec git checkout main', 'eval "git stash"', 'echo $(git stash)', 'sudo git checkout .', 'sudo -u someone git checkout .', 'timeout -s KILL 30 git checkout .', 'eval "git push --force"', 'echo $(git reset --hard)', 'git -c alias.co=checkout co main', 'git -calias.co=checkout co main']) {
      expect({ command, found: classifyDestructiveGit(command) }).toEqual({ command, found: undefined });
    }
  });
});

describe('backslash escapes, mirror pushes, and inline git aliases across workspaces', () => {
  test('backslash-escaped git and gh, and --mirror pushes, are classified in every workspace', () => {
    for (const placement of [undefined, 'in-place'] as const) {
      expect(classifyDestructiveGit('\\git push --force', placement)).toBe('force_push');
      expect(classifyDestructiveGit('\\\\git reset --hard', placement)).toBe('hard_reset');
      expect(classifyDestructiveGit('\\git branch -D topic', placement)).toBe('branch_delete');
      expect(classifyDestructiveGit('git push --mirror origin', placement)).toBe('force_push');
    }
    expect(externallyVisibleGit('\\git push origin main')).toBe(true);
    expect(externallyVisibleGit('\\gh pr create --fill')).toBe(true);
  });

  test('inline -c and attached -c git aliases are expanded for destructive and publishing checks without cycling', () => {
    for (const placement of [undefined, 'in-place'] as const) {
      expect(classifyDestructiveGit("git -c alias.fp='push --force' fp", placement)).toBe('force_push');
      expect(classifyDestructiveGit("git -calias.fp='push --force' fp", placement)).toBe('force_push');
      expect(classifyDestructiveGit("git -c alias.HR='!git reset --hard' hr", placement)).toBe('hard_reset');
      expect(classifyDestructiveGit("git -calias.bd='branch -D' bd topic", placement)).toBe('branch_delete');
    }
    expect(classifyDestructiveGit('git -calias.co=checkout co main', 'in-place')).toBe('discard_or_switch');
    expect(classifyDestructiveGit('git -c alias.loop="!git -c alias.loop=\'!git loop\' loop" loop', 'in-place')).toBeUndefined();
    expect(externallyVisibleGit('git -c alias.p=push p origin main')).toBe(true);
    expect(externallyVisibleGit('git -calias.p=push p origin main')).toBe(true);
    expect(externallyVisibleGit('git -c alias.p="!git push origin main" p')).toBe(true);
    expect(externallyVisibleGit('git -c alias.s=status s')).toBe(false);
  });
});
