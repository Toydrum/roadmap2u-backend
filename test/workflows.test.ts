import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { adultPrivacyMode, privateAdolescentMode } from '../lambda/privacy/consent';
import { resolvePrivacyDeployment } from '../scripts/privacy-deployment.mjs';

function workflow(name: string): string {
  const path = join(process.cwd(), '.github', 'workflows', name);
  expect(existsSync(path), `Missing workflow ${path}`).toBe(true);
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

function document(name: string): string {
  const path = join(process.cwd(), 'docs', name);
  expect(existsSync(path), `Missing document ${path}`).toBe(true);
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

function repositoryFile(name: string): string {
  const path = join(process.cwd(), name);
  expect(existsSync(path), `Missing repository file ${path}`).toBe(true);
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

function namedStep(contents: string, name: string): string {
  const marker = `      - name: ${name}`;
  const start = contents.indexOf(marker);
  expect(start, `Missing workflow step ${name}`).toBeGreaterThan(-1);
  const end = contents.indexOf('\n      - name:', start + marker.length);
  return contents.slice(start, end === -1 ? contents.length : end);
}

function privacyDispatchInputs(contents: string): Record<
  string,
  { type: string; default: string; options: unknown[] }
> {
  // Reuse the YAML parser shipped by the locked CDK dependency. YAML 1.1
  // resolves plain `off` to false before GitHub validates choice strings.
  const require = createRequire(import.meta.url);
  const cdkRequire = createRequire(require.resolve('aws-cdk-lib/package.json'));
  const yaml = cdkRequire('yaml');
  const section = contents.match(/^  workflow_dispatch:\r?\n([\s\S]*?)(?=^\S)/m)?.[1];
  expect(section, 'Missing workflow_dispatch input definitions').toBeDefined();
  return yaml.parse(section, { version: '1.1' }).inputs;
}

describe('backend GitHub Actions', () => {
  it.each(['keep', 'off', 'enforce'])(
    'validates a release without inheriting the deployment privacy request %s',
    (requested) => {
      const require = createRequire(import.meta.url);
      const cdkRequire = createRequire(require.resolve('aws-cdk-lib/package.json'));
      const job = cdkRequire('yaml').parse(workflow('deploy.yml'), { version: '1.1' }).jobs
        .deploy as { env: Record<string, string>; steps: { name: string; env?: Record<string, string> }[] };
      const validation = job.steps.find((step) => step.name === 'Validate release');
      expect(validation).toBeDefined();
      expect(job.env.ADULT_PRIVACY_MODE).toBe('${{ needs.prepare.outputs.adult_privacy_mode }}');
      expect(job.env.PRIVATE_ADOLESCENT_MODE).toBe('${{ needs.prepare.outputs.private_adolescent_mode }}');
      try {
        for (const key of ['ADULT_PRIVACY_MODE', 'PRIVATE_ADOLESCENT_MODE'])
          vi.stubEnv(key, validation!.env?.[key] ?? requested);
        // Run the actual runtime readers with GitHub's step-over-job environment merge.
        expect(adultPrivacyMode()).toBe('off');
        expect(privateAdolescentMode()).toBe('off');
      } finally {
        vi.unstubAllEnvs();
      }
      // Validation isolation must not change the requested CloudFormation action.
      const result = resolvePrivacyDeployment({ stage: 'dev', operation: 'deploy',
        adult: requested, adolescent: requested,
        releaseTemplate: { Parameters: { AdultPrivacyMode: { AllowedValues: ['off', 'enforce'] },
          PrivateAdolescentMode: { AllowedValues: ['off', 'enforce'] } } },
        currentStack: { Parameters: [{ ParameterKey: 'AdultPrivacyMode', ParameterValue: 'enforce' },
          { ParameterKey: 'PrivateAdolescentMode', ParameterValue: 'enforce' }] },
      });
      expect(result.expected).toEqual({ adult: requested === 'keep' ? 'enforce' : requested,
        adolescent: requested === 'keep' ? 'enforce' : requested });
      if (requested === 'keep') expect(result.parameters).toEqual([]);
    },
  );
  it.each(['adult_privacy_mode', 'private_adolescent_mode'])(
    'accepts the literal off string for dispatch input %s under YAML 1.1',
    (name) => {
      const input = privacyDispatchInputs(workflow('deploy.yml'))[name];
      expect(input.type).toBe('choice');
      expect(input.default).toBe('keep');
      expect(input.options).toEqual(['keep', 'off', 'enforce']);
      expect(input.options).toContain('off');
      expect(input.options.every((value) => typeof value === 'string')).toBe(true);
    },
  );
  it('exposes owner-only commercial config CLIs with versioned individual purchase inputs', () => {
    const packageJson = JSON.parse(repositoryFile('package.json')) as {
      scripts: Record<string, string>;
    };
    expect(packageJson.scripts).toMatchObject({
      'commercial:bootstrap': 'node scripts/bootstrap-commercial-flags.mjs',
      'commercial:set': 'node scripts/set-commercial-flags.mjs',
      'commercial:freeze': 'node scripts/freeze-commercial-cutover.mjs',
    });
    const sources = [
      repositoryFile(join('scripts', 'bootstrap-commercial-flags.mjs')),
      repositoryFile(join('scripts', 'set-commercial-flags.mjs')),
      repositoryFile(join('scripts', 'freeze-commercial-cutover.mjs')),
      repositoryFile(join('scripts', 'lib', 'commercial-config-cli.mjs')),
    ].join('\n');
    expect(sources).toContain('AWS4-HMAC-SHA256');
    expect(sources).toContain('commercial-flag-operator');
    expect(sources).toContain('commercial-migration');
    expect(sources).toContain("'premium-payments-enabled'");
    expect(sources).toContain("'schema-version'");
    expect(sources).toContain("'payment-scope'");
    expect(sources).toContain("'individual-checkout-enabled'");
  });

  it('runs reproducible contract, type, test and three-stage synth checks', () => {
    const contents = workflow('ci.yml');
    expect(contents).toContain('pull_request:');
    expect(contents).toContain(
      'npm install --global npm@10.9.8 --ignore-scripts --no-audit --no-fund',
    );
    expect(contents).toContain('test "$(npm --version)" = "10.9.8"');
    expect(contents).toContain('npm ci --ignore-scripts --no-audit --no-fund');
    expect(contents).toContain('npm run contracts:check');
    expect(contents).toContain('npm run typecheck');
    expect(contents).toContain('npm test');
    expect(contents).toContain('npx --no-install cdk synth');
    expect(contents).not.toMatch(/uses:\s+\S+@v\d/);
    for (const stage of ['dev', 'test', 'prod']) {
      expect(contents).toContain(`stage=${stage}`);
    }
  });

  it('checks out and verifies the exact locked frontend contract source in CI', () => {
    const contents = workflow('ci.yml');
    const resolve = namedStep(contents, 'Resolve pinned frontend contract source');
    const checkout = namedStep(contents, 'Checkout pinned frontend contract source');
    const verify = namedStep(contents, 'Verify pinned frontend contract source');

    expect(resolve).toContain('node scripts/verify-contract-source.mjs resolve');
    expect(resolve).toContain('--github-output "$GITHUB_OUTPUT"');
    expect(checkout).toContain('repository: Toydrum/RoadMap2U');
    expect(checkout).toContain('ref: ${{ steps.contract-source.outputs.commit_sha }}');
    expect(contents.match(/repository: Toydrum\/RoadMap2U/g) ?? []).toHaveLength(1);
    expect(verify).toContain('node scripts/verify-contract-source.mjs verify');
    expect(verify).toContain('--frontend-root "${GITHUB_WORKSPACE}/RoadMap2U"');
    expect(contents.indexOf('Verify pinned frontend contract source')).toBeLessThan(
      contents.indexOf('npm run contracts:check'),
    );
    expect(contents).not.toMatch(
      /name: Checkout (?:pinned )?frontend contract source[\s\S]*?repository: Toydrum\/RoadMap2U\n\s+path: RoadMap2U/,
    );
  });

  it('deploys only an exact SHA with OIDC and release-marker promotion proof', () => {
    const contents = workflow('deploy.yml');
    expect(contents.match(/id-token: write/g) ?? []).toHaveLength(1);
    expect(contents.indexOf('id-token: write')).toBeGreaterThan(contents.indexOf('\n  deploy:\n'));
    expect(contents).toContain('npm ci --ignore-scripts --no-audit --no-fund');
    expect(contents).toContain('npx --no-install cdk diff');
    expect(contents).toContain('npx --no-install cdk deploy');
    expect(contents).not.toMatch(/uses:\s+\S+@v\d/);
    expect(contents).toContain("vars.AWS_DEPLOY_ENABLED == 'true'");
    expect(contents).toContain('allowed-account-ids: ${{ vars.AWS_ACCOUNT_ID }}');
    expect(contents).toContain('^[0-9a-f]{40}$');
    expect(contents).not.toContain('ref: main');
    expect(contents).toContain("needs.prepare.outputs.operation == 'deploy'");
    expect(contents).toContain('/backend-releases/${SHA}');
    expect(contents).toContain('/backend-release-sha');
    expect(contents).toContain('aws sts get-caller-identity');
    expect(contents).toContain('(.Parameters | length) == 8');
    expect(contents).toContain('Smoke-test protected API and exact CORS allowlist');
    expect(contents).toContain("tr -d '\\r'");
    expect(contents).not.toContain('describe-stacks +');
    expect(contents.indexOf('cdk diff')).toBeLessThan(contents.indexOf('cdk deploy'));
    expect(contents.indexOf('Smoke-test protected API')).toBeLessThan(
      contents.lastIndexOf('/backend-releases/${SHA}'),
    );
  });

  it('preserves privacy by default and verifies explicit stage activation before publishing markers', () => {
    const contents = workflow('deploy.yml');
    const diff = namedStep(contents, 'Review CDK diff');
    const deploy = namedStep(contents, 'Deploy selected stage');
    const verify = namedStep(contents, 'Verify deployed privacy modes');
    for (const name of ['adult_privacy_mode', 'private_adolescent_mode']) {
      expect(privacyDispatchInputs(contents)[name].options).toEqual(['keep', 'off', 'enforce']);
    }
    expect(contents.match(/default: keep/g)).toHaveLength(2);
    expect(contents).toContain('ADULT_PRIVACY_MODE=keep');
    expect(contents).toContain('PRIVATE_ADOLESCENT_MODE=keep');
    expect(contents).toContain('Rollback must preserve privacy modes.');
    expect(diff).toContain('node scripts/privacy-deployment.mjs');
    expect(diff).toContain('(.Parameters | length) == 0');
    expect(diff).toContain('"${PRIVACY_ARGS[@]}"');
    expect(deploy).toContain('"${PRIVACY_ARGS[@]}"');
    expect(deploy).toContain('--previous-parameters true');
    expect(deploy).toContain('FORCE_ARGS=(--force)');
    expect(verify).toContain('aws lambda get-function-configuration');
    expect(verify).toContain('.ADULT_PRIVACY_MODE == $adult');
    expect(verify).toContain('.PRIVATE_ADOLESCENT_MODE == $adolescent');
    expect(contents.indexOf('Synthesize immutable privacy template')).toBeLessThan(
      contents.indexOf('Review CDK diff'),
    );
    expect(contents.indexOf('Verify deployed privacy modes')).toBeLessThan(
      contents.indexOf('Publish immutable backend release manifest'),
    );
  });

  it('requires and masks the alarm email, passes it to both CDK operations, and exercises the channel', () => {
    const contents = workflow('deploy.yml');
    const ci = workflow('ci.yml');
    const validation = namedStep(contents, 'Validate and mask alarm notification email');
    const diff = namedStep(contents, 'Review CDK diff');
    const deploy = namedStep(contents, 'Deploy selected stage');
    const alarmCheck = namedStep(contents, 'Verify commercial alarm channel');

    for (const step of [validation, diff, deploy, alarmCheck]) {
      expect(step).toContain('ALARM_NOTIFICATION_EMAIL: ${{ secrets.ALARM_NOTIFICATION_EMAIL }}');
    }
    expect(
      contents.match(/ALARM_NOTIFICATION_EMAIL: \$\{\{ secrets\.ALARM_NOTIFICATION_EMAIL \}\}/g) ??
        [],
    ).toHaveLength(4);
    expect(validation).toContain('::add-mask::$ALARM_NOTIFICATION_EMAIL');
    expect(validation).toContain('ALARM_NOTIFICATION_EMAIL is missing or invalid');
    expect(validation).not.toContain('echo "$ALARM_NOTIFICATION_EMAIL"');
    expect(validation.indexOf('if [[ -z "$ALARM_NOTIFICATION_EMAIL"')).toBeLessThan(
      validation.indexOf('::add-mask::$ALARM_NOTIFICATION_EMAIL'),
    );
    expect(
      contents.match(
        /--parameters "Roadmap-\$\{STAGE\}-Backend:AlarmNotificationEmail=\$\{ALARM_NOTIFICATION_EMAIL\}"/g,
      ) ?? [],
    ).toHaveLength(2);
    expect(contents).not.toContain('-c ALARM_NOTIFICATION_EMAIL=');
    expect(repositoryFile(join('bin', 'roadmap.ts'))).not.toContain('ALARM_NOTIFICATION_EMAIL');
    expect(contents.indexOf('Validate and mask alarm notification email')).toBeLessThan(
      contents.indexOf('Review CDK diff'),
    );
    expect(alarmCheck).toContain('aws sns list-subscriptions-by-topic');
    expect(alarmCheck).toContain('roadmap-commercial-alerts-${STAGE}');
    expect(alarmCheck).toContain('SubscriptionArn != "PendingConfirmation"');
    expect(alarmCheck).toContain('--arg email "$ALARM_NOTIFICATION_EMAIL"');
    expect(alarmCheck).toContain('(.Subscriptions | length) == 1');
    expect(alarmCheck).toContain('.Endpoint == $email');
    expect(alarmCheck).toContain('CommercialSyntheticAlarmName');
    expect(alarmCheck).toContain('if [[ "$DEPLOYED_ALARM" == "disabled" ]]');
    expect(alarmCheck.indexOf('exit 0')).toBeLessThan(alarmCheck.indexOf('aws cloudwatch set-alarm-state'));
    expect(alarmCheck).toContain('aws cloudwatch set-alarm-state');
    expect(alarmCheck).toContain('roadmap-commercial-${STAGE}-synthetic');
    expect(alarmCheck).toContain('aws cloudwatch describe-alarms');
    expect(contents.indexOf('Deploy selected stage')).toBeLessThan(
      contents.indexOf('Verify commercial alarm channel'),
    );
    expect(contents.indexOf('Verify commercial alarm channel')).toBeLessThan(
      contents.indexOf('Publish immutable backend release manifest'),
    );
    expect(ci).not.toContain('ALARM_NOTIFICATION_EMAIL');
  });

  it('documents lean alarm profiles, channel verification, and removed fixed-cost signals', () => {
    const runbook = document(join('runbooks', 'commercial-alerts.md'));

    expect(runbook).toContain('ALARM_NOTIFICATION_EMAIL');
    expect(runbook).toContain('PendingConfirmation');
    expect(runbook).toContain('roadmap-commercial-${stage}-synthetic');
    expect(runbook).toContain('| `dev` | 2 | 5 | 7 | API 5xx y la alarma sintética |');
    expect(runbook).toContain('| `test` | 1 | 5 | 6 | Alarma sintética |');
    expect(runbook).toContain('| `prod` | 12 | 14 | 26 |');
    expect(runbook).toContain('`pre-signup` y `post-confirmation`');
    expect(runbook).toContain('ConfigurationDrift');
    expect(runbook).toContain('emitCommercialMetric');
    expect(runbook).toContain('cuatro alarmas de sincronización');
    expect(runbook).toContain('`RoadMap2U/Sync` en los tres ambientes con dimensiones fijas `stage` y `route`');
    expect(runbook).toContain('dos de los últimos tres periodos de cinco minutos');
    expect(runbook).toContain('No se crean alarmas `Duration`');
    expect(runbook).toContain('No se crean alarmas matemáticas de DynamoDB');
    expect(runbook).toContain('`ThrottledRequests` y `SystemErrors`');
    expect(runbook).toContain('Lambda `Errors`, API 5xx o los logs estructurados');
    expect(runbook).toContain('`InvocationSucceeded` ni `InvocationFailed`');
    expect(runbook).toContain('http-api-metrics.html');
    expect(runbook).toContain('no publica una métrica nativa separada para 429');
    expect(runbook).toContain('no completa GATE-100');
    expect(runbook).not.toContain('@gmail.com');
  });

  it('checks out the locked frontend only for deploy and verifies it before contract parity', () => {
    const contents = workflow('deploy.yml');
    const resolve = namedStep(contents, 'Resolve pinned frontend contract source');
    const checkout = namedStep(contents, 'Checkout pinned frontend contract source');
    const verify = namedStep(contents, 'Verify pinned frontend contract source');

    expect(resolve).toContain('node scripts/verify-contract-source.mjs resolve');
    expect(checkout).toContain("if: ${{ needs.prepare.outputs.operation == 'deploy' }}");
    expect(checkout).toContain('repository: Toydrum/RoadMap2U');
    expect(checkout).toContain('ref: ${{ steps.contract-source.outputs.commit_sha }}');
    expect(contents.match(/repository: Toydrum\/RoadMap2U/g) ?? []).toHaveLength(1);
    expect(verify).toContain("if: ${{ needs.prepare.outputs.operation == 'deploy' }}");
    expect(verify).toContain('node scripts/verify-contract-source.mjs verify');
    expect(contents.indexOf('Verify pinned frontend contract source')).toBeLessThan(
      contents.indexOf('npm run contracts:check'),
    );
    expect(contents).not.toMatch(
      /name: Checkout (?:pinned )?frontend contract source[\s\S]*?repository: Toydrum\/RoadMap2U\n\s+path: RoadMap2U/,
    );
  });

  it('waits for custom-domain TLS propagation before CORS smoke checks', () => {
    const contents = workflow('deploy.yml');
    const smoke = contents.indexOf('Smoke-test protected API and exact CORS allowlist');
    const wait = contents.indexOf('API_TLS_READY=false', smoke);
    const cors = contents.indexOf('for ORIGIN in "${ALLOWED_ORIGINS[@]}"', smoke);

    expect(smoke).toBeGreaterThan(-1);
    expect(wait).toBeGreaterThan(smoke);
    expect(wait).toBeLessThan(cors);

    const waitBlock = contents.slice(wait, cors);
    expect(waitBlock).toContain('for ATTEMPT in {1..36}');
    expect(waitBlock).toContain('--connect-timeout 2');
    expect(waitBlock).toContain('--max-time 4');
    expect(waitBlock).toContain('API_TLS_READY=true');
    expect(waitBlock).toContain('break');
    expect(waitBlock).toContain('sleep 5');
    expect(waitBlock).toContain('test "$API_TLS_READY" = "true"');
    expect(waitBlock).toContain('exit 1');
    expect(waitBlock).toContain('"${API_BASE_URL}/v1/me"');
    expect(waitBlock).not.toContain('--insecure');
    expect(waitBlock).not.toMatch(/(^|\s)-k(\s|$)/);
  });

  it('supports a manual exact-main dev deploy and enforces exclusive deploy and rollback gates', () => {
    const contents = workflow('deploy.yml');
    expect(contents).toContain('options: [deploy, promote, rollback]');
    expect(contents).toContain('Manual deploy is allowed only for dev');
    expect(contents).toContain('TRIGGER_EVENT: ${{ github.event_name }}');
    expect(contents).toContain(
      "git fetch --no-tags origin '+refs/heads/main:refs/remotes/origin/main'",
    );
    expect(contents).toContain('test "$SHA" = "$(git rev-parse refs/remotes/origin/main)"');
    expect(contents).toContain("vars.AWS_ROLLBACK_ENABLED == 'true'");
    expect(contents).toContain("vars.AWS_ROLLBACK_ENABLED == 'false'");
    expect(contents).toContain("vars.AWS_DEPLOY_ENABLED == 'false'");
    expect(contents).not.toContain("vars.AWS_ROLLBACK_ENABLED != 'true'");
    expect(contents).not.toContain("vars.AWS_DEPLOY_ENABLED != 'true'");
    expect(contents).toContain("needs.prepare.outputs.operation == 'rollback'");
    expect(contents).toContain('AWS_ROLLBACK_ENABLED: ${{ vars.AWS_ROLLBACK_ENABLED }}');
    expect(contents).toContain('Exactly one of AWS_DEPLOY_ENABLED or AWS_ROLLBACK_ENABLED');
  });

  it('admits only absent or deployable stable stacks before deploy and exact success states after deploy', () => {
    const contents = workflow('deploy.yml');
    const preflight = contents.indexOf('Validate pre-deploy CloudFormation states');
    const diff = contents.indexOf('Review CDK diff');
    const deploy = contents.indexOf('Deploy selected stage');
    const postflight = contents.indexOf('Validate deployed stacks and public configuration');

    expect(preflight).toBeGreaterThan(-1);
    expect(preflight).toBeLessThan(diff);
    expect(diff).toBeLessThan(deploy);
    expect(deploy).toBeLessThan(postflight);
    const preflightContents = contents.slice(preflight, diff);
    const postflightContents = contents.slice(postflight);
    expect(preflightContents).toContain('CREATE_COMPLETE|UPDATE_COMPLETE|UPDATE_ROLLBACK_COMPLETE');
    expect(postflightContents).toContain('CREATE_COMPLETE|UPDATE_COMPLETE');
    expect(postflightContents).not.toContain('UPDATE_ROLLBACK_COMPLETE');
    expect(contents).toContain('ValidationError');
    expect(contents).toContain('does not exist');
    expect(contents).not.toContain('[[ "$STATUS" == *_COMPLETE ]]');
  });

  it('fails closed unless the stage inventory boundary exists before CDK diff', () => {
    const contents = workflow('deploy.yml');
    const gate = namedStep(contents, 'Validate commercial inventory control plane');
    const diff = contents.indexOf('Review CDK diff');

    expect(gate).toContain("--stack-name 'Roadmap-CiBootstrap'");
    expect(gate).toContain('${STAGE}InventoryRuntimeBoundaryArn');
    expect(gate).toContain(
      'policy/roadmap2u/${STAGE}/roadmap2u-${STAGE}-inventory-runtime-boundary',
    );
    expect(gate).toContain('aws iam get-policy');
    expect(gate).toContain('test "$BOUNDARY_OUTPUT" = "$EXPECTED_BOUNDARY_ARN"');
    expect(contents.indexOf('Validate commercial inventory control plane')).toBeLessThan(diff);
  });

  it('matches artifact HMAC capability to the current stage control plane', () => {
    const contents = workflow('deploy.yml');
    const precheck = namedStep(contents, 'Precheck stage HMAC release capability');
    const capability = namedStep(contents, 'Resolve stage HMAC release capability');
    const readiness = namedStep(contents, 'Validate sponsored-access HMAC control plane');
    const legacyReadiness = namedStep(
      contents,
      'Validate legacy sponsored-access HMAC control plane',
    );
    const diff = contents.indexOf('Review CDK diff');
    const manifest = JSON.parse(repositoryFile('shared/backend-release-capabilities.json'));

    expect(manifest.accessCodeHmacStores).toEqual({
      dev: 'ssm-secure-string-v1',
      test: 'ssm-secure-string-v1',
      prod: 'ssm-secure-string-v1',
    });
    expect(capability).toContain('id: hmac-capability');
    expect(precheck).toContain('id: hmac-capability-manifest');
    expect(precheck).toContain('shared/backend-release-capabilities.json');
    expect(precheck).toContain('accessCodeHmacStores[$stage]');
    expect(precheck).toContain('ssm-secure-string-v1');
    expect(precheck).toContain('secrets-manager-v1');
    expect(precheck).toContain('jq -e');
    expect(precheck).toContain('[[ "$OPERATION" != "rollback" ]]');
    expect(precheck).toContain('[[ ! -f "$CAPABILITIES" ]]');
    expect(precheck).toContain('dev|test|prod) EXPECTED_STORE="ssm-secure-string-v1"');
    expect(precheck).not.toContain('prod) EXPECTED_STORE="secrets-manager-v1"');
    expect(precheck).toContain('Artifact HMAC store');
    expect(precheck).toContain('does not match the current');
    expect(capability).toContain('/backend-release-capabilities/${SHA}');
    expect(capability).toContain('aws ssm get-parameter');
    expect(capability).not.toContain('ARTIFACT_STORE="secrets-manager-v1"');
    expect(capability).toContain('Artifact HMAC store');
    expect(capability).toContain('does not match the current');
    expect(capability).toContain('store=$ARTIFACT_STORE');
    expect(contents.indexOf('Precheck stage HMAC release capability')).toBeLessThan(
      contents.indexOf('Configure AWS credentials through OIDC'),
    );
    expect(contents.indexOf('Resolve stage HMAC release capability')).toBeGreaterThan(
      contents.indexOf('Verify AWS account and promotion proof'),
    );

    expect(readiness).toContain("steps.hmac-capability.outputs.store == 'ssm-secure-string-v1'");
    expect(readiness).toContain('aws ssm describe-parameters');
    expect(readiness).toContain('aws ssm list-tags-for-resource');
    expect(readiness).toContain('aws ssm get-resource-policies');
    expect(readiness).toContain('aws secretsmanager describe-secret');
    expect(readiness).toContain('aws secretsmanager get-resource-policy');
    expect(readiness).toContain('.DeletedDate == null');
    expect(readiness).not.toContain('aws ssm get-parameter');
    expect(readiness).not.toContain('--with-decryption');
    expect(readiness).toContain('SecureString');
    expect(readiness).toContain('Standard');
    expect(readiness).toContain('alias/aws/ssm');
    expect(readiness).toContain('${STAGE}RuntimeBoundaryArn');
    expect(readiness).toContain('aws iam get-policy-version');
    expect(readiness).toContain('validate-hmac-runtime-boundary.mjs');
    expect(readiness).toContain('--mode ssm');
    expect(readiness).toContain('--parameter-resource "$PARAMETER_ARN"');
    expect(readiness).toContain('--retained-secret-resource "$RETAINED_SECRET_ARN"');
    expect(readiness).toContain(
      'VALIDATOR_ARGS+=(--retained-secret-resource "$RETAINED_SECRET_ARN")',
    );
    expect(readiness).toContain('test|prod) ;;');
    expect(readiness).toContain('"${VALIDATOR_ARGS[@]}"');
    expect(legacyReadiness).toContain(
      "steps.hmac-capability.outputs.store == 'secrets-manager-v1'",
    );
    expect(legacyReadiness).toContain('aws secretsmanager describe-secret');
    expect(legacyReadiness).toContain('aws secretsmanager get-resource-policy');
    expect(legacyReadiness).not.toContain('aws secretsmanager get-secret-value');
    expect(legacyReadiness).toContain('.DeletedDate == null');
    expect(legacyReadiness).not.toContain('roadmap2u-purpose');
    expect(legacyReadiness).toContain('validate-hmac-runtime-boundary.mjs');
    expect(legacyReadiness).toContain('--mode secrets-manager');
    expect(legacyReadiness).toContain('--retained-secret-resource "$RETAINED_SECRET_ARN"');
    expect(contents.indexOf('Validate sponsored-access HMAC control plane')).toBeLessThan(diff);
    expect(contents.indexOf('Validate legacy sponsored-access HMAC control plane')).toBeLessThan(
      diff,
    );
  });

  it('keeps deployment behind one stage environment approval', () => {
    const contents = workflow('deploy.yml');
    expect(contents.match(/^\s+environment:/gm) ?? []).toHaveLength(1);
    expect(contents).toContain('environment: ${{ needs.prepare.outputs.stage }}');
  });

  it('publishes an immutable validated backend handoff manifest before release markers', () => {
    const contents = workflow('deploy.yml');
    const smoke = contents.indexOf('Smoke-test protected API and exact CORS allowlist');
    const manifest = contents.indexOf('Publish immutable backend release manifest');
    const marker = contents.lastIndexOf(
      'aws ssm put-parameter --name "/roadmap2u/${STAGE}/backend-releases/${SHA}"',
    );
    const pointer = contents.lastIndexOf(
      'aws ssm put-parameter --name "/roadmap2u/${STAGE}/backend-release-sha"',
    );
    const manifestContents = contents.slice(manifest, marker);

    expect(smoke).toBeGreaterThan(-1);
    expect(smoke).toBeLessThan(manifest);
    expect(manifest).toBeLessThan(marker);
    expect(marker).toBeLessThan(pointer);
    expect(manifestContents).toContain('/backend-release-manifests/${SHA}');
    expect(manifestContents).toContain('schemaVersion: 1');
    expect(manifestContents).toContain('stage: $stage');
    expect(manifestContents).toContain('backendReleaseSha: $sha');
    expect(manifestContents).toContain('contractSource: $contractSource[0]');
    expect(manifestContents).toContain('--slurpfile contractSource shared/contracts-source.json');
    expect(manifestContents).toContain('.contractSource.repository == "Toydrum/RoadMap2U"');
    expect(manifestContents).toContain('.contractSource.contractHash == .handoff.contractHash');
    expect(manifestContents).toContain('handoff:');
    for (const key of [
      'region',
      'userPoolId',
      'userPoolClientId',
      'apiBaseUrl',
      'frontendBucket',
      'cloudFrontDistributionId',
      'frontendUrl',
      'contractHash',
    ]) {
      expect(manifestContents).toContain(`${key}:`);
    }
    expect(manifestContents).toContain('ParameterNotFound');
    expect(manifestContents).toContain('jq --compact-output --sort-keys');
    expect(manifestContents).not.toContain('--overwrite');
  });

  it('verifies every application log group with the exact stage retention after deploy', () => {
    const contents = workflow('deploy.yml');
    const retentionStep = namedStep(contents, 'Validate application log retention');
    expect(contents).toContain('dev) EXPECTED_LOG_RETENTION=7');
    expect(contents).toContain('test) EXPECTED_LOG_RETENTION=14');
    expect(contents).toContain('prod) EXPECTED_LOG_RETENTION=30');
    const expectedLogGroups = [
      '/aws/lambda/roadmap-pre-signup-${STAGE}',
      '/aws/lambda/roadmap-post-confirmation-${STAGE}',
      '/aws/lambda/roadmap-commercial-config-broker-${STAGE}',
      '/aws/lambda/roadmap-commercial-inventory-executor-${STAGE}',
      '/aws/lambda/roadmap-account-closure-worker-${STAGE}',
      '/aws/lambda/roadmap-account-closure-reconciler-${STAGE}',
      '/aws/lambda/roadmap-router-${STAGE}',
      '/aws/lambda/roadmap-catalog-${STAGE}',
      '/aws/lambda/roadmap-access-reader-${STAGE}',
      '/aws/lambda/roadmap-account-closure-request-${STAGE}',
      '/aws/apigateway/roadmap-api-${STAGE}',
    ];
    const listedLogGroups = [...retentionStep.matchAll(/^\s+"(\/aws\/[^"\r\n]+)"$/gm)].map(
      (match) => match[1],
    );
    expect(listedLogGroups).toEqual(expectedLogGroups);
    expect(new Set(listedLogGroups).size).toBe(listedLogGroups.length);
    expect(contents).toContain('.retentionInDays == $retention');
    expect(contents.indexOf('Deploy selected stage')).toBeLessThan(
      contents.indexOf('Validate application log retention'),
    );
    expect(contents.indexOf('Validate application log retention')).toBeLessThan(
      contents.indexOf('Publish immutable backend release manifest'),
    );
  });

  it('has a manual identity-only OIDC preflight with no checkout or AWS write API', () => {
    const contents = workflow('oidc-preflight.yml');
    expect(contents).toContain('workflow_dispatch:');
    expect(contents).toContain('options: [dev, test, prod, prod-dns-plan, prod-dns-cutover]');
    expect(contents).toContain('permissions: {}');
    expect(contents).toContain('id-token: write');
    expect(contents).toContain('contains(fromJSON(\'["dev","test","prod"]\'), inputs.stage)');
    expect(contents).toContain("if: ${{ inputs.stage == 'prod-dns-plan' }}");
    expect(contents).toContain("if: ${{ inputs.stage == 'prod-dns-cutover' }}");
    expect(contents).toContain('role-to-assume: ${{ vars.AWS_ROLE_ARN }}');
    expect(contents).toContain('role-to-assume: ${{ vars.DNS_PLAN_ROLE_ARN }}');
    expect(contents).toContain('role-to-assume: ${{ vars.DNS_CUTOVER_ROLE_ARN }}');
    expect(contents).toContain('allowed-account-ids: ${{ vars.AWS_ACCOUNT_ID }}');
    expect(
      contents.match(/aws sts get-caller-identity --query Account --output text/g) ?? [],
    ).toHaveLength(3);
    expect(contents).not.toContain('actions/checkout');
    expect(contents).not.toContain('contents: read');
    expect(contents).not.toContain('contents: write');
    expect(contents).not.toMatch(/aws (cloudformation|ssm|route53|s3|lambda|cognito-idp|iam)\b/);
    expect(contents).not.toMatch(/\b(gh|curl)\s/);
    expect(contents).not.toMatch(/uses:\s+\S+@v\d/);
  });

  it('keeps DNS cutover manual, double gated, backed up and reversible', () => {
    const contents = workflow('dns-cutover.yml');
    expect(contents).toContain('workflow_dispatch:');
    expect(contents).not.toContain('push:');
    expect(contents).not.toMatch(/uses:\s+\S+@v\d/);
    expect(contents).toContain("vars.AWS_DEPLOY_ENABLED == 'true'");
    expect(contents).toContain("inputs.operation == 'cutover'");
    expect(contents).toContain("inputs.operation == 'rollback'");
    expect(contents).toContain("vars.AWS_DEPLOY_ENABLED == 'false'");
    expect(contents).toContain("vars.AWS_ROLLBACK_ENABLED == 'true'");
    expect(contents).not.toContain("vars.AWS_ROLLBACK_ENABLED != 'true'");
    expect(contents).toContain("vars.DNS_CUTOVER_ENABLED == 'true'");
    expect(contents).toContain('AWS_ROLLBACK_ENABLED: ${{ vars.AWS_ROLLBACK_ENABLED }}');
    expect(contents).toContain('test "$AWS_ROLLBACK_ENABLED" = "false"');
    expect(contents).toContain('test "$AWS_DEPLOY_ENABLED" = "false"');
    expect(contents).toContain('test "$AWS_ROLLBACK_ENABLED" = "true"');
    expect(contents).toContain('CUTOVER roadmap2u.com');
    expect(contents).toContain('ROLLBACK roadmap2u.com');
    expect(contents).toContain('DNS_CUTOVER_ROLE_ARN');
    expect(contents).toContain('162.241.62.201');
    expect(contents).toContain('/dns-cutover-backup');
    expect(contents).toContain('Action:"DELETE"');
    expect(contents).toContain('.Distribution.Status == "Deployed"');
    expect(contents).toContain('.Distribution.DistributionConfig.IsIPV6Enabled == true');
    expect(contents).toContain('www.roadmap2u.com:443:$EDGE_IP');
    expect(contents).toContain('https://roadmap2u.com/account?volver=%2Fahora');
    expect(contents.match(/\.AliasTarget\.DNSName \|= rtrimstr\("\."\)/g) ?? []).toHaveLength(2);
    expect(contents.indexOf('IsIPV6Enabled == true')).toBeLessThan(contents.indexOf('Type:"AAAA"'));
    expect(contents).toContain('dns-plan/zone-before.json');
    expect(contents).toContain('dns-plan/zone-unmanaged-before-normalized.json');
    expect(contents).toContain('apply-result/zone-live-after.json');
    expect(contents).toContain('apply-result/zone-unmanaged-live-after-normalized.json');
    expect(contents).toContain('approved-plan/zone-unmanaged-before-normalized.json');
    expect(contents).toContain('.Name == "roadmap2u.com." or .Name == "www.roadmap2u.com."');
    expect(contents).toContain('.Type == "A" or .Type == "AAAA" or .Type == "CNAME"');
    expect(contents.indexOf('list-resource-record-sets')).toBeLessThan(
      contents.indexOf('change-resource-record-sets'),
    );
  });

  it('plans DNS separately and applies only the immutable reviewed artifact', () => {
    const contents = workflow('dns-cutover.yml');
    const applyMarker = '\n  apply:\n';
    expect(contents).toContain(applyMarker);
    const [plan, apply] = contents.split(applyMarker);

    expect(plan).toContain('environment: prod');
    expect(plan).toContain('DNS_PLAN_ROLE_ARN');
    expect(plan).not.toContain('DNS_CUTOVER_ROLE_ARN');
    expect(plan).toContain('current-records.json');
    expect(plan).toContain('forward-batch.json');
    expect(plan).toContain('rollback-batch.json');
    expect(plan).toContain('plan.md');
    expect(plan).toContain('SHA256SUMS');
    expect(plan).toContain('aws acm describe-certificate');
    expect(plan).toContain('resolver-observations.txt');
    expect(plan).toContain('id: upload-plan');
    expect(plan).not.toContain("&& (Type=='A'");
    expect(plan).not.toContain('change-resource-record-sets');

    expect(apply).toContain('needs: plan');
    expect(apply).toContain('environment: prod-dns-cutover');
    expect(apply).toContain('artifact-ids: ${{ needs.plan.outputs.artifact-id }}');
    expect(apply).toContain('merge-multiple: true');
    expect(apply).toContain('actions: read');
    expect(apply).toContain('/actions/artifacts/$ARTIFACT_ID/zip');
    expect(apply).toContain('sha256sum approved-plan.zip');
    expect(apply).toContain('test "$ACTUAL_ARTIFACT_DIGEST" = "$EXPECTED_ARTIFACT_DIGEST"');
    expect(apply).toContain('sha256sum --check SHA256SUMS');
    expect(apply.indexOf('sha256sum approved-plan.zip')).toBeLessThan(
      apply.indexOf('sha256sum --check SHA256SUMS'),
    );
    expect(apply).toContain('sort_by(.Name,.Type,(.SetIdentifier // ""))');
    expect(apply).toContain('change-resource-record-sets');
    expect(apply).toContain('DNS_CUTOVER_ROLE_ARN');
    expect(apply).not.toContain('DNS_PLAN_ROLE_ARN');
  });

  it('documents immutable OIDC trust, custom bootstrap, Cognito mail and rollback gates', () => {
    const setup = document('github-aws-setup.md');
    const deployRunbook = document(join('runbooks', 'deploy.md'));
    const dnsRunbook = document(join('runbooks', 'dns-cutover.md'));
    const operationsRunbook = document(join('runbooks', 'operations.md'));
    const architecture = document('architecture.md');
    const combined = [setup, deployRunbook, architecture].join('\n');

    expect(setup).toContain(
      'repo:Toydrum@61118847/roadmap2u-backend@1307128632:environment:<stage>',
    );
    expect(setup).toContain('repo:Toydrum@61118847/RoadMap2U@741787733:environment:<stage>');
    expect(setup).toContain('proveedor OIDC existente');
    expect(setup).toContain('BootstraplessSynthesizer');
    expect(setup).toContain('bootstrap canónico v34');
    expect(setup).toContain('StageBootstrapTemplateSha256');
    expect(setup).toContain('InventoryRuntimeBoundaryArn');
    expect(deployRunbook).toContain('Validate commercial inventory control plane');
    expect(setup).toContain('cfn-observability');
    expect(setup).toContain('oidc-preflight.yml');
    expect(setup).toContain("'X-GitHub-Api-Version: 2026-03-10'");
    expect(setup).toContain('{"use_default":true,"use_immutable_subject":true}');
    expect(setup).toContain('sub_claim_prefix');
    expect(combined).toContain('AWS_ROLLBACK_ENABLED');
    expect(combined).toContain('HostGator');
    expect(combined).toContain('EmailSendingAccount: COGNITO_DEFAULT');
    expect(combined).toContain('50 correos diarios');
    expect(combined).toContain('sin permisos `ses:*`');
    expect(deployRunbook).toContain('CREATE_COMPLETE');
    expect(deployRunbook).toContain('UPDATE_COMPLETE');
    expect(dnsRunbook).toContain(
      '`AWS_DEPLOY_ENABLED=false`, `AWS_ROLLBACK_ENABLED=true` y `DNS_CUTOVER_ENABLED=true`',
    );
    expect(operationsRunbook).toContain('DELETE SMOKE dev smoke_dev_01');
    expect(operationsRunbook).toContain("'DESTROY dev'");
    expect(operationsRunbook).toContain('reanudable');
    expect(operationsRunbook).toContain('IAM no ofrece una condición');
    expect(operationsRunbook).toContain('broker Lambda');
    expect(setup).not.toContain('no forman parte de esta entrega');
    expect(architecture).not.toContain('deliberadamente **no operativa');
    expect(architecture).toContain('roadmap-commercial-alerts-{stage}');
    expect(architecture).not.toContain(
      'purga de cuentas adultas y observabilidad/alertas operativas',
    );
  });
});
