import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

import type { SecretReader } from '../../modules/auth/runtime';
import { SettingError, type Environment } from '../../modules/auth/settings';

/**
 * Reads the secrets of the Lambda from SSM Parameter Store at cold start. The environment holds
 * only parameter names (`AUTH_SECRET_PARAMETER`, `DATABASE_URL_PARAMETER`), never a value; each
 * value is a `SecureString` that SSM decrypts with the AWS managed key.
 */
export function ssmSecretReader(env: Environment, client = new SSMClient({})): SecretReader {
  return async (setting) => {
    const nameSetting = `${setting}_PARAMETER`;
    const name = env[nameSetting];
    if (name === undefined || name === '') throw new SettingError(nameSetting, 'missing');
    const result = await client.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
    return result.Parameter?.Value;
  };
}
