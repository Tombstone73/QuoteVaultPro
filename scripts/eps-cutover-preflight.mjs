import pg from 'pg';

// For the deployment system's pre-traffic hook, NOT application startup. A failed
// candidate must not stop the old instance or prevent admin evidence capture.
const target=process.env.EPS_PREFLIGHT_DATABASE_URL;
if(!target)throw new Error('An explicit read-only EPS_PREFLIGHT_DATABASE_URL is required. No environment fallback.');
const client=new pg.Client({connectionString:target,connectionTimeoutMillis:5000,statement_timeout:10000});
try{
  await client.connect();await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const {rows:[counts]}=await client.query(`select c.*, (select count(*) from payments where provider='eps' and eps_mode='hosted_cnp' and status='pending' and metadata->>'currencyEvidenceVersion' is distinct from '1') as pending_legacy from eps_currency_rollout_coverage c`);
  await client.query('COMMIT');console.log(JSON.stringify(counts));
  if(Number(counts.missing_mappings)!==0||Number(counts.pending_legacy)!==0)process.exitCode=2;
}catch{console.error('EPS preflight unavailable; do not promote. Verify migration 0289 and the read-only target.');process.exitCode=1;}finally{await client.end();}
