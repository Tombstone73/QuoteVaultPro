// Always create our own loopback cluster; never inherit a database or provider config.
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {devNull,tmpdir} from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {fileURLToPath} from 'node:url';
const cwd=fileURLToPath(new URL('../../',import.meta.url));
const scratch=mkdtempSync(path.join(tmpdir(),'ph-ignore-')),data=path.join(scratch,'pg');
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(path|systemroot|comspec|temp|tmp|home|userprofile|lang|appdata|localappdata)$/i.test(k)));
Object.assign(env,{DOTENV_CONFIG_PATH:devNull,NODE_ENV:'test',NODE_OPTIONS:'--max-old-space-size=8192 --experimental-vm-modules',PH_IGNORE_OUTPUT:path.join(scratch,'results.jsonl')});
const run=(bin,args)=>{const r=spawnSync(bin,args,{cwd,env,stdio:bin==='pg_ctl'?'ignore':'inherit',timeout:240000});if(r.status!==0)throw Error(`${bin}: ${r.error??r.status}`);};
let started=false;
try {
  const probe=net.createServer();await new Promise((r,j)=>probe.once('error',j).listen(0,'127.0.0.1',r));
  const port=probe.address().port;await new Promise(r=>probe.close(r));
  run('initdb',['-D',data,'-U','witness','-A','trust','--encoding=UTF8','--locale=C']);
  run('pg_ctl',['-D',data,'-l',path.join(scratch,'pg.log'),'-o',`-h 127.0.0.1 -p ${port}`,'-w','start']);started=true;
  run('createdb',['-h','127.0.0.1','-p',String(port),'-U','witness','ph_inbound_ignore_test']);
  const url=`postgresql://witness@127.0.0.1:${port}/ph_inbound_ignore_test`;
  env.DATABASE_URL=url;run(process.execPath,['-r','esbuild-register','--input-type=module','-e',`
    import {generateDrizzleJson,generateMigration} from 'drizzle-kit/api';import {createRequire} from 'node:module';import pg from 'pg';
    const schema=createRequire(import.meta.url)('./shared/schema.ts');
    const ddl=await generateMigration(generateDrizzleJson({}),generateDrizzleJson(schema));
    ddl.sort((a,b)=>Number(a.startsWith('ALTER TABLE'))-Number(b.startsWith('ALTER TABLE')));
    const c=new pg.Client({connectionString:process.env.DATABASE_URL});await c.connect();try{for(const sql of ddl)await c.query(sql);
      await c.query('ALTER TABLE ai_idempotency_records ADD UNIQUE (org_id,actor_user_id,command_name,command_version,idempotency_key)');}finally{await c.end();}`]);
  delete env.DATABASE_URL;env.TEST_DATABASE_URL=url;
  run(process.execPath,['node_modules/jest/bin/jest.js','--config','jest.local-postgres.config.js','--silent','--runInBand','--runTestsByPath','server/tests/inboundIgnoreDecisions.postgres.integration.ts']);
  writeFileSync(path.join(cwd,'scripts/coverage/inbound-ignore.evidence.jsonl'),readFileSync(env.PH_IGNORE_OUTPUT));
} finally {if(started)run('pg_ctl',['-D',data,'-m','fast','-w','stop']);rmSync(scratch,{recursive:true,force:true,maxRetries:8,retryDelay:250});}
