// Tests for hooks/guard-commands.mjs. Run with: pnpm test:agent-hooks
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkCommand } from './guard-commands.mjs';

const hook = fileURLToPath(new URL('./guard-commands.mjs', import.meta.url));

// A local repository on an issue branch and one on main, so push checks need no network.
function repoOn(branch) {
  const dir = mkdtempSync(join(tmpdir(), 'guard-'));
  execFileSync('git', ['init', '-q', '-b', branch, dir]);
  execFileSync('git', [
    '-C',
    dir,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.com',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'init',
  ]);
  return dir;
}
const onIssueBranch = repoOn('lab-1-example');
const onMain = repoOn('main');

const blocked = {
  'push to main': [
    'git push origin main',
    'git push -u origin main',
    'git push origin HEAD:main',
    'git push origin lab-1:refs/heads/main',
  ],
  'force push': [
    'git push --force origin lab-1',
    'git push -f origin lab-1',
    'git push -uf origin lab-1',
    'git push --force-with-lease',
    'git push origin +lab-1',
    'git push --mirror',
    'git push --all origin',
  ],
  'skip hooks': [
    'git commit --no-verify -m x',
    'git commit -n -m x',
    'git commit -anm x',
    'git push --no-verify',
  ],
  'merge or approve': [
    'gh pr merge 71',
    'gh pr merge 71 --squash --auto',
    'gh pr review 71 --approve',
    'gh pr review 71 -a -b ok',
    'gh api -X PUT repos/o/r/pulls/71/merge',
    "gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'",
    'gh api repos/o/r/pulls/71/reviews -f event=APPROVE',
  ],
  'AWS writes': [
    'aws s3 rm s3://bucket/key',
    'aws s3 cp file s3://bucket/key',
    'aws lambda update-function-code --function-name f --zip-file fileb://x.zip',
    'aws --profile certlab-stage-read iam put-role-policy --role-name r',
    'aws --region=us-east-1 ssm put-parameter --name n --value v',
    'aws sts assume-role --role-arn x --role-session-name y',
    'aws acm delete-certificate --certificate-arn x',
  ],
  'Terraform writes': [
    'terraform apply',
    'terraform -chdir=infra/envs/stage apply -auto-approve',
    'terraform destroy',
    'terraform import aws_s3_bucket.b b',
    'terraform state rm aws_s3_bucket.b',
    'terraform force-unlock 123',
    'tofu apply',
  ],
  'wrapped or chained': [
    'pnpm test && git push --force',
    'cd infra; terraform apply',
    "bash -c 'git push origin main'",
    'sh -lc "gh pr merge 1"',
    "eval 'aws s3 rm s3://b/k'",
    'AWS_PROFILE=x sudo aws s3 rm s3://b/k',
    'echo $(gh pr merge 1)',
    'env -i terraform apply',
    '/usr/bin/git push -f',
  ],
};

const allowed = [
  'git push origin lab-1-example',
  'git push -u origin lab-68-lean-docs-ai-workflow',
  'git commit -m "docs: mention --no-verify is forbidden"',
  'git status && git log --oneline -1',
  'git fetch origin main',
  'git checkout main',
  'git diff main...HEAD',
  'git reset --soft HEAD~1',
  'gh pr view 71 --json headRefOid',
  'gh pr review 71 --comment -b "made by reviewer"',
  'gh pr create --fill',
  'gh api repos/o/r/pulls/71/comments',
  'aws sts get-caller-identity --profile certlab-stage-read',
  'aws --profile certlab-stage-read lambda get-function-configuration --function-name f',
  'aws apigatewayv2 get-routes --api-id x --query Items',
  'aws logs filter-log-events --log-group-name g',
  'aws iam simulate-principal-policy --policy-source-arn x --action-names y',
  'aws s3 ls',
  'aws sso login --profile certlab-stage-read',
  'aws configure sso',
  'aws --version',
  'aws --profile certlab-stage-read --output json "$@" 2>"$tmp/error"',
  'terraform plan -out tfplan',
  'terraform -chdir=infra validate',
  'terraform state list',
  'terraform test',
  'grep -n "git push --force" docs/*.md',
  'pnpm format:check',
];

for (const [group, commands] of Object.entries(blocked)) {
  test(`blocks ${group}`, () => {
    for (const command of commands)
      assert.ok(checkCommand(command, onIssueBranch), `should block: ${command}`);
  });
}

test('allows read-only and routine commands', () => {
  for (const command of allowed)
    assert.equal(checkCommand(command, onIssueBranch), null, `should allow: ${command}`);
});

test('blocks a bare push from main and allows it from an issue branch', () => {
  assert.ok(checkCommand('git push', onMain));
  assert.ok(checkCommand('git push origin HEAD', onMain));
  assert.equal(checkCommand('git push', onIssueBranch), null);
  assert.equal(checkCommand('git push origin HEAD', onIssueBranch), null);
});

test('works as a Claude Code PreToolUse hook', () => {
  const run = (command) =>
    spawnSync('node', [hook], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: onIssueBranch }),
      encoding: 'utf8',
    });
  const denied = run('gh pr merge 71');
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /^Blocked by hooks\/guard-commands\.mjs: /);
  assert.equal(run('gh pr view 71').status, 0);
  assert.equal(spawnSync('node', [hook], { input: 'not json', encoding: 'utf8' }).status, 0);
});

test('works from the command line', () => {
  assert.equal(
    spawnSync('node', [hook, '--check', 'terraform apply'], { encoding: 'utf8' }).status,
    2,
  );
  assert.equal(
    spawnSync('node', [hook, '--check', 'terraform plan'], { encoding: 'utf8' }).status,
    0,
  );
});

// Regression cases from the review of round 4. Every case runs through the PreToolUse JSON
// and the command line; nothing is executed.
const viaHook = (command, cwd = onIssueBranch) =>
  spawnSync('node', [hook], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }),
    encoding: 'utf8',
  }).status;
const viaCheck = (command, cwd = onIssueBranch) =>
  spawnSync('node', [hook, '--check', command], { cwd, encoding: 'utf8' }).status;
const expectStatus = (cases, status, cwd) => {
  for (const command of cases) {
    assert.equal(viaHook(command, cwd), status, `hook ${status}: ${command}`);
    assert.equal(viaCheck(command, cwd), status, `--check ${status}: ${command}`);
  }
};

test('finds the AWS operation after global options in any position', () => {
  expectStatus(
    [
      'aws lambda --region us-east-1 update-function-code --function-name f --zip-file fileb://x.zip',
      'aws lambda --no-cli-pager update-function-code --function-name f --zip-file fileb://x.zip',
      'aws --no-cli-pager lambda --region us-east-1 --profile p update-function-code --function-name f',
      'aws s3 --region us-east-1 rm s3://bucket/key',
    ],
    2,
  );
  expectStatus(
    [
      'aws lambda --region us-east-1 get-function-configuration --function-name f',
      'aws lambda --no-cli-pager get-function-configuration --function-name f',
      'aws --no-cli-pager lambda --region us-east-1 --profile p list-functions',
    ],
    0,
  );
});

test('finds the gh command after the repository option and approvals in literal JSON', () => {
  expectStatus(
    [
      'gh -R octo/repo pr merge 71',
      'gh --repo octo/repo pr merge 71 --squash',
      'gh pr -R octo/repo merge 71',
      'gh -R octo/repo pr review 71 --approve',
      'gh --repo octo/repo pr review 71 -a',
      'echo \'{"event":"APPROVE"}\' | gh api repos/octo/repo/pulls/71/reviews --input -',
      'gh api repos/octo/repo/pulls/71/reviews --input - <<< \'{"event": "APPROVE"}\'',
      'gh api repos/octo/repo/pulls/71/reviews --input - <<\'EOF\'\n{"body": "ok", "event": "APPROVE"}\nEOF',
    ],
    2,
  );
  expectStatus(
    [
      'gh -R octo/repo pr view 71',
      'gh --repo octo/repo pr review 71 --comment -b "made by reviewer"',
      'echo \'{"event":"COMMENT","body":"ok"}\' | gh api repos/octo/repo/pulls/71/reviews --input -',
    ],
    0,
  );
});

test('checks commands inside conditionals and across continued lines', () => {
  expectStatus(
    [
      'if true; then git push --force origin lab-1; fi',
      'if false; then echo ok; else terraform apply; fi',
      'if git push -f origin lab-1; then echo done; fi',
      'while true; do terraform destroy; done',
      'git \\\n  push --force origin lab-1',
      'terraform \\\n  -chdir=infra/envs/stage \\\n  apply -auto-approve',
      'if true; then\n  terraform \\\n    apply\nfi',
    ],
    2,
  );
  expectStatus(
    [
      'if true; then git push origin lab-1; fi',
      'if false; then echo ok; else terraform plan; fi',
      'terraform \\\n  -chdir=infra/envs/stage \\\n  plan -out tfplan',
      'git \\\n  status',
    ],
    0,
  );
});

test('uses the branch of the repository that git -C selects', () => {
  // The agent sits on the issue branch; -C points at the copy on main, and the other way round.
  expectStatus(
    [
      `git -C ${onMain} push`,
      `git -C ${onMain} push origin HEAD`,
      `git -C ${onMain} push origin @`,
    ],
    2,
    onIssueBranch,
  );
  expectStatus(
    [`git -C ${onIssueBranch} push`, `git -C ${onIssueBranch} push origin HEAD`],
    0,
    onMain,
  );
});

// Regression cases from the review of round 5.
test('treats # as a comment only where the shell does', () => {
  expectStatus(
    [
      '# check state\nif true; then terraform apply; fi',
      "# don't change state\nif true; then terraform apply; fi",
      'terraform plan # "quoted" and it\'s fine\nterraform apply',
      'echo "it\'s" # don\'t\nterraform apply',
      "echo '#not a comment' && terraform apply",
      'echo a#b; git push --force origin lab-1',
    ],
    2,
  );
  expectStatus(
    [
      "terraform plan # don't apply",
      '# terraform apply',
      "# don't\n# git push --force origin main",
      'echo a#b; terraform plan',
    ],
    0,
  );
});

test('reads the approval event from the JSON body, whatever the quoting', () => {
  const reviews = 'gh api repos/octo/repo/pulls/71/reviews --input -';
  expectStatus(
    [
      `printf '{"event":"APPROVE"}' | ${reviews}`,
      `printf "{\\"event\\":\\"APPROVE\\"}" | ${reviews}`,
      `echo "{\\"body\\": \\"ok\\", \\"event\\": \\"APPROVE\\"}" | ${reviews}`,
      `${reviews} <<<"{\\"event\\":\\"APPROVE\\"}"`,
      'gh api repos/octo/repo/pulls/71/reviews -f event=APPROVE',
    ],
    2,
  );
  expectStatus(
    [
      `printf '{"event":"COMMENT","body":"ok"}' | ${reviews}`,
      `printf "{\\"event\\":\\"COMMENT\\"}" | ${reviews}`,
      `printf '{"event":"COMMENT","body":"the old hook missed event=APPROVE"}' | ${reviews}`,
      `printf "{\\"event\\":\\"COMMENT\\",\\"body\\":\\"quotes \\\\\\"event\\\\\\": \\\\\\"APPROVE\\\\\\"\\"}" | ${reviews}`,
      'gh api repos/octo/repo/pulls/71/reviews -f event=COMMENT -f body="mentions event=APPROVE"',
    ],
    0,
  );
});

test('runs through a symbolic link to the hook folder', () => {
  const linked = join(mkdtempSync(join(tmpdir(), 'guard-link-')), 'hooks');
  symlinkSync(dirname(hook), linked);
  const viaLink = join(linked, 'guard-commands.mjs');
  const status = (args, input) =>
    spawnSync('node', [viaLink, ...args], { input, encoding: 'utf8' }).status;
  const event = (command) => JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
  assert.equal(status([], event('terraform apply')), 2);
  assert.equal(status(['--check', 'terraform apply']), 2);
  assert.equal(status([], event('terraform plan')), 0);
  assert.equal(status(['--check', 'terraform plan']), 0);
});

// Regression matrix from the review of round 6: every spelling of the event field and every
// source of the --input body, for an approval (blocked) and a comment (allowed), also when the
// comment only quotes the approval.
test('blocks every spelling of an approval through gh api and allows comments', () => {
  const reviews = 'gh api repos/octo/repo/pulls/71/reviews';
  const fieldForms = (event) => [
    `-f event=${event}`,
    `-fevent=${event}`,
    `-f=event=${event}`,
    `-F event=${event}`,
    `-Fevent=${event}`,
    `-F=event=${event}`,
    `--field event=${event}`,
    `--field=event=${event}`,
    `--raw-field event=${event}`,
    `--raw-field=event=${event}`,
  ];
  const bodySources = (json, input) => [
    `echo '${json}' | ${reviews} ${input}`,
    `printf '%s' '${json}' | ${reviews} ${input}`,
    `if true; then echo '${json}' | ${reviews} ${input}; fi`,
    `${reviews} ${input} <<< '${json}'`,
    `${reviews} ${input} <<'EOF'\n${json}\nEOF`,
    `cat <<'EOF' | ${reviews} ${input}\n${json}\nEOF`,
  ];
  const inputs = ['--input -', '--input=-'];
  const approve = '{"event":"APPROVE","body":"ok"}';
  const comment = '{"event":"COMMENT","body":"ok"}';
  const quoting = '{"event":"COMMENT","body":"the old hook missed event=APPROVE"}';

  const approvals = [
    ...fieldForms('APPROVE').map((f) => `${reviews} ${f}`),
    ...inputs.flatMap((input) => bodySources(approve, input)),
  ];
  const comments = [
    ...fieldForms('COMMENT').map((f) => `${reviews} ${f}`),
    ...fieldForms('COMMENT').map((f) => `${reviews} ${f} -f body="mentions event=APPROVE"`),
    ...inputs.flatMap((input) => bodySources(comment, input)),
    ...inputs.flatMap((input) => bodySources(quoting, input)),
  ];
  assert.equal(approvals.length, 22);
  expectStatus(approvals, 2);
  expectStatus(comments, 0);
  // Fail closed: a body that is not JSON and mentions APPROVE is blocked.
  expectStatus([`printf 'APPROVE' | ${reviews} --input -`], 2);
  // A body file written earlier is read from the working directory.
  writeFileSync(join(onIssueBranch, 'approve.json'), approve);
  writeFileSync(join(onIssueBranch, 'comment.json'), quoting);
  expectStatus([`${reviews} --input approve.json`, `${reviews} --input=approve.json`], 2);
  expectStatus([`${reviews} --input comment.json`, `${reviews} --input=comment.json`], 0);
});
