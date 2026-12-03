import { createHash } from 'node:crypto';
import { ConditionalCheckFailedException, GetItemCommand, UpdateItemCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { RateLimiter, SpendStore } from 'refund-agent/demo';

// Shared state for many instances: one table, two kinds of item.
//   spend#YYYY-MM-DD        usd    the day's model spend, read by the client's budget check before every call
//   visitor#<hash>#<hour>   n      requests from one visitor in one clock hour
// Every item has a ttl, so the table empties itself. Visitors are stored as a salted hash, never a raw IP.

type Ddb = Pick<DynamoDBClient, 'send'>;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function dynamoSpend(ddb: Ddb, table: string, clock: () => number = Date.now): SpendStore {
  const key = () => ({ pk: { S: `spend#${day(clock())}` } });
  return {
    async today() {
      const r = await ddb.send(new GetItemCommand({ TableName: table, Key: key(), ConsistentRead: true }));
      return Number(r.Item?.usd?.N ?? 0);
    },
    async add(usd) {
      if (!(usd > 0)) return;
      const ttl = Math.floor(clock() / 1000) + 3 * 86_400;
      await ddb.send(new UpdateItemCommand({
        TableName: table, Key: key(),
        UpdateExpression: 'ADD usd :u SET #ttl = :t',
        ExpressionAttributeNames: { '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':u': { N: String(usd) }, ':t': { N: String(ttl) } },
      }));
    },
  };
}

export const visitorHash = (visitor: string, salt: string) => createHash('sha256').update(`${salt}:${visitor}`).digest('hex').slice(0, 32);

/** At most `perHour` requests per visitor per clock hour. One atomic conditional update, so concurrent requests can't race past it. */
export function dynamoRateLimiter(ddb: Ddb, table: string, perHour: number, salt: string, clock: () => number = Date.now): RateLimiter {
  return {
    async allow(visitor) {
      const hour = Math.floor(clock() / 3_600_000);
      try {
        await ddb.send(new UpdateItemCommand({
          TableName: table,
          Key: { pk: { S: `visitor#${visitorHash(visitor, salt)}#${hour}` } },
          UpdateExpression: 'ADD n :one SET #ttl = :t',
          ConditionExpression: 'attribute_not_exists(n) OR n < :max',
          ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: { ':one': { N: '1' }, ':max': { N: String(perHour) }, ':t': { N: String((hour + 2) * 3600) } },
        }));
        return true;
      } catch (e) {
        if (e instanceof ConditionalCheckFailedException || (e as Error).name === 'ConditionalCheckFailedException') return false;
        throw e;
      }
    },
  };
}
