import {sessionLease,activeSessionLease,describe as describeLease,leaseDevice} from './oms-count-lease';
import {AREAS, COUNT_TYPES} from './count-types';
import {OmsConnection, OmsLookupError, rows, text, requireCountConnection, type OmsRow} from './oms-connection';
import {BASE, EDITABLE, countWork, countDetail, sessionRows, productDetails, validId, resource, number, type Context, type CountIdentity, canPreviewCount, requirePreview, ownedCount, withCountLock} from './oms-count';

export {AREAS};
const workPath = (id: string) => `${BASE}/workEfforts/${validId(id)}`;
const discardable = (status: unknown) => status === 'CYCLE_CNT_CREATED' || status === 'CYCLE_CNT_IN_PRGS';
function page(value: unknown) {
  const index = Number(value ?? 0);
  if (!Number.isSafeInteger(index) || index < 0 || index > 10000) throw new OmsLookupError('Invalid page.', 400);
  return index;
}
function operation(value: unknown) {
  const id = text(value);
  if (!/^[a-f0-9]{15}$/.test(id)) throw new OmsLookupError('Invalid operation ID.', 400);
  return id;
}
function summary(work: OmsRow) {
  return {workEffortId: text(work.workEffortId), name: text(work.workEffortName), type: text(work.workEffortPurposeTypeId),
    statusId: text(work.statusId), startDate: work.estimatedStartDate, dueDate: work.estimatedCompletionDate,
    createdDate: work.createdDate, completedDate: work.actualCompletionDate};
}
export async function countSessions(id: string, oms: OmsConnection) {
  const sessions = rows(await oms.get(`${workPath(id)}/sessions?pageSize=501&orderByField=createdDate,inventoryCountImportId`));
  if (sessions.length > 500) throw new OmsLookupError('This count has more than 500 sessions. Manage it in HotWax.');
  return sessions;
}
function sessionSummary(s: OmsRow, ctx: Context, work: OmsRow) {
  return {sessionId: text(s.inventoryCountImportId), name: text(s.countImportName), area: text(s.facilityAreaId),
    operator: text(s.uploadedByUserLogin), statusId: text(s.statusId), createdDate: s.createdDate,
    mine: text(s.uploadedByUserLogin) === ctx.username,
    editable: EDITABLE.has(text(s.statusId)) && text(work.statusId) === 'CYCLE_CNT_IN_PRGS'};
}
async function overview(id: string, ctx: Context, oms: OmsConnection) {
  const work = await countWork(id, ctx, oms), sessions = await countSessions(id, oms);
  return {...summary(work), sessions: sessions.map(s => sessionSummary(s, ctx, work)), areas: AREAS,
    canCreateSession: text(work.statusId) === 'CYCLE_CNT_IN_PRGS', canComplete: ctx.canSubmit, canPreview:canPreviewCount(work,ctx),
    canDiscard: ctx.canDiscard && discardable(work.statusId),
    canStart: text(work.statusId) === 'CYCLE_CNT_CREATED' && (Number(work.estimatedStartDate || 0) <= Date.now() || ctx.canPrestart)};
}
export async function reviewRows(id: string, oms: OmsConnection, productId?: string) {
  const result: OmsRow[] = [];
  for (let index = 0; index <= 10000; index++) {
    const params = new URLSearchParams({pageSize:'500',pageIndex:String(index),orderByField:'productId'});
    if (productId) params.set('productId',productId);
    const page = await oms.get<unknown>(`${workPath(id)}/reviews?${params}`);
    const found = rows(page);
    if (!Array.isArray(page) || found.length!==page.length) throw new OmsLookupError('HotWax returned incomplete count reviews.');
    result.push(...found);
    if (found.length < 500) return result;
  }
  throw new OmsLookupError('Count progress could not be fully loaded.');
}
// Ionic recomputes a product's total from /count session contributions after an
// edit. Use those totals on every POS review: /reviews also joins prices and
// stores before SUM(quantity), which can multiply a saved quantity.
export async function countContributions(id: string, oms: OmsConnection) {
  const result: OmsRow[] = [];
  for (let index = 0; index <= 10000; index++) {
    const found = await oms.get(`${workPath(id)}/count?${new URLSearchParams({pageSize:'500',pageIndex:String(index),orderByField:'productId,inventoryCountImportId'})}`);
    if (!Array.isArray(found) || rows(found).length !== found.length) throw new OmsLookupError('Session totals could not be loaded. Refresh the count.');
    result.push(...rows(found));
    if (found.length < 500) return result;
  }
  throw new OmsLookupError('Session totals could not be fully loaded.');
}
export function reconcileReviewTotals(reviewed: OmsRow[], contributions: OmsRow[]) {
  const combined = new Map<string,OmsRow & {quantity:number|null;numberOfSessions:number}>(reviewed.map(row => [text(row.productId), {...row,quantity:null,numberOfSessions:0}]));
  const seen = new Set<string>();
  for (const row of contributions) {
    if (text(row.statusId) === 'SESSION_VOIDED') continue;
    const productId=text(row.productId), sessionId=text(row.inventoryCountImportId), key=JSON.stringify([sessionId,productId]);
    const item=combined.get(productId), quantity=number(row.counted);
    // A partial/moving page must never become a plausible total or silently
    // count the same session twice. Keep completion unavailable until refreshed.
    if (!item || !productId || !sessionId || seen.has(key) || (row.counted != null && quantity === null))
      throw new OmsLookupError('Session totals changed or are incomplete. Refresh the count.');
    seen.add(key);
    if (quantity !== null) item.quantity=(item.quantity ?? 0)+quantity;
    item.numberOfSessions++;
    item.maxLastUpdatedAt=Math.max(Number(item.maxLastUpdatedAt||0),Number(row.lastUpdatedAt||0));
  }
  if (reviewed.some(row=>!combined.get(text(row.productId))?.numberOfSessions ||
      (number(row.numberOfSessions)!==null && Number(row.numberOfSessions)!==combined.get(text(row.productId))!.numberOfSessions)))
    throw new OmsLookupError('Session totals changed or are incomplete. Refresh the count.');
  return combined;
}
const FACILITY_PAGE = 500, FACILITY_WINDOW = 4;
export async function facilityProducts(ctx: Pick<Context,'facilityId'>, oms: OmsConnection) {
  const found = new Map<string, OmsRow>();
  const page = async (index: number) => {
    const result = await oms.postRead('/rest/s1/oms/dataDocumentView', {dataDocumentId:'ProductFacilityAndInventoryItem',pageSize:FACILITY_PAGE,pageIndex:index,customParametersMap:{facilityId:ctx.facilityId}});
    if (!Array.isArray(result.entityValueList)) throw new OmsLookupError('HotWax did not return the facility product scope. Completion is unavailable.');
    return rows(result.entityValueList);
  };
  // Read four pages per round trip. The first short page ends the scope; any
  // later page in the same window is past the end and must be empty.
  for (let start = 0; start <= 10000; start += FACILITY_WINDOW) {
    const lists = await Promise.all(Array.from({length: FACILITY_WINDOW}, (_, offset) => page(start + offset)));
    const last = lists.findIndex(list => list.length < FACILITY_PAGE);
    for (const list of last < 0 ? lists : lists.slice(0, last + 1)) for (const item of list) found.set(text(item.productId), item);
    if (last >= 0) {
      if (lists.slice(last + 1).some(list => list.length)) throw new OmsLookupError('Facility product scope changed while loading. Refresh progress.');
      return found;
    }
  }
  throw new OmsLookupError('Facility product scope is incomplete. Completion is unavailable.');
}
export async function countProgress(id: string, ctx: Context, oms: OmsConnection, hydrate = true) {
  const work=await countWork(id,ctx,oms);requirePreview(work,ctx);
  const [info, reviewed, contributions] = await Promise.all([overview(id, ctx, oms), reviewRows(id, oms), countContributions(id, oms)]);
  const combined: Map<string,OmsRow> = reconcileReviewTotals(reviewed, contributions);
  if (info.type === 'HARD_COUNT') for (const [productId, item] of await facilityProducts(ctx, oms)) {
    if (!combined.has(productId)) combined.set(productId, {productId,quantity:null,isRequested:'Y',quantityOnHand:item.quantityOnHandTotal});
  }
  const {details} = hydrate ? await productDetails([...combined.keys()], {...ctx, canViewOnHand:false}, oms) : {details:new Map<string,OmsRow>()};
  const items = [...combined].map(([productId, row]) => ({...details.get(productId)?.presentation as object, productId,
    title:text((details.get(productId)?.presentation as OmsRow|undefined)?.title || details.get(productId)?.productName || details.get(productId)?.internalName || row.internalName || productId),
    sku:text(details.get(productId)?.internalName || row.internalName || productId), quantity:number(row.quantity),
    lastUpdatedAt:Number(row.maxLastUpdatedAt || 0),
    isRequested: info.type === 'HARD_COUNT' || text(row.isRequested) !== 'N',
    sessions:Number(row.numberOfSessions || 0), decision:text(row.decisionOutcomeEnumId),
    ...(ctx.canViewOnHand ? {onHand:number(row.quantityOnHand), delta:number(row.quantity) === null || number(row.quantityOnHand) === null ? null : Number(row.quantity)-Number(row.quantityOnHand)} : {}),
  }));
  const live = info.sessions.filter(s => s.statusId !== 'SESSION_VOIDED');
  const openSessions = live.filter(s => EDITABLE.has(s.statusId)).length;
  const uncounted = items.filter(i => i.isRequested && i.quantity === null).length;
  const undirected = items.filter(i => !i.isRequested && i.decision !== 'SKIPPED').length;
  return {...info, items, units:items.reduce((n,i)=>n+(i.quantity ?? 0),0), openSessions, uncounted, undirected,
    allSubmitted: live.length > 0 && live.every(s => ['SESSION_SUBMITTED','SESSION_APPROVED'].includes(s.statusId)),
    canFinish: info.canComplete && info.statusId === 'CYCLE_CNT_IN_PRGS' && live.length > 0 && live.every(s => s.statusId === 'SESSION_SUBMITTED') && uncounted === 0};
}
async function createSession(id: string, payload: OmsRow, ctx: Context, oms: OmsConnection) {
  const work = await countWork(id, ctx, oms);
  if (text(work.statusId) !== 'CYCLE_CNT_IN_PRGS') throw new OmsLookupError('Start this count before creating a session.',409);
  const sessionId = `POSI_${operation(payload.operationId)}`, sessions = await countSessions(id, oms);
  const name = text(payload.name).trim();
  if (!name || name.length > 100 || !AREAS.some(a=>a.id === payload.area)) throw new OmsLookupError('Enter a session name and choose a session location.',400);
  const existing = sessions.find(s=>text(s.inventoryCountImportId)===sessionId);
  if (existing && (text(existing.uploadedByUserLogin)!==ctx.username || text(existing.countImportName)!==name || text(existing.facilityAreaId)!==payload.area))
    throw new OmsLookupError('Session creation identity conflict.',409);
  const directed = text(work.workEffortPurposeTypeId) === 'DIRECTED_COUNT';
  // Seed from the original session, as the HotWax web app does. Stable IDs make
  // an interrupted copy recoverable without creating a second session or row.
  const source = sessions.find(s=>text(s.inventoryCountImportId)!==sessionId && text(s.statusId)!=='SESSION_VOIDED');
  if (directed && !source) throw new OmsLookupError('This directed count has no requested product list. Add its scope in HotWax first.');
  const requested: OmsRow[]=[];
  if(directed)for(const seed of sessions.filter(s=>text(s.inventoryCountImportId)!==sessionId&&text(s.statusId)!=='SESSION_VOIDED'))requested.push(...(await sessionRows(text(seed.inventoryCountImportId),ctx,oms)).filter(row=>text(row.isRequested)!=='N'));
  const scope = new Map(requested.map(row=>[text(row.productId),row]));
  if (directed && !scope.size) throw new OmsLookupError('The directed product list is empty. Check its scope in HotWax.');
  if (!existing) await oms.mutate(`${workPath(id)}/sessions`, {inventoryCountImportId:sessionId,workEffortId:id,countImportName:name,
    statusId:'SESSION_CREATED',uploadedByUserLogin:ctx.username,createdDate:Date.now(),facilityAreaId:payload.area});
  if (directed) {
    const present = new Set((await sessionRows(sessionId,ctx,oms)).map(row=>text(row.productId)));
    const missing = [...scope].filter(([productId])=>!present.has(productId));
    // At most 1,000 seeds per request keeps work within the native operation deadline.
    for (let offset=0;offset<Math.min(missing.length,1000);offset+=250) await oms.mutate(`${resource(sessionId)}/items`, {items:missing.slice(offset,offset+250).map(([productId,row])=>({
      uuid:`${sessionId}:${productId}`,productId,productIdentifier:row.productIdentifier,isRequested:'Y',createdByUserLoginId:ctx.username,createdDate:Date.now(),
    }))},'PUT');
    if (missing.length>1000) return {preparing:true,sessionId,remaining:missing.length-1000};
  }
  return {preparing:false,session:await countDetail(sessionId,ctx,oms)};
}

export async function handleWorkflow(identity: CountIdentity, payload: OmsRow, ctx: Context, oms: OmsConnection): Promise<unknown> {
  const action=text(payload.action), id=text(payload.workEffortId);
  if(action==='countSubmissionStatus'){
    const work=await countWork(id,ctx,oms);requirePreview(work,ctx);
    return {workEffortId:id,statusId:text(work.statusId)};
  }
  if (action==='storeCounts') {
    const pageIndex=page(payload.pageIndex), group=text(payload.group)||'active';
    const statusId = {active:'CYCLE_CNT_CREATED,CYCLE_CNT_IN_PRGS',submitted:'CYCLE_CNT_CMPLTD',history:'CYCLE_CNT_CLOSED,CYCLE_CNT_CNCL'}[group];
    if (!statusId) throw new OmsLookupError('Invalid count list.',400);
    const type = text(payload.type);
    if (type && !COUNT_TYPES.includes(type)) throw new OmsLookupError('Invalid count type.',400);
    const result=await oms.get(`${BASE}/workEfforts?${new URLSearchParams({facilityId:ctx.facilityId,statusId,pageIndex:String(pageIndex),pageSize:'20',orderByField:'-createdDate',keyword:text(payload.search).trim().slice(0,100),...(type?{countType:type}:{})})}`);
    return {facilityName:ctx.facilityName,userName:ctx.userName,canCreate:ctx.canCreate,canLogAdjustment:ctx.canLogAdjustment,canSubmit:ctx.canSubmit,canViewOnHand:ctx.canViewOnHand,timeZone:ctx.timeZone,barcodeType:ctx.preferences.barcode,
      pageIndex,total:Number(result.cycleCountsCount),nextPage:(pageIndex+1)*20<Number(result.cycleCountsCount)?pageIndex+1:null,
      counts:rows(result.cycleCounts).filter(w=>COUNT_TYPES.includes(text(w.workEffortPurposeTypeId))).map(w=>({...summary(w),sessions:rows(w.sessions).length,
        mySessions:rows(w.sessions).filter(s=>text(s.uploadedByUserLogin)===ctx.username).length}))};
  }
  if (action==='overview') return overview(id,ctx,oms);
  if (action==='sessionLocks') {
    await countWork(id,ctx,oms);
    const ids=Array.isArray(payload.sessionIds)?[...new Set(payload.sessionIds.map(text))]:[];
    if(ids.length>20)throw new OmsLookupError('Request session locks one page at a time.',400);
    const sessions=await countSessions(id,oms),allowed=new Set(sessions.filter(s=>EDITABLE.has(text(s.statusId))).map(s=>text(s.inventoryCountImportId)));
    if(ids.some(sessionId=>!allowed.has(sessionId)))throw new OmsLookupError('Refresh the session list before checking its locks.',409);
    if(!ids.length)return {items:[]};
    const result=await oms.postRead('/rest/s1/oms/dataDocumentView',{dataDocumentId:'InventoryCountImportLock',filterByDate:true,pageIndex:0,pageSize:101,
      customParametersMap:{inventoryCountImportId:ids.join(','),inventoryCountImportId_op:'in'}});
    if(!Array.isArray(result.entityValueList)||result.entityValueList.length>100)throw new OmsLookupError('Session locks could not be verified. Refresh the summary.');
    const locks=rows(result.entityValueList),device=leaseDevice(identity.deviceId);
    return {items:ids.map(sessionId=>({sessionId,...describeLease(activeSessionLease(locks.filter(row=>text(row.inventoryCountImportId)===sessionId)),ctx.username,device)}))};
  }
  if (action==='progress') return countProgress(id,ctx,oms,payload.compact!==true);
  if (action==='contributions') {
    requirePreview(await countWork(id,ctx,oms),ctx);
    const productId=text(payload.productId);validId(productId);
    const values=rows(await oms.get(`${workPath(id)}/count?${new URLSearchParams({productId,pageSize:'501',orderByField:'inventoryCountImportId'})}`));
    if(values.length>500) throw new OmsLookupError('Too many session contributions. Review in HotWax.');
    return {items:values.filter(s=>text(s.statusId)!=='SESSION_VOIDED').map(s=>({sessionId:text(s.inventoryCountImportId),name:text(s.countImportName),operator:text(s.uploadedByUserLogin),quantity:number(s.counted),statusId:text(s.statusId),editable:ctx.canSubmit&&text(s.statusId)!=='SESSION_APPROVED'}))};
  }
  if(action==='editContribution'){
    requireCountConnection(identity.shop);
    if(!ctx.canSubmit)throw new OmsLookupError('Your OMS account cannot edit team contributions.',403);
    const sessionId=text(payload.sessionId),productId=text(payload.productId),quantity=Number(payload.quantity);
    const {session,work}=await ownedCount(sessionId,ctx,oms,true);
    if(text(work.workEffortId)!==id||!['SESSION_CREATED','SESSION_ASSIGNED','SESSION_SUBMITTED'].includes(text(session.statusId)))throw new OmsLookupError('This contribution is no longer editable.',409);
    if(!Number.isSafeInteger(quantity)||quantity<0||quantity>1000000)throw new OmsLookupError('Enter a whole quantity between 0 and 1,000,000.',400);
    const edit=async()=>{
      const latest=await ownedCount(sessionId,ctx,oms,true);
      if(!['SESSION_CREATED','SESSION_ASSIGNED','SESSION_SUBMITTED'].includes(text(latest.session.statusId)))throw new OmsLookupError('This session is no longer editable.',409);
      const records=await sessionRows(sessionId,ctx,oms,productId);
      const current=records.some(r=>number(r.quantity)!==null)?records.reduce((sum,r)=>sum+(number(r.quantity)||0),0):null;
      if(!records.length||(current!==number(payload.expectedQuantity)&&current!==quantity))throw new OmsLookupError('This contribution changed. Refresh the team total before editing.',409);
      if(records.some(r=>!r.uuid))throw new OmsLookupError('This session has legacy rows without unique IDs. Reopen it in HotWax before editing.',409);
      await oms.mutate(`${resource(sessionId)}/items`,{items:records.map((r,i)=>({uuid:r.uuid,productId,quantity:i===0?quantity:0,countedByUserLoginId:ctx.username}))},'PUT');
      const saved=await sessionRows(sessionId,ctx,oms,productId);
      if(saved.reduce((sum,r)=>sum+(number(r.quantity)||0),0)!==quantity)throw new OmsLookupError('HotWax did not confirm the updated contribution. Refresh before retrying.',409);
      return {saved:true};
    };
    // OMS only issues counting leases for CREATED/ASSIGNED sessions. Ionic's
    // submitted-contribution edit uses the item API without reopening the session.
    if(text(session.statusId)==='SESSION_SUBMITTED'){
      if(await sessionLease(sessionId,oms))throw new OmsLookupError('This session is still locked. Release it before editing its contribution.',409);
      return edit();
    }
    return withCountLock(sessionId,ctx,oms,edit,undefined,identity.deviceId);
  }
  if (!['createSession','startCount','completeCount','discardCount','confirmZero','discardUndirected'].includes(action)) return undefined;
  requireCountConnection(identity.shop);
  if (action==='createSession') return createSession(id,payload,ctx,oms);
  const work=await countWork(id,ctx,oms);
  if (action==='startCount') {
    if (text(work.statusId)==='CYCLE_CNT_IN_PRGS') return overview(id,ctx,oms);
    if(text(work.statusId)!=='CYCLE_CNT_CREATED' || (Number(work.estimatedStartDate || 0)>Date.now() && !ctx.canPrestart)) throw new OmsLookupError('This scheduled count cannot be started yet.',403);
    await oms.mutate(workPath(id),{statusId:'CYCLE_CNT_IN_PRGS',actualStartDate:Date.now()},'PUT');
    return overview(id,ctx,oms);
  }
  if (action==='discardCount') {
    if (!ctx.canDiscard) throw new OmsLookupError('Your OMS account cannot discard cycle counts.',403);
    if (work.statusId==='CYCLE_CNT_CNCL') return overview(id,ctx,oms);
    if (!discardable(work.statusId)) throw new OmsLookupError('Only open counts can be discarded.',409);
    const sessions=await countSessions(id,oms);
    if (sessions.some(session=>session.statusId==='SESSION_APPROVED'))
      throw new OmsLookupError('An approved session cannot be discarded.',409);
    const pending=sessions.filter(session=>session.statusId!=='SESSION_VOIDED');
    // Match Inventory Count's two existing work-effort updates. A retry
    // skips session voids that were already confirmed before interruption.
    if (pending.length) await oms.mutate(workPath(id),{workEffortId:id,InventoryCountImport:pending.map(session=>({
      inventoryCountImportId:text(session.inventoryCountImportId),statusId:'SESSION_VOIDED',
    }))},'PUT');
    if ((await countSessions(id,oms)).some(session=>session.statusId!=='SESSION_VOIDED'))
      throw new OmsLookupError('Some sessions are still open. Check the count and retry discard.',409);
    const fresh=await countWork(id,ctx,oms);
    if (fresh.statusId==='CYCLE_CNT_CNCL') return overview(id,ctx,oms);
    if (!discardable(fresh.statusId)) throw new OmsLookupError('The count changed. Refresh it before discarding.',409);
    await oms.mutate(workPath(id),{workEffortId:id,statusId:'CYCLE_CNT_CNCL'},'PUT');
    const result=await overview(id,ctx,oms);
    if (result.statusId!=='CYCLE_CNT_CNCL') throw new OmsLookupError('HotWax could not confirm the discard. Check and retry.',409);
    return result;
  }
  if(!ctx.canSubmit) throw new OmsLookupError('Your OMS account cannot manage count completion.',403);
  if(action==='completeCount' && text(work.statusId)==='CYCLE_CNT_CMPLTD') return overview(id,ctx,oms);
  if(text(work.statusId)!=='CYCLE_CNT_IN_PRGS') throw new OmsLookupError('This count is no longer open.',409);
  const progress=await countProgress(id,ctx,oms,false);
  if(action==='completeCount') {
    if(!progress.canFinish) throw new OmsLookupError('Submit every session and explicitly count or confirm zero for every requested product first.',409);
    // The existing OMS REST contract has no atomic count-wide completion service.
    // Recheck sessions immediately before transition; never approve/apply inventory.
    const fresh=await countSessions(id,oms);
    if(fresh.some(s=>EDITABLE.has(text(s.statusId)))) throw new OmsLookupError('A session was opened while you reviewed. Refresh progress.',409);
    await oms.mutate(workPath(id),{statusId:'CYCLE_CNT_CMPLTD'},'PUT');
    return overview(id,ctx,oms);
  }
  if(!progress.allSubmitted) throw new OmsLookupError('Submit all sessions before confirming missing products or discarding extras.',409);
  const selected=Array.isArray(payload.productIds)?payload.productIds.map(text):[];
  if(!selected.length || selected.length>25 || new Set(selected).size!==selected.length) throw new OmsLookupError('Choose between 1 and 25 products.',400);
  const items=selected.map(productId=>progress.items.find(i=>i.productId===productId));
  if(items.some(i=>!i)) throw new OmsLookupError('A selected product is no longer in this count.',409);
  if(action==='confirmZero') {
    const sessionId=`POSZ_${operation(payload.operationId)}`;
    // A repeated request may already have written zeros. It must never zero a
    // product counted meanwhile by another operator.
    const prior=await countSessions(id,oms), existing=prior.find(s=>text(s.inventoryCountImportId)===sessionId);
    if(existing && text(existing.uploadedByUserLogin)!==ctx.username) throw new OmsLookupError('Zero confirmation identity conflict.',409);
    const already=existing ? await sessionRows(sessionId,ctx,oms) : [];
    if(items.some(i=>!i!.isRequested || (i!.quantity!==null && !(i!.quantity===0 && already.some(row=>text(row.productId)===i!.productId)))))
      throw new OmsLookupError('A selected product has already been counted. Refresh progress.',409);
    if(!existing) await oms.mutate(`${workPath(id)}/sessions`,{inventoryCountImportId:sessionId,workEffortId:id,countImportName:'Confirmed zero in POS',statusId:'SESSION_SUBMITTED',uploadedByUserLogin:ctx.username,createdDate:Date.now(),facilityAreaId:'register'});
    const zeroBalances=rows(await oms.get(`/rest/s1/oms/productFacilities/inventory?${new URLSearchParams({facilityId:ctx.facilityId,productId:selected.join(','),productId_op:'in',pageSize:'26'})}`));
    await oms.mutate(`${resource(sessionId)}/items`,{items:items.map(i=>({uuid:`${sessionId}:${i!.productId}`,productId:i!.productId,productIdentifier:i!.sku,quantity:0,isRequested:'Y',countedByUserLoginId:ctx.username,createdByUserLoginId:ctx.username,createdDate:Date.now(),systemQuantityOnHand:number(zeroBalances.find(row=>text(row.productId)===i!.productId)?.quantityOnHand)}))},'PUT');
    return {saved:true,sessionId};
  }
  if(items.some(i=>i!.isRequested || i!.quantity===null)) throw new OmsLookupError('Only counted, undirected products can be discarded.',409);
  // SKIPPED follows the web app's real decision API. No APPLIED outcome is sent.
  // Require an existing facility inventory record to avoid the service's implicit
  // creation of inventory records for unmapped products.
  const balances=rows(await oms.get(`/rest/s1/oms/productFacilities/inventory?${new URLSearchParams({facilityId:ctx.facilityId,productId:selected.join(','),productId_op:'in',pageSize:'26'})}`));
  if(selected.some(productId=>!balances.some(row=>text(row.productId)===productId))) throw new OmsLookupError('An extra product has no facility inventory record. Review it in HotWax.');
  const pending=items.filter(i=>i!.decision!=='SKIPPED');
  if(pending.length) await oms.mutate(`${BASE}/submit`,{inventoryCountProductsList:pending.map(i=>({productId:i!.productId,facilityId:ctx.facilityId,workEffortId:id,countedQuantity:i!.quantity,decisionOutcomeEnumId:'SKIPPED',comments:'Undirected product discarded during POS count completion'}))});
  return {saved:true};
}
