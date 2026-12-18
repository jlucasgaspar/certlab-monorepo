#!/usr/bin/env node
// Blocks the shell commands that AGENTS.md forbids to agents (see hooks/CONTEXT.md):
// pushing to main, force pushes, skipping Git hooks, merging or approving pull requests,
// AWS calls that are not read-only, and Terraform commands that change state.
//
// Claude Code runs it as a PreToolUse hook on Bash (.claude/settings.json): it reads the
// hook JSON on stdin and exits 2 with the reason on stderr to block the call.
// Any client or script can use it directly: node hooks/guard-commands.mjs --check '<command>'.

import { execFileSync } from 'node:child_process';
import { basename, resolve } from 'node:path';

const PROTECTED_BRANCHES = new Set(['main', 'master']);

// Split a command line into simple commands (arrays of words). Quotes are removed, and
// operators outside quotes (&& || ; | & newline parentheses) end a command. A `#` that starts
// a word outside quotes begins a comment up to the end of the line. The contents of $(...)
// and backticks are checked as commands too.
export function splitCommands(line) {
  const commands = [];
  let words = [];
  let word = null;
  let quote = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\' && line[i + 1] === '\n') i++;
      else if (c === '\\' && i + 1 < line.length) word += line[++i];
      else word += c;
      continue;
    }
    if (c === '#' && word === null) {
      while (i + 1 < line.length && line[i + 1] !== '\n') i++;
    } else if (c === "'" || c === '"') {
      quote = c;
      word ??= '';
    } else if (c === '\\' && line[i + 1] === '\n') {
      i++;
    } else if (c === '\\' && i + 1 < line.length) {
      word = (word ?? '') + line[++i];
    } else if (/\s/.test(c) && c !== '\n') {
      endWord();
    } else if ('\n;&|()`'.includes(c)) {
      endCommand();
    } else if (c === '$' && line[i + 1] === '(') {
      endCommand();
      i++;
    } else {
      word = (word ?? '') + c;
    }
  }
  endCommand();
  for (const inner of line.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)) {
    commands.push(...splitCommands(inner[1] ?? inner[2]));
  }
  return commands;
}

const WRAPPERS = new Set([
  'sudo',
  'command',
  'builtin',
  'exec',
  'nohup',
  'time',
  'env',
  'xargs',
  'nice',
]);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
// Shell keywords that can come before a command, as in `if ...; then git push -f; fi`.
const KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'do',
  'done',
  'while',
  'until',
  '!',
  '{',
  '}',
]);

// Remove variable assignments and wrappers such as `sudo` or `env`; open `bash -c '...'`
// and `eval '...'` so their inner commands are checked too.
function unwrap(words) {
  let rest = [...words];
  for (;;) {
    if (rest.length === 0) return [];
    const program = basename(rest[0]);
    if (KEYWORDS.has(rest[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0])) rest = rest.slice(1);
    else if (WRAPPERS.has(program)) {
      rest = rest.slice(1);
      while (
        rest.length > 0 &&
        (rest[0].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0]))
      )
        rest = rest.slice(1);
    } else if (SHELLS.has(program)) {
      const c = rest.findIndex((w, i) => i > 0 && /^-[a-z]*c[a-z]*$/.test(w));
      return c > 0 && rest[c + 1] !== undefined ? { nested: rest[c + 1] } : rest;
    } else if (program === 'eval') return { nested: rest.slice(1).join(' ') };
    else return rest;
  }
}

function currentBranch(cwd) {
  try {
    return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function shortFlags(args) {
  return args.filter((a) => /^-[A-Za-z]+$/.test(a)).flatMap((a) => [...a.slice(1)]);
}

function checkGit(args, startDir) {
  // Each `-C <path>` changes the directory Git works in, relative to the previous one.
  let cwd = startDir;
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    if (args[i] === '-C' && args[i + 1] !== undefined) cwd = resolve(cwd, args[i + 1]);
    i += ['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(args[i]) ? 2 : 1;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (rest.includes('--no-verify') || (sub === 'commit' && shortFlags(rest).includes('n'))) {
    return 'skipping Git hooks (--no-verify) is not allowed. Fix the failing check instead.';
  }
  if (sub !== 'push') return null;
  const flags = shortFlags(rest);
  if (
    rest.some(
      (a) =>
        /^--force(-with-lease|-if-includes)?(=|$)/.test(a) || a === '--mirror' || a === '--all',
    ) ||
    flags.includes('f')
  ) {
    return 'force pushes (and --all or --mirror) are not allowed. Push a new commit instead.';
  }
  const positional = rest.filter((a) => !a.startsWith('-'));
  const refspecs = positional.slice(1);
  if (refspecs.some((r) => r.startsWith('+'))) {
    return 'a forced refspec (+branch) is not allowed. Push a new commit instead.';
  }
  const targets = refspecs.map((r) => {
    const target = r
      .split(':')
      .pop()
      .replace(/^refs\/heads\//, '');
    return target === 'HEAD' || target === '@' ? currentBranch(cwd) : target;
  });
  const target = targets.find((t) => PROTECTED_BRANCHES.has(t));
  if (target)
    return `pushing to ${target} is not allowed. Open a pull request from an issue branch.`;
  if (refspecs.length === 0) {
    const branch = currentBranch(cwd);
    if (branch && PROTECTED_BRANCHES.has(branch)) {
      return `pushing from ${branch} is not allowed. Create an issue branch and open a pull request.`;
    }
  }
  return null;
}

// `gh` accepts the repository option before or after the command group.
const GH_OPTIONS_WITH_VALUE = new Set(['-R', '--repo', '--hostname']);

function ghPositionals(args) {
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (GH_OPTIONS_WITH_VALUE.has(args[i])) i++;
    else if (!args[i].startsWith('-')) positional.push(args[i]);
  }
  return positional;
}

function approvesInJson(value) {
  if (!value || typeof value !== 'object') return false;
  if (typeof value.event === 'string' && value.event.toUpperCase() === 'APPROVE') return true;
  if (typeof value.query === 'string' && /\bevent\s*:\s*APPROVE\b/i.test(value.query)) return true;
  return Object.values(value).some(approvesInJson);
}

// The bodies that `gh api --input -` can read on this line: a heredoc, a here-string, or
// what `echo`, `printf` or `cat` writes to the pipe. Quotes are already interpreted.
function ghApiBodies(args, line, commands) {
  if (!args.includes('--input')) return [];
  const bodies = [];
  for (const m of line.matchAll(/<<-?[ \t]*(['"]?)(\w+)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2(?:\n|$)/g)) {
    bodies.push(m[3]);
  }
  for (const words of commands) {
    words.forEach((w, i) => {
      if (w === '<<<' && words[i + 1] !== undefined) bodies.push(words[i + 1]);
      else if (w.startsWith('<<<') && w.length > 3) bodies.push(w.slice(3));
    });
    const [program, ...rest] = words;
    if (['echo', 'printf', 'cat'].includes(basename(program ?? ''))) {
      bodies.push(rest.filter((w) => !w.startsWith('-')).join(' '));
    }
  }
  return bodies;
}

// True when a body approves: by its parsed JSON event, or by the text when it is not JSON.
function bodyApproves(body) {
  try {
    return approvesInJson(JSON.parse(body));
  } catch {
    return /["']?event["']?\s*[:=]\s*["']?APPROVE\b/i.test(body);
  }
}

function ghApiApproves(args, bodies) {
  for (let i = 0; i < args.length - 1; i++) {
    if (!['-f', '-F', '--field', '--raw-field'].includes(args[i])) continue;
    const [key, ...rest] = args[i + 1].split('=');
    const value = rest.join('=');
    if (key === 'event' && value.toUpperCase() === 'APPROVE') return true;
    if (key === 'query' && /\bevent\s*:\s*APPROVE\b/i.test(value)) return true;
  }
  return bodies.some(bodyApproves);
}

function checkGh(args, line, commands) {
  const [group, action] = ghPositionals(args);
  if (group === 'pr' && action === 'merge')
    return 'agents never merge pull requests. The maintainer merges.';
  if (
    group === 'pr' &&
    action === 'review' &&
    (args.includes('--approve') || shortFlags(args).includes('a'))
  ) {
    return 'agents never approve pull requests. Post a Comment review instead.';
  }
  if (group === 'api') {
    // Only the endpoint, the fields and the body the call reads decide; other text on the
    // line (such as a comment that quotes an event) does not.
    const bodies = ghApiBodies(args, line, commands);
    const request = [...args, ...bodies].join('\n');
    if (/pulls\/[^\s/]+\/merge\b|mergePullRequest|enablePullRequestAutoMerge/.test(request)) {
      return 'agents never merge pull requests, also through the API.';
    }
    if (ghApiApproves(args, bodies))
      return 'agents never approve pull requests, also through the API.';
  }
  return null;
}

const AWS_OPTIONS_WITH_VALUE = new Set([
  '--profile',
  '--region',
  '--output',
  '--query',
  '--endpoint-url',
  '--color',
  '--cli-read-timeout',
  '--cli-connect-timeout',
  '--ca-bundle',
  '--cli-binary-format',
]);
const AWS_READ_OPERATION = /^(describe|list|get|filter|simulate|lookup|search|batch-get|head)-/;

function checkAws(args) {
  // Global options (such as --region or --no-cli-pager) can come before or after the service,
  // so the service and the operation are the first two words that are not options or their values.
  const positional = [];
  for (let i = 0; i < args.length && positional.length < 2; i++) {
    if (args[i].startsWith('-')) {
      if (AWS_OPTIONS_WITH_VALUE.has(args[i]) && args[i + 1] !== undefined) i++;
    } else positional.push(args[i]);
  }
  const [service, operation] = positional;
  if (
    !service ||
    service === 'help' ||
    !operation ||
    operation === 'help' ||
    operation.startsWith('-')
  )
    return null;
  // A wrapper such as `aws ... "$@"` forwards its arguments: only literal calls can be checked.
  if (service.startsWith('$')) return null;
  if (service === 'configure' || (service === 'sso' && ['login', 'logout'].includes(operation)))
    return null;
  if (service === 's3' && operation === 'ls') return null;
  if (operation === 'wait' || (service === 'logs' && operation === 'tail')) return null;
  if (AWS_READ_OPERATION.test(operation)) return null;
  return `aws ${service} ${operation} is not read-only. Agents only read AWS (describe-, list-, get-); the maintainer runs changes.`;
}

const TERRAFORM_WRITES = new Set([
  'apply',
  'destroy',
  'import',
  'taint',
  'untaint',
  'force-unlock',
  'refresh',
]);
const TERRAFORM_STATE_WRITES = new Set(['rm', 'mv', 'push', 'replace-provider']);

function checkTerraform(args) {
  const positional = args.filter((a) => !a.startsWith('-'));
  const [sub, action] = positional;
  if (TERRAFORM_WRITES.has(sub))
    return `terraform ${sub} is not allowed outside CI. Changes go through a pull request.`;
  if (sub === 'state' && TERRAFORM_STATE_WRITES.has(action))
    return `terraform state ${action} is not allowed outside CI.`;
  if (sub === 'workspace' && action === 'delete')
    return 'terraform workspace delete is not allowed outside CI.';
  return null;
}

// Returns the reason a command line is blocked, or null when it is allowed.
export function checkCommand(line, cwd = process.cwd()) {
  const commands = splitCommands(line);
  for (const words of commands) {
    const unwrapped = unwrap(words);
    if (!Array.isArray(unwrapped)) {
      const reason = checkCommand(unwrapped.nested, cwd);
      if (reason) return reason;
      continue;
    }
    const [program, ...args] = unwrapped;
    if (!program) continue;
    const name = basename(program);
    const reason =
      name === 'git'
        ? checkGit(args, cwd)
        : name === 'gh'
          ? checkGh(args, line, commands)
          : name === 'aws'
            ? checkAws(args)
            : name === 'terraform' || name === 'tofu'
              ? checkTerraform(args)
              : null;
    if (reason) return reason;
  }
  return null;
}

async function main() {
  const block = (reason) => {
    process.stderr.write(`Blocked by hooks/guard-commands.mjs: ${reason}\n`);
    process.exit(2);
  };
  if (process.argv[2] === '--check') {
    const reason = checkCommand(process.argv.slice(3).join(' '));
    if (reason) block(reason);
    return;
  }
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  let event;
  try {
    event = JSON.parse(input);
  } catch {
    return;
  }
  const command = event?.tool_input?.command;
  if (typeof command !== 'string') return;
  const reason = checkCommand(command, event.cwd || process.cwd());
  if (reason) block(reason);
}

// import.meta.main is true only when Node runs this file, also through a symbolic link.
if (import.meta.main) await main();
