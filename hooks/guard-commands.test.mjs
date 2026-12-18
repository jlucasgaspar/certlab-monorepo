// Tests for hooks/guard-commands.mjs. Run with: pnpm test:agent-hooks
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
