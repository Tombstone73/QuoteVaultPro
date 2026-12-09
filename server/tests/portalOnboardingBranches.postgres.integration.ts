import {randomUUID} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {afterAll,beforeAll,expect,test} from '@jest/globals';
import request from 'supertest';
import ts from 'typescript';
import {resolveOrganizationRoleAuthority} from '@shared/organizationRoleAuthority';
import {customerContacts,customerContactLinks,customers,customerPortalAccess,customerPortalInviteTokens,organizationAiSettings,organizations,userOrganizations,users} from '@shared/schema';
import {db,pool} from '../db';
import {registerRoutes} from '../routes';
import {staffOperationsFor} from '../operations';
import {createCleanCapabilityGateway} from '../services/assistant/cleanCapabilityGateway';
import {deliverNextPortalMail} from '../services/portalMailWorker';
import {nativeSiteWitness} from './helpers/nativeSiteWitness';
import {dispatchNativeGoFixture} from './helpers/nativeGoFixture';

const actions=['enable_companies','suspend_portal_users','invite_selected_contacts','invite_all_eligible_contacts','resend_expired_invitations'] as const;
const ids=['enable_companies','suspend_users','invite_selected','invite_eligible','resend_expired'];
const evidence:unknown[]=[];
const w=nativeSiteWitness(),api=request(w.app),ops=staffOperationsFor(w.app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:ops});
let owner='',member='';
const executed:{id:string;input:unknown;result:unknown;org:string;actor:string}[]=[];
beforeAll(async()=>{
  if(new URL(process.env.TEST_DATABASE_URL!).pathname!=='/ph_portal_proof_test')throw Error('Use the disposable portal proof runner');
  // Replace only session deserialization. Preserve the registered authentication, tenant and admin guards.
  w.app.use((req,_res,next)=>{Object.assign(req,{isAuthenticated:()=>true,user:{id:req.get('X-Proof-Member')?member:owner,accountType:'INTERNAL_USER'}});next();});
  const stack=w.app._router.stack,offset=stack.length;await registerRoutes(w.app);
  stack.splice(offset,stack.length-offset,...stack.slice(offset).filter((l:any)=>l.route||l.handle?.stack));
  const execute=ops.execute.bind(ops);ops.execute=async(...args)=>{const result=await execute(...args);executed.push({id:args[0],input:JSON.parse(JSON.stringify(args[2])),result,org:args[1].organizationId,actor:args[1].userId});return result;};
});
afterAll(async()=>{await pool.end();if(evidence.length===5 && process.env.PH_PORTAL_EVIDENCE)writeFileSync(process.env.PH_PORTAL_EVIDENCE,evidence.map(r=>JSON.stringify(r)).join('\n')+'\n');});

// Run the actual selection, review, mutationFn and submit callbacks, not a handwritten HTTP payload.
const source=ts.createSourceFile('CustomerPortalAccessPage.tsx',readFileSync('client/src/pages/CustomerPortalAccessPage.tsx','utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
function initializer(name:string){const hits:ts.Expression[]=[];function walk(n:ts.Node){if(ts.isVariableDeclaration(n)&&n.name.getText(source)===name&&n.initializer)hits.push(n.initializer);ts.forEachChild(n,walk);}walk(source);expect(hits).toHaveLength(1);return hits[0].getText(source);}
const ui=Function('rows','reviewAction','selectedCompanies','selectedContacts','accessRoles','crypto','apiRequest',ts.transpile(`
const useMemo=f=>f();const useMutation=({mutationFn})=>({mutate:payload=>{pending=mutationFn(payload);}});let pending;
${['selectedRows','selectedContactRows','reviewTargets','actionMutation','enableSelectedCompanies','submitReviewAction'].map(n=>`const ${n}=${initializer(n)};`).join('\n')}
(reviewAction==='enable_companies'?enableSelectedCompanies:submitReviewAction)();return pending;`,{target:ts.ScriptTarget.ES2022}));

test.each(actions)('%s: mounted staff request versus independently prepared GO',async action=>{
  const enable=action===actions[0],suspend=action===actions[1],eligible=action===actions[3],expired=action===actions[4],mail=!enable&&!suspend;
  async function run(lane:'http'|'go'){
    const org=randomUUID();owner=randomUUID();member=randomUUID();const key=randomUUID();
    await db.insert(organizations).values({id:org,slug:org,name:'Branch proof'});
    await db.insert(users).values([owner,member].map(id=>({id,email:`${id}@example.invalid`})));
    await db.insert(userOrganizations).values([owner,member].map((userId,i)=>({userId,organizationId:org,role:i?'member':'owner',isDefault:true})));
    await db.insert(organizationAiSettings).values({orgId:org,isEnabled:true,assistantEnabled:true});
    const [company,other]=await db.insert(customers).values(['Included','Excluded'].map(companyName=>({companyName,organizationId:org}))).returning();
    const [first,second,excluded]=await db.insert(customerContacts).values([company,company,other].map((c,i)=>({organizationId:org,customerId:c.id,email:`target${i}@example.invalid`,firstName:'Contact',lastName:String(i)}))).returning();
    await db.insert(customerContactLinks).values([first,second,excluded].map(c=>({organizationId:org,customerId:c.customerId!,contactId:c.id})));
    const access=randomUUID();if(suspend||expired){await db.insert(customerPortalAccess).values({id:access,organizationId:org,customerId:company.id,contactId:first.id,email:first.email!,status:suspend?'ACTIVE':'PENDING_INVITE',accessRole:'BILLING'});
      if(expired)await db.insert(customerPortalInviteTokens).values({organizationId:org,accessId:access,tokenHash:randomUUID(),expiresAt:new Date(0)});}
    const rows=(await api.get('/api/customer-portal-onboarding/companies').expect(200)).body.data.rows;
    const selected=[first.id],roles={[first.id]:'BUYER'},expectedOp=enable?'portal.enable_companies':suspend?'portal.suspend_users':'portal.onboarding_mail';
    const args=enable?{action,customerIds:[company.id]}:suspend?{action,contactIds:selected,accessIds:[access]}:{action,...(eligible?{customerIds:[company.id]}:{contactIds:selected}),requestKey:key,roles:[{contactId:first.id,role:'BUYER'}]};
    let path='',body:any;await ui(rows,action,new Set([company.id]),new Set(selected),roles,{randomUUID:()=>key},async(method:string,url:string,payload:unknown)=>{expect(method).toBe('POST');path=url;body=payload;return {json:()=>({})};});
    expect(path).toBe('/api/customer-portal-onboarding/actions');expect(body).toEqual(enable?args:{action,customerIds:[company.id],contactIds:selected,accessIds:(expired||suspend)?[access]:[],accessRoles:roles,...(mail?{requestKey:key}:{})});
    const query=async(q:string)=>(await pool.query(q,[org])).rows;
    const state=async()=>({
      settings:await query('select c.company_name,s.state from customer_portal_company_settings s join customers c on c.id=s.customer_id where s.organization_id=$1 order by 1'),
      batches:await query('select action,status,total,pending,sent,failed,skipped,accepted from customer_portal_onboarding_batches where organization_id=$1 order by action'),
      items:await query('select email,status,access_role,failure_code from customer_portal_onboarding_batch_items where organization_id=$1 order by email'),
      access:await query('select email,status,access_role from customer_portal_access where organization_id=$1 order by email'),
      tokens:await query('select a.email,t.revoked_at is not null as revoked,t.expires_at>now() as valid_time from customer_portal_invite_tokens t join customer_portal_access a on a.id=t.access_id where t.organization_id=$1 order by a.email,valid_time'),
      jobs:await query("select c.email,s.state,s.target->>'kind' as kind,s.target->>'batchAction' as action from portal_mail_submissions s join customer_contacts c on c.id=s.target->>'contactId' where s.organization_id=$1 order by c.email"),
      requests:await query('select count(*)::int as n from portal_mail_requests where organization_id=$1'),
      audit:await query("select action_type from audit_logs where organization_id=$1 and action_type like 'PORTAL_%' order by 1"),
    });
    const actor=(role:'member'|'owner')=>({organizationId:org,userId:role==='member'?member:owner,organizationRole:role,permissions:[...resolveOrganizationRoleAuthority(role).grants]});
    const before=await state();executed.length=0;
    if(lane==='http'){const denied=await api.post(path).set('X-Proof-Member','1').send(body).expect(403);expect(denied.body).toEqual({message:'Access denied. Organization Owner or Admin role required.'});}
    else expect(await w.dispatch(actor('member'),expectedOp,args)).toEqual({toolName:'application.dispatch',status:'rejected',warning:'The operation is unavailable or the gateway arguments are invalid.'});
    expect(executed).toEqual([]);expect(await state()).toEqual(before);
    let nativeBody:any;
    if(lane==='http')nativeBody=(await api.post(path).send(body).expect(mail?202:200)).body;
    else {const prepared=await dispatchNativeGoFixture(w.app,gateway,actor('owner'),expectedOp,args);expect(await state()).toEqual(before);expect(executed).toEqual([]);const res=await prepared.go().expect(200);expect(res.body.data.result.status).toBe('succeeded');}
    const batches=await query('select id from customer_portal_onboarding_batches where organization_id=$1');
    const requests=await query('select id,request_key,batch_id from portal_mail_requests where organization_id=$1');
    const n=eligible?2:1,counts={pending:0,sent:n,failed:0,skipped:0,accepted:0};
    const result=enable?{action,enabled:1,skippedSuspended:0}:suspend?{action,batchId:batches[0]?.id,counts}:{submissionId:requests[0]?.id,batchId:batches[0]?.id,queued:n};
    expect(executed).toEqual([{id:expectedOp,input:args,result,org,actor:owner}]);if(lane==='http')expect(nativeBody).toEqual({success:true,data:result});
    expect(requests).toEqual(mail?[{id:expect.any(String),request_key:key,batch_id:batches[0].id}]:[]);
    const queued=await state();expect(queued.settings).toEqual(enable?[{company_name:'Included',state:'enabled'}]:[]);
    const recipients=(eligible?[first,second]:[first]).map(c=>c.email!);
    expect(queued.jobs).toEqual(mail?recipients.map(email=>({email,state:'queued',kind:expired?'resend':'invite',action})):[]);
    if(mail){expect(queued.access).toEqual(before.access);expect(queued.tokens).toEqual(before.tokens);}
    const delivered:string[]=[];const send=async(tenant:string,m:Parameters<NonNullable<Parameters<typeof deliverNextPortalMail>[0]>>[1])=>{expect(tenant).toBe(org);expect(m.subject).toBe('Your PrintersHero customer portal invite');expect(m.html).toContain('Accept your invite and set your password');await m.beforeProviderSubmission();delivered.push(String(m.to));};
    for(let i=0;i<(mail?n:0);i++)expect(await deliverNextPortalMail(send,org)).toBe(true);
    expect(await deliverNextPortalMail(send,org)).toBe(false);expect(delivered.sort()).toEqual(mail?recipients:[]);
    const after=await state();expect(after.batches).toEqual(enable?[]:[{action,status:'completed',total:n,...counts}]);
    expect(after.audit.map(r=>r.action_type)).toEqual(enable?['PORTAL_ONBOARDING_COMPANIES_ENABLED']:suspend?['PORTAL_ACCESS_SUSPENDED','PORTAL_ONBOARDING_BATCH_COMPLETED']:recipients.flatMap(()=>expired?['PORTAL_INVITE_SENT']:['PORTAL_ACCESS_CREATED','PORTAL_INVITE_SENT']).sort());
    expect(after.items.map(r=>[r.email,r.status,r.failure_code])).toEqual(enable?[]:recipients.map(email=>[email,'sent',null]));
    expect(after.access.map(r=>[r.email,r.status])).toEqual(enable?[]:recipients.map(email=>[email,suspend?'SUSPENDED':'PENDING_INVITE']));
    if(!enable)expect(after.access[0].access_role).toBe(expired||suspend?'BILLING':'BUYER');
    expect(after.tokens).toEqual(mail?[...(expired?[{email:first.email,revoked:true,valid_time:false}]:[]),...recipients.map(email=>({email,revoked:false,valid_time:true}))]:[]);
    expect(after.jobs).toEqual(queued.jobs.map(j=>({...j,state:'sent'})));
    const bindings=new Map([[company.id,'$company'],[first.id,'$first'],[access,'$existingAccess'],[key,'$requestKey'],...(batches.length?[[batches[0].id,'$batch'] as [string,string]]:[]),...(requests.length?[[requests[0].id,'$request'] as [string,string]]:[])]);
    // Bind only fixture-generated IDs (including role-map keys); never persist invite URLs or tokens.
    let normalized=JSON.stringify({body,args,result});for(const [id,label] of bindings)normalized=normalized.replaceAll(id,label);
    return {operation:expectedOp,...JSON.parse(normalized),queued,after,delivered};
  }
  const native=await run('http');expect(await run('go')).toEqual(native);
  evidence.push({semanticId:`crm.portal_onboarding.${ids[actions.indexOf(action)]}`,transport:'POST /api/customer-portal-onboarding/actions',action,role:'owner',httpStatus:mail?202:200,goStatus:200,deniedRole:'member',nativeDeniedStatus:403,gatewayDeniedStatus:'rejected',...native});
});
