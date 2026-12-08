import {test} from "node:test";
import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import pg from "pg";
import {pruneExpired} from "./prune-expired.mjs";
import {periodicMaintenance} from "./model-fit-worker-maintenance.mjs";

test("periodic retention retries failures and deletes only configured metadata",async()=>{
  const day=86_400_000,retry=15*60_000;
  let time=100*day,attempts=0,releases=0;
  const queries=[];
  const pool={connect:async()=>{
    attempts++;
    if(attempts===1)throw new Error("temporarily unavailable");
    return {
      query:async(sql,args)=>{queries.push([sql,args?.[0]]);return {rowCount:1};},
      release:()=>{releases++;}
    };
  }};
  const retention=periodicMaintenance({run:()=>pruneExpired(pool,new Date(time)),
    intervalMs:day,retryMs:retry,now:()=>time,onError:error=>assert.match(error.message,/temporarily unavailable/u)});
  await retention();
  time+=retry-1;
  await retention();
  assert.equal(attempts,1);
  time++;
  await retention();
  assert.deepEqual(queries.slice(1,-1).map(([sql,cutoff])=>[
    /^DELETE FROM "([A-Za-z]+)"/u.exec(sql)?.[1],cutoff.getTime()
  ]),[
    ["RateLimitBucket",time],["LoginCode",time],["VerificationToken",time-7*day],
    ["Session",time-7*day],["AssistantAction",time-30*day]
  ]);
  assert.equal(queries[0][0],"BEGIN");
  assert.equal(queries.at(-1)[0],"COMMIT");
  const receiptQuery=queries.find(([sql])=>sql.startsWith('DELETE FROM "AssistantAction"'))[0];
  assert.match(receiptQuery,/receipt\."intent" <> 'conversation'/u);
  assert.match(receiptQuery,/conversation\."userId" = receipt\."userId"/u);
  assert.match(receiptQuery,/conversation\.result->>'analysisRequestId' = receipt\."requestId"::text/u);
  time+=day-1;
  await retention();
  assert.equal(attempts,2);
  time++;
  await retention();
  assert.equal(attempts,3);
  assert.equal(releases,2);
});

test("retention cleanup deletes only expired metadata, not future login and rate-limit records",async t=>{
  if(!process.env.DATABASE_URL){t.skip("requires migrated test PostgreSQL");return;}
  const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,max:2,
    connectionTimeoutMillis:3000});
  const makeKey=()=>randomBytes(32).toString("hex");
  const oldBucket=makeKey(),newBucket=makeKey();
  const oldCode=makeKey(),newCode=makeKey();
  const now=new Date(),before=new Date(now.getTime()-86400000),
    after=new Date(now.getTime()+86400000);
  try{
    for(const [key,date] of [[oldBucket,before],[newBucket,after]]){
      await pool.query('INSERT INTO "RateLimitBucket" ("key","hits","expiresAt") VALUES ($1,1,$2)',[key,date]);
    }
    for(const [key,date] of [[oldCode,before],[newCode,after]]){
      await pool.query('INSERT INTO "LoginCode" ("codeHash","expiresAt") VALUES ($1,$2)',[key,date]);
    }
    const result=await pruneExpired(pool,now);
    assert.ok(result.rateLimitBuckets>=1);
    assert.ok(result.loginCodes>=1);
    assert.equal((await pool.query('SELECT "key" FROM "RateLimitBucket" WHERE "key"=$1',[oldBucket])).rowCount,0);
    assert.equal((await pool.query('SELECT "key" FROM "RateLimitBucket" WHERE "key"=$1',[newBucket])).rowCount,1);
    assert.equal((await pool.query('SELECT "codeHash" FROM "LoginCode" WHERE "codeHash"=$1',[oldCode])).rowCount,0);
    assert.equal((await pool.query('SELECT "codeHash" FROM "LoginCode" WHERE "codeHash"=$1',[newCode])).rowCount,1);
    assert.ok(Object.hasOwn(result,"expiredAssistantReceipts"));
    assert.equal((await pruneExpired(pool,now)).rateLimitBuckets,0);
  }finally{
    await pool.query('DELETE FROM "RateLimitBucket" WHERE "key"=ANY($1::text[])',[[oldBucket,newBucket]]).catch(()=>{});
    await pool.query('DELETE FROM "LoginCode" WHERE "codeHash"=ANY($1::text[])',[[oldCode,newCode]]).catch(()=>{});
    await pool.end();
  }
});
