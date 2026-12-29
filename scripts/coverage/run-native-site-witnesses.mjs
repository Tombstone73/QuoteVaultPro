// No supplied connection strings. Provision an empty, short-lived loopback PG cluster.
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir,devNull} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import net from 'node:net';
import {nativeSiteSourceDigest} from './native-site-source.mjs';

const cwd=fileURLToPath(new URL('../../',import.meta.url));
const scratch=mkdtempSync(path.join(tmpdir(),'ph-native-site-')),data=path.join(scratch,'data');
const pgLog=path.join(scratch,'pg.log');
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(path|systemroot|comspec|temp|tmp|home|userprofile|lang|appdata|localappdata)$/i.test(k)));
Object.assign(env,{DOTENV_CONFIG_PATH:devNull,NODE_ENV:'test',NODE_OPTIONS:'--max-old-space-size=8192 --experimental-vm-modules',PH_NATIVE_SITE_OUTPUT:path.join(scratch,'rows.json')});
const run=(bin,args)=>{const p=spawnSync(bin,args,{env,cwd,encoding:'utf8',stdio:bin==='pg_ctl'?'ignore':['ignore','pipe','pipe'],timeout:180000});if(p.error||p.status!==0)throw Error(`${bin} failed: ${p.error??p.status}\n${p.stdout??''}\n${p.stderr??''}`);};
let started=false;
try {
  const sourceDigest=nativeSiteSourceDigest();
  const probe=net.createServer();await new Promise((r,j)=>probe.once('error',j).listen(0,'127.0.0.1',r));
  const port=probe.address().port;await new Promise(r=>probe.close(r));
  run('initdb',['-D',data,'-U','witness','-A','trust','--encoding=UTF8','--locale=C']);
  try {
    // All clients use loopback TCP. Avoid creating a socket in the runner's system directory.
    run('pg_ctl',['-D',data,'-l',pgLog,'-o',`-h 127.0.0.1 -p ${port} -c unix_socket_directories=`,'-w','start']);
    started=true;
  } catch (error) {
    if (!existsSync(pgLog)) throw error;
    throw new Error(`${error.message}\n${readFileSync(pgLog,'utf8')}`,{cause:error});
  }
  run('createdb',['-h','127.0.0.1','-p',String(port),'-U','witness','ph_native_site_test']);
  const url=`postgresql://witness@127.0.0.1:${port}/ph_native_site_test`;
  env.DATABASE_URL=url;
  run(process.execPath,['node_modules/drizzle-kit/bin.cjs','push','--force']);
  // db:push omits the migration 0126 composite uniqueness constraint used for replay.
  run('psql',['-d',url,'-X','-v','ON_ERROR_STOP=1','-c','ALTER TABLE ai_idempotency_records ADD UNIQUE (org_id, actor_user_id, command_name, command_version, idempotency_key)']);
  // 0037_invoice_email_tracking_and_reminders.sql: conflict target for the native settings writer.
  run('psql',['-d',url,'-X','-v','ON_ERROR_STOP=1','-c','CREATE UNIQUE INDEX IF NOT EXISTS invoice_reminder_settings_organization_id_uidx ON invoice_reminder_settings (organization_id)']);
  delete env.DATABASE_URL;env.TEST_DATABASE_URL=url;
  if(process.argv[2]==='--purchase-receipts'){
    run(process.execPath,['node_modules/jest/bin/jest.js','--config','jest.local-postgres.config.js','--runInBand','--runTestsByPath','server/tests/purchaseOrderReceipts.postgres.integration.ts']);
    console.log('Purchase-order replay and history regression passed.');
  }else if(process.argv[2]==='--configured-chatgpt'){
    if(!/^[0-9a-f]{64}$/.test(process.argv[3]??''))throw Error('Invalid configured mount challenge');
    // Migration 0084's conflict target is not part of db:push's schema projection.
    run('psql',['-d',url,'-X','-v','ON_ERROR_STOP=1','-c','CREATE UNIQUE INDEX IF NOT EXISTS organization_ai_settings_org_uidx ON organization_ai_settings (org_id)']);
    run('psql',['-d',url,'-X','-v','ON_ERROR_STOP=1','-f','server/db/migrations_v2/0286_chatgpt_revoke_submissions.sql']);
    env.PH_CONFIGURED_SITE_OUTPUT=path.join(scratch,'configured.json');
    run(process.execPath,['node_modules/jest/bin/jest.js','--config','jest.local-postgres.config.js','--runInBand','--runTestsByPath','server/tests/chatGptRevoke.postgres.integration.ts']);
    if(nativeSiteSourceDigest()!==sourceDigest)throw Error('Configured mount sources changed during run');
    process.stdout.write(JSON.stringify({challenge:process.argv[3],sourceDigest,rows:JSON.parse(readFileSync(env.PH_CONFIGURED_SITE_OUTPUT,'utf8'))}));
  }else if(['--direct-path-inbound','--direct-path-prepress'].includes(process.argv[2])){
    // db:push does not recreate the migration-defined inbound conflict targets.
    for(const f of ['0104_inbound_email_trust_rules.sql','0245_inbound_email_import_recovery.sql','0246_inbound_gmail_acknowledgements.sql']){
      const sql=readFileSync(path.join(cwd,'server/db/migrations_v2',f),'utf8');
       for(const [ddl] of sql.matchAll(/CREATE UNIQUE INDEX\s+(?:IF NOT EXISTS\s+)?[\w]+\s+ON\s+[^;]+;/gi))run('psql',['-d',url,'-X','-v','ON_ERROR_STOP=1','-c',ddl.replace(/CREATE UNIQUE INDEX\s+(?:IF NOT EXISTS\s+)?/i,'CREATE UNIQUE INDEX IF NOT EXISTS ')]);
    }
    env.PH_DIRECT_PATH_OUTPUT=path.join(scratch,'direct.jsonl');
    const inbound=process.argv[2]==='--direct-path-inbound';
    run(process.execPath,['node_modules/jest/bin/jest.js','--config','jest.local-postgres.config.js','--runInBand','--setupFilesAfterEnv','./server/tests/setupLocalPostgres.ts','./scripts/coverage/direct-path-observer.ts','--testNamePattern',inbound?'native staff pull and persisted GO':'prepress HTTP and reviewed writes|single proof and final artwork decisions','--runTestsByPath',inbound?'server/tests/inboundEmailImport.postgres.integration.ts':'server/tests/proofFileLifecycle.postgres.integration.ts']);
    if(nativeSiteSourceDigest()!==sourceDigest)throw Error('Direct path witness sources changed during run');
    process.stdout.write(JSON.stringify({sourceDigest,rows:readFileSync(env.PH_DIRECT_PATH_OUTPUT,'utf8').trim().split('\n').map(JSON.parse)}));
  }else{
  run(process.execPath,['node_modules/jest/bin/jest.js','--config','jest.local-postgres.config.js','--runInBand','--runTestsByPath','server/tests/nativeSiteWitness.postgres.integration.ts']);
  const rows=readFileSync(env.PH_NATIVE_SITE_OUTPUT,'utf8');
  if(nativeSiteSourceDigest()!==sourceDigest)throw Error('Witness sources changed during run');
  if(process.argv[2]==='--strict-challenge'){
    if(!/^[0-9a-f]{64}$/.test(process.argv[3]??'')||!/^[0-9a-f]{64}$/.test(process.argv[4]??''))throw Error('Invalid strict challenge');
    process.stdout.write(JSON.stringify({challenge:process.argv[3],inventoryDigest:process.argv[4],sourceDigest,rows:JSON.parse(rows)}));
  }else if(process.argv[2])writeFileSync(process.argv[2],rows);else process.stdout.write(rows);
  }
} finally {
  if(started)run('pg_ctl',['-D',data,'-m','fast','-w','stop']);
  rmSync(scratch,{recursive:true,force:true,maxRetries:8,retryDelay:250});
}
