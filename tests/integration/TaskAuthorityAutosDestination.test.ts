import { normalizeQueryResult } from '../../src/agents/taskManager/authority/TaskAuthorityContracts';
import { fixture } from '../helpers/taskAuthorityFixture';
import { TaskAuthorityRuntime } from '../../src/agents/taskManager/authority/TaskAuthorityRuntime';
import { createHash } from 'crypto';
import type { AuthorityJournal } from '../../src/database/repositories/interfaces/ITaskCoordinationRepository';
import { authorityHash } from '../../src/agents/taskManager/authority/TaskAuthorityPlanning';
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
const key='a'.repeat(64), proposal='b'.repeat(64), material='f'.repeat(64), cap={id:'autos',version:1,revision:1,hash:'c'.repeat(64)};
const command=(type='task')=>({protocol:'autos-dream-destination/v1',vault_scope:'v',authority_id:'a',project_id:'p',issuer_id:'host',operation_id:digest(`autos-dream/v1\0destinar\0${key}`),expected_revision:1,occurrence_key:key,proposal_hash:proposal,material_hash:material,capability_ref:cap,destination:{type,title:'Examinar ocorrência',description:'Preparar providência'}});
const fixtureProof = (command: unknown) => ({
  key_id: 'fixture-key',
  decisao_b64: Buffer.from(JSON.stringify(command)).toString('base64'),
  assinatura_b64: 'fixture-signature',
});
async function fixtureVerifier(value: unknown): Promise<unknown> {
  const proof = value as ReturnType<typeof fixtureProof>;
  if (proof.key_id !== 'fixture-key' || proof.assinatura_b64 !== 'fixture-signature') throw Error('invalid fixture signature');
  return JSON.parse(Buffer.from(proof.decisao_b64, 'base64').toString());
}
const signedDecision = <Result = unknown>(host: Record<string, unknown>) => (command: unknown): Promise<Result> =>
  (host.recordAutosDreamOwnerDecision as (proof: unknown) => Promise<Result>)(fixtureProof(command));
async function setup(guard?:()=>Promise<null|(()=>void)>, withVerifier = true, verify = fixtureVerifier){const f=await fixture();await f.admit();await f.runtime.close();let host:Record<string,unknown>={};let allowed=true;const runtime=new TaskAuthorityRuntime(f.storage);await runtime.configure({...f.config,autosOwnerDecisionVerifier:withVerifier?verify:undefined,bindHost:p=>{host=p as unknown as Record<string,unknown>;},autosDestinationValidator:async (input:Record<string,unknown>)=>input.proposal_hash===proposal&&(input.protocol!=='autos-dream-owner-decision/v1'||input.author_id==='owner')&&JSON.stringify(input.capability_ref)===JSON.stringify(cap)?guard?guard():allowed?()=>{}:null:null} as typeof f.config);return {f,runtime,get host(){return host;},revoke:()=>{allowed=false;},close:async()=>{await runtime.close();await f.cleanup();}};}
const call=(host:Record<string,unknown>,value:unknown)=>Reflect.apply(host.ensureAutosDreamDestination as (...args:unknown[])=>Promise<unknown>,host,[value]);
describe('Autos destination host authority',()=>{
 it('fails closed when no host authorization guard is provisioned',async()=>{const f=await fixture();try{await f.admit();await expect(call(f.host as unknown as Record<string,unknown>,command())).rejects.toThrow('protocol_incompatible');expect(await f.cache.query('SELECT id FROM tasks WHERE title=?',['Examinar ocorrência'])).toHaveLength(0);}finally{await f.cleanup();}});
 it('atomically creates one task for concurrent identical commands and recovers its receipt',async()=>{const x=await setup();try{const e=command();const [a,b]=await Promise.all([call(x.host,e),call(x.host,e)]);expect(a).toEqual(b);expect(a).toMatchObject({status:'committed',kind:'ensureAutosDreamDestination',occurrence_key:key,proposal_hash:proposal,destination_type:'task',material_hash:material,committed_at:expect.any(String),capability_ref:cap});const rows=await x.f.cache.query("SELECT id FROM tasks WHERE title=?",['Examinar ocorrência']);expect(rows).toHaveLength(1);const q=await (x.host.query as (v:unknown)=>Promise<unknown>)({protocol:'task-authority-query/v1',type:'getOperation',vault_scope:'v',authority_id:'a',project_id:'p',issuer_id:'host',operation_id:e.operation_id});expect(q).toMatchObject({state:'committed',result:a});expect(normalizeQueryResult(q)).toEqual(q);}finally{await x.close();}});
 it('selects only one of two competing destinations for an occurrence',async()=>{const x=await setup();try{const a=command(),b={...a,destination:{type:'owner_decision',title:'Outro destino',description:'Decisão do titular'}};const outcomes=await Promise.allSettled([call(x.host,a),call(x.host,b)]);expect(outcomes.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect(outcomes.filter(r=>r.status==='rejected')).toHaveLength(1);const rows=await x.f.cache.query('SELECT id FROM tasks WHERE title IN (?,?)',['Examinar ocorrência','Outro destino']);expect(rows).toHaveLength(1);}finally{await x.close();}});
 it('recovers the same destination after durable append and lost projection',async()=>{const x=await setup();let restarted:TaskAuthorityRuntime|undefined;try{const e=command();const original=x.f.repository.apply.bind(x.f.repository);let failures=2;jest.spyOn(x.f.repository,'apply').mockImplementation(async event=>{if(failures>0 && event.receipt.result && 'kind' in event.receipt.result && event.receipt.result.kind==='ensureAutosDreamDestination'){failures--;throw Error('lost projection');}return original(event);});await expect(call(x.host,e)).rejects.toThrow('authority_unavailable');await x.runtime.close();restarted=new TaskAuthorityRuntime(x.f.storage);let host:Record<string,unknown>={};await restarted.configure({...x.f.config,autosOwnerDecisionVerifier:fixtureVerifier,bindHost:p=>{host=p as unknown as Record<string,unknown>;},autosDestinationValidator:async()=>()=>{}} as typeof x.f.config);const q=await (host.query as (v:unknown)=>Promise<unknown>)({protocol:'task-authority-query/v1',type:'getOperation',vault_scope:'v',authority_id:'a',project_id:'p',issuer_id:'host',operation_id:e.operation_id});expect(q).toMatchObject({state:'committed',result:{occurrence_key:key}});expect(await call(host,e)).toEqual((q as {result:unknown}).result);expect(await x.f.cache.query('SELECT id FROM tasks WHERE title=?',['Examinar ocorrência'])).toHaveLength(1);}finally{await restarted?.close();await x.close();}});
 it('recovers a transient projection failure without restart and permits the next occurrence',async()=>{const x=await setup();try{const original=x.f.repository.apply.bind(x.f.repository);let failOnce=true;const spy=jest.spyOn(x.f.repository,'apply').mockImplementation(async event=>{if(failOnce&&event.receipt.result&&'kind' in event.receipt.result&&event.receipt.result.kind==='ensureAutosDreamDestination'){failOnce=false;throw Error('temporary projection failure');}return original(event);});const e=command();const result=await call(x.host,e);const query=await (x.host.query as (e:unknown)=>Promise<unknown>)({protocol:'task-authority-query/v1',type:'getOperation',vault_scope:'v',authority_id:'a',project_id:'p',issuer_id:'host',operation_id:e.operation_id});expect(query).toMatchObject({state:'committed',result});const other='e'.repeat(64);await expect(call(x.host,{...command(),occurrence_key:other,operation_id:digest(`autos-dream/v1\0destinar\0${other}`),expected_revision:2})).resolves.toMatchObject({status:'committed'});expect(spy.mock.calls.filter(([event])=>event.receipt.result&&'kind' in event.receipt.result&&event.receipt.result.kind==='ensureAutosDreamDestination').length).toBeGreaterThan(1);}finally{await x.close();}});
 it('fails closed when the projection continues to fail during recovery',async()=>{const x=await setup();try{const original=x.f.repository.apply.bind(x.f.repository);jest.spyOn(x.f.repository,'apply').mockImplementation(async event=>{if(event.receipt.result&&'kind' in event.receipt.result&&event.receipt.result.kind==='ensureAutosDreamDestination')throw Error('persistent projection failure');return original(event);});await expect(call(x.host,command())).rejects.toThrow('authority_unavailable');await expect((x.host.query as (e:unknown)=>Promise<unknown>)({protocol:'task-authority-query/v1',type:'getOperation',vault_scope:'v',authority_id:'a',project_id:'p',issuer_id:'host',operation_id:command().operation_id})).rejects.toThrow('authority_unavailable');}finally{await x.close();}});
 it('never retries an append whose outcome is uncertain',async()=>{const x=await setup();try{const journal=Reflect.get(x.runtime,'journal') as {append:(e:unknown)=>Promise<void>};const spy=jest.spyOn(journal,'append').mockRejectedValueOnce(Error('uncertain append'));await expect(call(x.host,command())).rejects.toThrow('authority_unavailable');expect(spy).toHaveBeenCalledTimes(1);await expect((x.host.query as (e:unknown)=>Promise<unknown>)({protocol:'task-authority-query/v1',type:'getOperation',vault_scope:'v',authority_id:'a',project_id:'p',issuer_id:'host',operation_id:command().operation_id})).rejects.toThrow('authority_unavailable');}finally{await x.close();}});
 it('recovers a transient owner-decision projection failure without restart',async()=>{const x=await setup();try{await call(x.host,command('owner_decision'));const input={protocol:'autos-dream-owner-decision/v1',vault_scope:'v',authority_id:'a',project_id:'p',issuer_id:'host',operation_id:digest(`autos-dream/v1\0decidir\0${key}\0${1}`),expected_revision:2,occurrence_key:key,proposal_hash:proposal,decision_revision:1,decision_id:'decision-1',author_id:'owner',reason:'Aprovada',outcome:'approved',initiative_project_id:'q',capability_ref:cap};const original=x.f.repository.apply.bind(x.f.repository);let once=true;jest.spyOn(x.f.repository,'apply').mockImplementation(async event=>{if(once&&event.receipt.result&&'kind' in event.receipt.result&&event.receipt.result.kind==='recordAutosDreamOwnerDecision'){once=false;throw Error('temporary failure');}return original(event);});const result=await signedDecision(x.host)(input);const q=await (x.host.query as (e:unknown)=>Promise<unknown>)({protocol:'task-authority-query/v1',type:'getOperation',vault_scope:'v',authority_id:'a',project_id:'p',issuer_id:'host',operation_id:input.operation_id});expect(normalizeQueryResult(q)).toMatchObject({state:'committed',result});expect((await x.f.repository.getState('p'))?.autosDestinations?.[key].history).toHaveLength(2);}finally{await x.close();}});
 it('links an existing initiative without touching the other project',async()=>{const x=await setup();try{const before=await x.f.cache.query('SELECT * FROM tasks WHERE projectId=?',['q']);const e={...command(),destination:{type:'existing_initiative',project_id:'q'}};const result=await call(x.host,e);expect(result).toMatchObject({destination_type:'existing_initiative',entity_id:'q'});expect(await x.f.cache.query('SELECT * FROM tasks WHERE projectId=?',['q'])).toEqual(before);}finally{await x.close();}});
 it('holds the host revocation lock through the durable append',async()=>{let unlock!:()=>void;let entered!:()=>void;const acquired=new Promise<void>(r=>{entered=r;});let locked=false;let releaseWait!:()=>void;const available=new Promise<void>(r=>{releaseWait=r;});const guard=async()=>{locked=true;entered();return ()=>{locked=false;releaseWait();};};const x=await setup(guard);try{const original=x.f.repository.prepare.bind(x.f.repository);const gate=new Promise<void>(r=>{unlock=r;});jest.spyOn(x.f.repository,'prepare').mockImplementation(async(...args)=>{await gate;return original(...args);});const write=call(x.host,command());await acquired;let revoked=false;const revoke=(async()=>{await available;revoked=true;})();await Promise.resolve();expect(locked).toBe(true);expect(revoked).toBe(false);unlock();await write;await revoke;expect(revoked).toBe(true);}finally{await x.close();}});
 it('records an authenticated owner decision, links only an existing initiative, and replays its receipt',async()=>{const x=await setup();try{const first=await call(x.host,command('owner_decision'));const input={protocol:'autos-dream-owner-decision/v1',vault_scope:'v',authority_id:'a',project_id:'p',issuer_id:'host',operation_id:digest(`autos-dream/v1\0decidir\0${key}\0${1}`),expected_revision:2,occurrence_key:key,proposal_hash:proposal,decision_revision:1,decision_id:'decision-1',author_id:'owner',reason:'Causa compartilhada',outcome:'approved',initiative_project_id:'q',capability_ref:cap};const decide=signedDecision(x.host);const result=await decide(input);expect(result).toMatchObject({status:'committed',kind:'recordAutosDreamOwnerDecision',occurrence_key:key,proposal_hash:proposal,decision_revision:1,decision_id:'decision-1',author_id:'owner',reason:'Causa compartilhada',outcome:'approved',entity_id:'q'});expect(await decide(input)).toEqual(result);const query=await (x.host.query as (e:unknown)=>Promise<unknown>)({protocol:'task-authority-query/v1',type:'getOperation',vault_scope:'v',authority_id:'a',project_id:'p',issuer_id:'host',operation_id:input.operation_id});expect(normalizeQueryResult(query)).toMatchObject({state:'committed',result});const state=await x.f.repository.getState('p');expect(state?.autosDestinations?.[key]).toMatchObject({entity_id:'q',history:[{entity_id:(first as {entity_id:string}).entity_id},{entity_id:'q',decision_id:'decision-1'}]});await expect(decide({...input,reason:'alterada'})).rejects.toThrow('operation_signature_conflict');expect(await x.f.cache.query('SELECT id FROM tasks WHERE projectId=?',['q'])).toHaveLength(1);}finally{await x.close();}});
 it('preserves refusal and a later approved revision without changing the linked project',async()=>{const x=await setup();try{await call(x.host,command('owner_decision'));const decide=signedDecision<Record<string,unknown>>(x.host);const base={protocol:'autos-dream-owner-decision/v1',vault_scope:'v',authority_id:'a',project_id:'p',issuer_id:'host',occurrence_key:key,proposal_hash:proposal,decision_id:'decision-1',author_id:'owner',reason:'Sem prioridade',outcome:'rejected',initiative_project_id:null,capability_ref:cap};const first={...base,operation_id:digest(`autos-dream/v1\0decidir\0${key}\0${1}`),expected_revision:2,decision_revision:1};const rejected=await decide(first);expect(rejected).toMatchObject({outcome:'rejected',decision_revision:1});const second={...base,operation_id:digest(`autos-dream/v1\0decidir\0${key}\0${2}`),expected_revision:3,decision_revision:2,decision_id:'decision-2',reason:'Aprovada',outcome:'approved',initiative_project_id:'q'};const accepted=await decide(second);expect(accepted).toMatchObject({outcome:'approved',entity_id:'q',decision_revision:2});const record=(await x.f.repository.getState('p'))?.autosDestinations?.[key];expect(record?.history).toHaveLength(3);expect(record?.history?.[1]).toMatchObject({outcome:'rejected',author_id:'owner',reason:'Sem prioridade'});expect(record?.history?.[2]).toMatchObject({outcome:'approved',entity_id:'q'});}finally{await x.close();}});
 it('reconciles an owner decision after append succeeds and projection is lost',async()=>{const x=await setup();let restarted:TaskAuthorityRuntime|undefined;try{await call(x.host,command('owner_decision'));const input={protocol:'autos-dream-owner-decision/v1',vault_scope:'v',authority_id:'a',project_id:'p',issuer_id:'host',operation_id:digest(`autos-dream/v1\0decidir\0${key}\0${1}`),expected_revision:2,occurrence_key:key,proposal_hash:proposal,decision_revision:1,decision_id:'decision-1',author_id:'owner',reason:'Aprovada',outcome:'approved',initiative_project_id:'q',capability_ref:cap};const original=x.f.repository.apply.bind(x.f.repository);let failures=2;jest.spyOn(x.f.repository,'apply').mockImplementation(async event=>{if(failures>0&&event.receipt.result&&'kind' in event.receipt.result&&event.receipt.result.kind==='recordAutosDreamOwnerDecision'){failures--;throw Error('lost projection');}return original(event);});const decide=signedDecision(x.host);await expect(decide(input)).rejects.toThrow('authority_unavailable');await x.runtime.close();restarted=new TaskAuthorityRuntime(x.f.storage);let host:Record<string,unknown>={};await restarted.configure({...x.f.config,autosOwnerDecisionVerifier:fixtureVerifier,bindHost:p=>{host=p as unknown as Record<string,unknown>;},autosDestinationValidator:async()=>()=>{}} as typeof x.f.config);const result=await (host.query as (e:unknown)=>Promise<unknown>)({protocol:'task-authority-query/v1',type:'getOperation',vault_scope:'v',authority_id:'a',project_id:'p',issuer_id:'host',operation_id:input.operation_id});expect(normalizeQueryResult(result)).toMatchObject({state:'committed',result:{decision_id:'decision-1',entity_id:'q',material_hash:material}});expect(await signedDecision(host)(input)).toEqual((result as {result:unknown}).result);expect((await x.f.repository.getState('p'))?.autosDestinations?.[key].history).toHaveLength(2);}finally{await restarted?.close();await x.close();}});
 it('rejects an unauthenticated author without changing the destination',async()=>{const x=await setup();try{await call(x.host,command('owner_decision'));const before=await x.f.repository.getState('p');const decide=signedDecision(x.host);await expect(decide({protocol:'autos-dream-owner-decision/v1',vault_scope:'v',authority_id:'a',project_id:'p',issuer_id:'host',operation_id:digest(`autos-dream/v1\0decidir\0${key}\0${1}`),expected_revision:2,occurrence_key:key,proposal_hash:proposal,decision_revision:1,decision_id:'decision-1',author_id:'intruder',reason:'Aprovada',outcome:'approved',initiative_project_id:'q',capability_ref:cap})).rejects.toThrow('capability_revoked');expect(await x.f.repository.getState('p')).toEqual(before);}finally{await x.close();}});
 it('denies a revoked owner decision without modifying the destination',async()=>{const x=await setup();try{await call(x.host,command('owner_decision'));x.revoke();const before=await x.f.repository.getState('p');const decide=signedDecision(x.host);await expect(decide({protocol:'autos-dream-owner-decision/v1',vault_scope:'v',authority_id:'a',project_id:'p',issuer_id:'host',operation_id:digest(`autos-dream/v1\0decidir\0${key}\0${1}`),expected_revision:2,occurrence_key:key,proposal_hash:proposal,decision_revision:1,decision_id:'decision-1',author_id:'owner',reason:'Aprovada',outcome:'approved',initiative_project_id:'q',capability_ref:cap})).rejects.toThrow('capability_revoked');expect(await x.f.repository.getState('p')).toEqual(before);}finally{await x.close();}});
 it('refuses the dedicated command at the generic ingress',async()=>{const x=await setup();try{await expect(x.runtime.executeCommand({...command(),protocol:'task-authority-command/v1',command:{type:'ensureAutosDreamDestination'}})).rejects.toThrow('invalid_command');}finally{await x.close();}});
 it('refuses changed proposal for the same operation and rejects a revoked new occurrence',async()=>{const x=await setup();try{const e=command('owner_decision');await call(x.host,e);await expect(call(x.host,{...e,proposal_hash:'d'.repeat(64)})).rejects.toThrow('operation_signature_conflict');x.revoke();const other='e'.repeat(64);await expect(call(x.host,{...command(),expected_revision:2,occurrence_key:other,operation_id:digest(`autos-dream/v1\0destinar\0${other}`)})).rejects.toThrow('capability_revoked');}finally{await x.close();}});
 it('accepts a corrected owner grant after a verified command fails the capability guard', async () => {
  const x = await setup();
  try {
    await call(x.host, command('owner_decision'));
    const request = { protocol: 'autos-dream-owner-decision/v1', vault_scope: 'v', authority_id: 'a', project_id: 'p',
      issuer_id: 'host', operation_id: digest(`autos-dream/v1\0decidir\0${key}\0${1}`), expected_revision: 2,
      occurrence_key: key, proposal_hash: proposal, decision_revision: 1, decision_id: 'decision-1',
      author_id: 'owner', reason: 'Aprovada', outcome: 'approved', initiative_project_id: 'q', capability_ref: cap };
    const decide = signedDecision(x.host);
    await expect(decide({ ...request, capability_ref: { ...cap, revision: cap.revision + 1 } })).rejects.toThrow('capability_revoked');
    expect(await x.f.repository.getReceipt('p', 'host', request.operation_id)).toBeNull();
    await expect(decide(request)).resolves.toMatchObject({ status: 'committed', revision: 3 });
  } finally {
    await x.close();
  }
 });

 it('requires a verified proof before entering the private owner decision command', async () => {
  const x = await setup();
  const disabled = await setup(undefined, false);
  try {
    const destination = command('owner_decision');
    await call(x.host, destination);
    await call(disabled.host, destination);
    const request = { protocol: 'autos-dream-owner-decision/v1', vault_scope: 'v', authority_id: 'a', project_id: 'p',
      issuer_id: 'host', operation_id: digest(`autos-dream/v1\0decidir\0${key}\0${1}`), expected_revision: 2,
      occurrence_key: key, proposal_hash: proposal, decision_revision: 1, decision_id: 'decision-1',
      author_id: 'owner', reason: 'Motivo reservado', outcome: 'approved', initiative_project_id: 'q', capability_ref: cap };
    const raw = x.host.recordAutosDreamOwnerDecision as (proof: unknown) => Promise<unknown>;
    await expect(raw(request)).rejects.toThrow('unauthorized');
    await expect(raw({ ...fixtureProof(request), assinatura_b64: 'invalid' })).rejects.toThrow('unauthorized');
    await expect(signedDecision(disabled.host)(request)).rejects.toThrow('protocol_incompatible');
    expect(await x.f.repository.getReceipt('p', 'host', request.operation_id)).toBeNull();

    const receipt = await signedDecision(x.host)(request);
    const query = { protocol: 'task-authority-query/v1', type: 'getOperation', vault_scope: 'v', authority_id: 'a',
      project_id: 'p', issuer_id: 'host', operation_id: request.operation_id };
    const privateQuery = x.host.query as (value: unknown) => Promise<unknown>;
    await expect(privateQuery(query)).resolves.toMatchObject({ state: 'committed', result: receipt });
    await expect(x.runtime.query(query, 'host')).resolves.toEqual({ state: 'not_found', revision: 3, result: null, error: null });
  } finally {
    await disabled.close();
    await x.close();
  }
 });

 it('accepts a refreshed owner decision after a stale revision without poisoning its operation id', async () => {
  const x = await setup();
  try {
    await call(x.host, command('owner_decision'));
    const decide = signedDecision(x.host);
    const request = { protocol: 'autos-dream-owner-decision/v1', vault_scope: 'v', authority_id: 'a', project_id: 'p',
      issuer_id: 'host', operation_id: digest(`autos-dream/v1\0decidir\0${key}\0${1}`), expected_revision: 2,
      occurrence_key: key, proposal_hash: proposal, decision_revision: 1, decision_id: 'decision-1',
      author_id: 'owner', reason: 'Aprovada', outcome: 'approved', initiative_project_id: 'q', capability_ref: cap };
    const other = 'e'.repeat(64);
    await call(x.host, { ...command(), expected_revision: 2, occurrence_key: other,
      operation_id: digest(`autos-dream/v1\0destinar\0${other}`) });
    await expect(decide(request)).rejects.toThrow('revision_conflict');
    const changed = { ...request, expected_revision: 3 };
    const receipt = await decide(changed);
    expect(receipt).toMatchObject({ status: 'committed', revision: 4, operation_id: request.operation_id });
    expect(await decide(changed)).toEqual(receipt);
    await expect(decide(request)).rejects.toThrow('operation_signature_conflict');
  } finally {
    await x.close();
  }
 });

 it('reads approved links in order while preserving the latest non-approval', async () => {
  const x = await setup();
  let restarted: TaskAuthorityRuntime | undefined;
  try {
    const destination = command('owner_decision');
    const origin = await call(x.host, destination) as { revision: number; entity_id: string };
    const input = { vault_scope: 'v', authority_id: 'a', project_id: 'p', issuer_id: 'host',
      operation_id: destination.operation_id, occurrence_key: key, proposal_hash: proposal, material_hash: material };
    const readLinks = (host: Record<string, unknown>, value: unknown = input) =>
      (host.readAutosDreamApprovedLinks as (v: unknown) => Promise<unknown>)(value);
    const decide = signedDecision<{ revision: number; entity_id: string }>(x.host);
    const decision = (revision: number, outcome: 'approved' | 'rejected' | 'deferred') => ({
      vault_scope: input.vault_scope, authority_id: input.authority_id, project_id: input.project_id, issuer_id: input.issuer_id,
      occurrence_key: key, proposal_hash: proposal, protocol: 'autos-dream-owner-decision/v1', operation_id: digest(`autos-dream/v1\0decidir\0${key}\0${revision}`),
      expected_revision: origin.revision + revision - 1, decision_revision: revision, decision_id: `decision-${revision}`,
      author_id: 'owner', reason: 'Avaliação da ocorrência', outcome, initiative_project_id: outcome === 'approved' ? 'q' : null,
      capability_ref: cap,
    });
    const recordDecision = (revision: number, outcome: 'approved' | 'rejected' | 'deferred') => decide(decision(revision, outcome));

    const journal = Reflect.get(x.runtime, 'journal') as { read: () => Promise<unknown> };
    const readJournal = jest.spyOn(journal, 'read');
    expect(await readLinks(x.host)).toEqual([]);
    expect(readJournal).not.toHaveBeenCalled();
    readJournal.mockRestore();
    const first = await recordDecision(1, 'approved');
    await recordDecision(2, 'rejected');
    const firstLink = { ...first, previous_revision: origin.revision, previous_entity_id: origin.entity_id };
    expect(await readLinks(x.host)).toEqual([firstLink]);
    const second = await recordDecision(3, 'approved');
    const last = await recordDecision(4, 'deferred');
    const links = [firstLink, { ...second, previous_revision: first.revision, previous_entity_id: first.entity_id }];
    expect(await readLinks(x.host)).toEqual(links);
    const current = x.host.readAutosDreamOwnerDecision as (value: unknown) => Promise<unknown>;
    expect(await current(input)).toEqual(last);
    for (const change of [{ issuer_id: 'other' }, { operation_id: 'e'.repeat(64) }, { proposal_hash: 'e'.repeat(64) },
      { material_hash: 'e'.repeat(64) }, { authority_id: 'other' }, { vault_scope: 'other' }]) {
      await expect(readLinks(x.host, { ...input, ...change })).rejects.toThrow();
    }

    await x.runtime.close();
    let host: Record<string, unknown> = {};
    restarted = new TaskAuthorityRuntime(x.f.storage);
    await restarted.configure({ ...x.f.config, bindHost: port => { host = port as unknown as Record<string, unknown>; },
      autosDestinationValidator: async () => () => {} } as typeof x.f.config);
    expect(await readLinks(host)).toEqual(links);
  } finally {
    await restarted?.close();
    await x.close();
  }
 });

 it('refuses a pending proof verified by the previous owner configuration', async () => {
  let entered!: () => void;
  let resume!: () => void;
  const enteredVerifier = new Promise<void>(resolve => { entered = resolve; });
  const verifierGate = new Promise<void>(resolve => { resume = resolve; });
  const x = await setup(undefined, true, async proof => {
    entered();
    await verifierGate;
    return fixtureVerifier(proof);
  });
  try {
    await call(x.host, command('owner_decision'));
    const request = { protocol: 'autos-dream-owner-decision/v1', vault_scope: 'v', authority_id: 'a', project_id: 'p',
      issuer_id: 'host', operation_id: digest(`autos-dream/v1\0decidir\0${key}\0${1}`), expected_revision: 2,
      occurrence_key: key, proposal_hash: proposal, decision_revision: 1, decision_id: 'decision-1',
      author_id: 'owner', reason: 'Aprovada', outcome: 'approved', initiative_project_id: 'q', capability_ref: cap };
    const pending = signedDecision(x.host)(request);
    const refused = expect(pending).rejects.toThrow('unauthorized');
    await enteredVerifier;
    await x.runtime.configure({ ...x.f.config, autosOwnerDecisionVerifier: async () => { throw Error('owner rotated'); },
      autosDestinationValidator: async () => () => {} });
    resume();
    await refused;
    expect(await x.f.repository.getReceipt('p', 'host', request.operation_id)).toBeNull();
  } finally {
    resume();
    await x.close();
  }
 });

 it('preserves factual replay of a legacy approval while refusing to prove approved links', async () => {
  const x = await setup();
  try {
    const destination = command('owner_decision');
    await call(x.host, destination);
    const identity = { vault_scope: 'v', authority_id: 'a', project_id: 'p', issuer_id: 'host',
      occurrence_key: key, proposal_hash: proposal };
    const readInput = { ...identity, operation_id: destination.operation_id, material_hash: material };
    const decision = (revision: number) => ({ ...identity, protocol: 'autos-dream-owner-decision/v1',
      operation_id: digest(`autos-dream/v1\0decidir\0${key}\0${revision}`), expected_revision: revision + 1,
      decision_revision: revision, decision_id: `decision-${revision}`, author_id: 'owner', reason: 'Aprovada', outcome: 'approved',
      initiative_project_id: 'q', capability_ref: cap });

    // Reproduce the exact durable shape written before the proof marker existed.
    const journal = Reflect.get(x.runtime, 'journal') as AuthorityJournal;
    const append = journal.append.bind(journal);
    jest.spyOn(journal, 'append').mockImplementationOnce(async event => {
      if (event.type !== 'project_coordination_committed') throw Error('missing owner decision event');
      const entry = event.state.autosDestinations?.[key].history?.[1];
      if (!entry) throw Error('missing owner decision entry');
      delete entry.owner_proof_hash;
      await append(event);
    });
    const decide = signedDecision(x.host);
    const legacy = await decide(decision(1));
    const current = x.host.readAutosDreamOwnerDecision as (v: unknown) => Promise<unknown>;
    const links = x.host.readAutosDreamApprovedLinks as (v: unknown) => Promise<unknown>;
    expect(await current(readInput)).toEqual(legacy);
    expect(await decide(decision(1))).toEqual(legacy);
    await expect(links(readInput)).rejects.toThrow('fence_rejected');

    const signed = await decide(decision(2));
    const state = await x.f.repository.getState('p');
    expect(state?.autosDestinations?.[key].history?.[1].owner_proof_hash).toBeUndefined();
    expect(state?.autosDestinations?.[key].history?.[2].owner_proof_hash).toBe(await authorityHash(fixtureProof(decision(2))));
    expect(await current(readInput)).toEqual(signed);
    await expect(links(readInput)).rejects.toThrow('fence_rejected');
  } finally {
    await x.close();
  }
 });

 it('rejects a truncated autos projection even when all journal receipts still match', async () => {
  const x = await setup();
  try {
    const destination = command('owner_decision');
    await call(x.host, destination);
    const stateBefore = await x.f.repository.getState('p');
    if (!stateBefore?.autosDestinations) throw Error('missing origin state');
    const { operation_id, occurrence_key, proposal_hash, material_hash, vault_scope, authority_id, project_id, issuer_id } = destination;
    const readIdentity = { operation_id, occurrence_key, proposal_hash, material_hash, vault_scope, authority_id, project_id, issuer_id };
    const decide = signedDecision(x.host);
    await decide({ protocol: 'autos-dream-owner-decision/v1', vault_scope, authority_id, project_id, issuer_id, occurrence_key,
      proposal_hash, operation_id: digest(`autos-dream/v1\0decidir\0${key}\0${1}`), expected_revision: stateBefore.revision,
      decision_revision: 1, decision_id: 'decision-1', author_id: 'owner', reason: 'Aprovada', outcome: 'approved',
      initiative_project_id: 'q', capability_ref: cap });
    const stateAfter = await x.f.repository.getState('p');
    await x.f.cache.run('UPDATE task_coordination_state SET stateJson=? WHERE projectId=?',
      [JSON.stringify({ ...stateAfter, autosDestinations: stateBefore.autosDestinations }), 'p']);
    await expect(x.f.repository.replay()).resolves.toBeUndefined();
    const read = x.host.readAutosDreamApprovedLinks as (v: unknown) => Promise<unknown>;
    await expect(read(readIdentity)).rejects.toThrow('fence_rejected');
  } finally {
    await x.close();
  }
 });

 it('reads the current owner decision after reload and rejects mismatched destination proof',async()=>{const x=await setup();let restarted:TaskAuthorityRuntime|undefined;try{
  const destination=command('owner_decision');await call(x.host,destination);
  const input={vault_scope:'v',authority_id:'a',project_id:'p',issuer_id:'host',operation_id:destination.operation_id,occurrence_key:key,proposal_hash:proposal,material_hash:material};
  const read=(host:Record<string,unknown>,v:unknown)=>Reflect.apply(host.readAutosDreamOwnerDecision as (...args:unknown[])=>Promise<unknown>,host,[v]);
  expect(await read(x.host,input)).toBeNull();
  const decide=signedDecision(x.host);
  const decision={protocol:'autos-dream-owner-decision/v1',vault_scope:'v',authority_id:'a',project_id:'p',issuer_id:'host',operation_id:digest(`autos-dream/v1\0decidir\0${key}\0${1}`),expected_revision:2,occurrence_key:key,proposal_hash:proposal,decision_revision:1,decision_id:'decision-1',author_id:'owner',reason:'Aprovada',outcome:'approved',initiative_project_id:'q',capability_ref:cap};
  const first=await decide(decision);expect(await read(x.host,input)).toEqual(first);
  const receipt=await decide({...decision,operation_id:digest(`autos-dream/v1\0decidir\0${key}\0${2}`),expected_revision:3,decision_revision:2,decision_id:'decision-2',reason:'Adiada',outcome:'deferred',initiative_project_id:null});expect(await read(x.host,input)).toEqual(receipt);
  for(const changed of [{issuer_id:'other'},{operation_id:'e'.repeat(64)},{proposal_hash:'e'.repeat(64)},{material_hash:'e'.repeat(64)},{authority_id:'other'}]) await expect(read(x.host,{...input,...changed})).rejects.toThrow();
  await x.runtime.close();let host:Record<string,unknown>={};restarted=new TaskAuthorityRuntime(x.f.storage);await restarted.configure({...x.f.config,autosOwnerDecisionVerifier:fixtureVerifier,bindHost:p=>{host=p as unknown as Record<string,unknown>;},autosDestinationValidator:async()=>()=>{}} as typeof x.f.config);expect(await read(host,input)).toEqual(receipt);
 }finally{await restarted?.close();await x.close();}});

});
