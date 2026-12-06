import {createHash} from 'node:crypto';
import {readdirSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const root=new URL('../../',import.meta.url);
// Include uncommitted service/guard changes, not just HEAD or the six route files.
export function nativeSiteSourceDigest(){
  const files=['package.json','package-lock.json','tsconfig.json','drizzle.config.ts','jest.config.js','jest.local-postgres.config.js',
    'server/tests/setupLocalPostgres.ts','server/tests/nativeSiteWitness.postgres.integration.ts','server/tests/helpers/dashboardWitness.ts',
    'server/tests/chatGptRevoke.postgres.integration.ts','scripts/coverage/chatgpt-connection.evidence.jsonl',
    'client/src/components/settings/ChatGptExternalConnectionCard.tsx','client/src/lib/queryClient.ts',
    ...['nativeSiteWitness.ts','productionTransitionWitness.ts','stockCostWitness.ts','nativeGoFixture.ts','safeTestDatabase.ts','localPostgresDriver.mjs'].map(f=>'server/tests/helpers/'+f)];
  function walk(dir){for(const e of readdirSync(fileURLToPath(new URL(dir+'/',root)),{withFileTypes:true})){
    const name=dir+'/'+e.name;if(e.isDirectory()){if(!['tests','node_modules','.cache'].includes(e.name))walk(name);}
    else if(/\.(?:ts|mjs|js|sql)$/.test(e.name))files.push(name);
  }}
  for(const dir of ['server','shared','scripts/coverage'])walk(dir);
  const digest=createHash('sha256');for(const name of files.sort()){
    digest.update(name+'\0'+createHash('sha256').update(readFileSync(new URL(name,root))).digest('hex')+'\n');
  }return digest.digest('hex');
}
