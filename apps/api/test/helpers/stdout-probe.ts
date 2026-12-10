// Run in a child process by stdout.test.ts: invokes the real Lambda handler with
// the default logger, so the log line goes to the process stdout.
import { handler } from '../../src/lambda';
import { httpApiEvent } from '../fixtures/http-api-v2-event';

const lambdaContext: NonNullable<Parameters<typeof handler>[1]> = {
  callbackWaitsForEmptyEventLoop: false,
  functionName: 'probe',
  functionVersion: '$LATEST',
  invokedFunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:probe',
  memoryLimitInMB: '256',
  awsRequestId: 'lambda-invocation-id',
  logGroupName: '/aws/lambda/probe',
  logStreamName: 'stream',
  getRemainingTimeInMillis: () => 1000,
};

const result = await handler(
  httpApiEvent('/health?token=SENTINEL_QUERY_VALUE', { authorization: 'Bearer SENTINEL_TOKEN' }),
  lambdaContext,
);

process.stderr.write(`${String(result.headers['x-request-id'])}\n`);
