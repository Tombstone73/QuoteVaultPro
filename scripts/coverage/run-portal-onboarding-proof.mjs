// Fresh loopback cluster per run. Never load .env, inherit service credentials, or download tools.
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,rmSync} from 'node:fs';
import {devNull} from 'node:os';
import net from 'node:net';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const cwd=fileURLToPath(new URL('../../',import.meta.url));
const tmp=mkdtempSync(path.join(cwd,'node_modules','.portal-proof-')),data=path.join(tmp,'data');
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(path|systemroot|comspec|home|userprofile|lang|appdata|localappdata)$/i.test(k)));
Object.assign(env,{TEMP:tmp,TMP:tmp,DOTENV_CONFIG_PATH:devNull,NODE_ENV:'test',NODE_OPTIONS:'--experimental-vm-modules --max-old-space-size=6144'});
const localBin=path.join(cwd,'node_modules/.cache/support-pg-validation/runtime/pgsql/bin');
function run(bin,args){const cached=path.join(localBin,path.basename(bin)+'.exe');const p=spawnSync(existsSync(cached)?cached:bin,args,{env,cwd,stdio:bin==='pg_ctl'?'ignore':'inherit',timeout:240000});if(p.error||p.status!==0)throw Error(`${bin}: ${p.error??p.status}`);}
let started=false;
try{
  const probe=net.createServer();await new Promise((r,j)=>probe.once('error',j).listen(0,'127.0.0.1',r));const port=probe.address().port;await new Promise(r=>probe.close(r));
  run('initdb',['-D',data,'-U','witness','-A','trust','--encoding=UTF8','--locale=C']);
  run('pg_ctl',['-D',data,'-l',path.join(tmp,'pg.log'),'-o',`-h 127.0.0.1 -p ${port}`,'-w','start']);started=true;
  run('createdb',['-h','127.0.0.1','-p',String(port),'-U','witness','ph_portal_proof_test']);
  const url=`postgresql://witness@127.0.0.1:${port}/ph_portal_proof_test`;env.DATABASE_URL=url;
  run(process.execPath,['--import','tsx','--input-type=module','-e',`
    import * as schema from './shared/schema.ts';import {generateDrizzleJson,generateMigration} from 'drizzle-kit/api';import pg from 'pg';
    const ddl=await generateMigration(generateDrizzleJson({}),generateDrizzleJson(schema));
    ddl.sort((a,b)=>Number(a.startsWith('ALTER TABLE'))-Number(b.startsWith('ALTER TABLE')));
    const client=new pg.Client({connectionString:process.env.DATABASE_URL});await client.connect();try{await client.query(ddl.join(';\\n'));}finally{await client.end();}`]);
  run('psql',['-X','-v','ON_ERROR_STOP=1','-c','ALTER TABLE ai_idempotency_records ADD UNIQUE (org_id,actor_user_id,command_name,command_version,idempotency_key)','-d',url]);
  run('psql',['-X','-v','ON_ERROR_STOP=1','-f','server/db/migrations_v2/0275_portal_mail_submissions.sql','-d',url]);
  delete env.DATABASE_URL;env.TEST_DATABASE_URL=url;env.PH_PORTAL_EVIDENCE=path.join(tmp,'evidence.jsonl');
  run(process.execPath,['node_modules/jest/bin/jest.js','--config','jest.local-postgres.config.js','--cacheDirectory','node_modules/.cache/jest-portal-branches','--runInBand','--runTestsByPath','server/tests/portalOnboardingBranches.postgres.integration.ts']);
  if(process.argv.includes('--write-evidence'))copyFileSync(env.PH_PORTAL_EVIDENCE,path.join(cwd,'scripts/coverage/portal-onboarding-branches.evidence.jsonl'));
}finally{if(started)run('pg_ctl',['-D',data,'-m','fast','-w','stop']);rmSync(tmp,{recursive:true,force:true,maxRetries:8,retryDelay:250});}
