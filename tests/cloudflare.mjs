import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Miniflare, createFetchMock } from 'miniflare';
import { chromium } from 'playwright';

const dir = await mkdtemp(join(tmpdir(), 'studio-cloudflare-'));
const config = JSON.parse(await readFile('wrangler.jsonc', 'utf8'));
const pin = '2468';
const origin = 'https://studio.example';
let runtime;
let browser;

function start(bindings = {}, fetchMock) {
  return new Miniflare({
    modules: true,
    scriptPath: resolve('.data/cloudflare-build/index.js'),
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    bindings: { ...config.vars, APP_PIN: pin, ...bindings },
    durableObjects: { STUDIO: { className: 'Studio', useSQLite: true } },
    durableObjectsPersist: join(dir, 'storage'),
    ...(fetchMock ? { fetchMock } : {}),
    assets: {
      directory: resolve(config.assets.directory), binding: config.assets.binding,
      routerConfig: { has_user_worker: true, static_routing: { user_worker: config.assets.run_worker_first } },
      assetConfig: { not_found_handling: config.assets.not_found_handling, has_static_routing: true },
    },
  });
}
async function request(path, method = 'GET', body, cookie = '', headers = {}) {
  return runtime.dispatchFetch(origin + path, {
    method, redirect: 'manual',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie, 'CF-Connecting-IP': '192.0.2.10', ...headers },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}
async function login(value = pin, headers = {}) {
  const response = await request('/api/auth/login', 'POST', { pin: value }, '', headers);
  return { response, cookie: response.headers.get('set-cookie')?.split(';')[0] ?? '' };
}
async function state(cookie) { const response = await request('/api/state', 'GET', undefined, cookie); assert.equal(response.status, 200); return response.json(); }

try {
  runtime = start();
  assert.equal((await request('/api/health')).status, 200);
  assert.equal((await request('/')).status, 200);
  for (const [path, method] of [['/api/state','GET'], ['/api/settings','PATCH'], ['/api/integrations','GET'], ['/api/assistant','POST'], ['/api/tasks','POST'], ['/api/crm','GET'], ['/api/crm/attention','GET'], ['/api/crm/simulate','POST'], ['/api/attendance','GET'], ['/api/attendance/history','GET'], ['/api/attendance/test-class','PATCH']]) {
    assert.equal((await request(path, method)).status, 401, path);
  }
  assert.equal((await request('/api/state', 'GET', undefined, '', { Accept: 'text/html', 'Sec-Fetch-Dest': 'document' })).status, 401, 'API navigation must never fall through to SPA HTML');
  const first = await login();
  assert.equal(first.response.status, 200);
  const setCookie = first.response.headers.get('set-cookie');
  for (const flag of ['__Host-studio_session=', 'Secure', 'HttpOnly', 'SameSite=Lax', 'Path=/']) assert.ok(setCookie.includes(flag));
  const cookie = first.cookie;
  const empty = await state(cookie);
  assert.equal(empty.demo, false);
  for (const key of ['students','classes','tasks','content','transactions','goals']) assert.equal(empty[key].length, 0);
  assert.equal((await request('/api/state', 'GET', undefined, '__Host-studio_session='+'0'.repeat(64))).status, 401);
  console.log('PASS Cloudflare: PIN no servidor, cookies seguros, base vazia e APIs protegidas');

  assert.equal((await request('/api/settings','PATCH',{ studioName: 'Studio compartilhado', studioMemory: 'Tom acolhedor e sem promessas.' },cookie)).status, 200);
  assert.equal((await request('/api/settings','PATCH',{ studioName: 'Não deve salvar' },cookie,{ Origin:'https://unrelated.example' })).status,403);
  assert.equal((await request('/api/settings','PATCH',{ studioName: 'Não deve salvar' },cookie,{ 'Sec-Fetch-Site':'cross-site' })).status,403);
  assert.equal((await request('/api/settings','PATCH','{invalid',cookie)).status,400);
  assert.equal((await request('/api/settings','PATCH',{ studioMemory:'a'.repeat(70000) },cookie)).status,413);
  assert.equal((await request('/api/settings','PATCH',{ appPin:'1111' },cookie)).status,400);
  const taskResponse = await request('/api/tasks','POST',{title:'Revisar conteúdo da semana', area:'Marketing', dueDate:'2026-10-29', done:false},cookie);
  assert.equal(taskResponse.status,201);
  const task = await taskResponse.json();
  assert.equal((await request(`/api/tasks/${task.id}`,'PATCH',{done:true},cookie)).status,200);
  const second = await login();
  assert.equal((await state(second.cookie)).tasks[0].done,true);
  assert.equal((await state(second.cookie)).settings.studioName,'Studio compartilhado');
  const reply = await request('/api/assistant','POST',{message:'Ajude com divulgação e conteúdo'},cookie);
  assert.equal(reply.status,200);
  assert.equal((await reply.json()).mode,'local');
  console.log('PASS Cloudflare: validação, proteção de origem, rotina e dados compartilhados');

  const studentResponse = await request('/api/students','POST',{name:'Aluna teste',email:'',phone:'',plan:'Mensal',monthlyFee:180,status:'active',renewalDate:'2026-11-01'},cookie);
  assert.equal(studentResponse.status,201);
  const student = await studentResponse.json();
  const cls = {title:'Yoga teste',date:'2026-10-30',startTime:'08:00',duration:60,capacity:1,instructor:'Equipe',studentIds:[student.id]};
  assert.equal((await request('/api/classes','POST',{...cls,syncToGoogle:true},cookie)).status,400);
  assert.equal((await request('/api/classes','POST',{...cls,studentIds:[student.id,student.id]},cookie)).status,400);
  const classResponse = await request('/api/classes','POST',cls,cookie);
  assert.equal(classResponse.status,201);
  const attendanceClass = await classResponse.json();
  const classAttendance = `/api/attendance/${attendanceClass.id}`;
  const attendanceHistory = `/api/attendance/history?from=${cls.date}&to=${cls.date}`;
  const dailySchedule = await request(`/api/attendance?date=${cls.date}`, 'GET', undefined, cookie);
  assert.equal(dailySchedule.status, 200);
  assert.deepEqual((await dailySchedule.json()).find(session => session.classId === attendanceClass.id)?.entries, []);
  const mark = { date: cls.date, startTime: cls.startTime, changes: [{ studentId: student.id, status: 'present', previousStatus: null }] };
  assert.equal((await request(classAttendance, 'PATCH', mark, cookie, { Origin: 'https://unrelated.example' })).status, 403);
  const attendanceResponse = await request(classAttendance, 'PATCH', mark, cookie);
  assert.equal(attendanceResponse.status, 200);
  const attendance = await attendanceResponse.json();
  assert.equal(attendance.entries[0].studentName, student.name);
  assert.equal(attendance.entries[0].status, 'present');
  const sharedHistory = await request(attendanceHistory, 'GET', undefined, second.cookie);
  assert.equal(sharedHistory.status, 200);
  assert.deepEqual(await sharedHistory.json(), [attendance]);
  assert.equal((await request('/api/transactions','POST',{description:'Mensalidade teste',category:'Mensalidades',type:'income',amount:180,dueDate:'2026-10-30',status:'pending',studentId:student.id},cookie)).status,201);
  assert.equal((await request(`/api/students/${student.id}`,'DELETE',undefined,cookie)).status,204);
  const afterDelete = await state(cookie);
  assert.equal(afterDelete.classes[0].studentIds.length,0);
  assert.equal(afterDelete.transactions[0].studentId,undefined);
  const integration = await (await request('/api/integrations','GET',undefined,cookie)).json();
  assert.equal(integration.google.configured,false);
  assert.equal(integration.ai.configured,false);
  assert.equal((await request('/api/not-found','GET',undefined,cookie)).status,404);
  console.log('PASS Cloudflare: relações preservadas e Google bloqueado até conexão real');

  const crm = async (session = cookie) => {
    const response = await request('/api/crm', 'GET', undefined, session);
    assert.equal(response.status, 200);
    return response.json();
  };
  const initialCrm = await crm();
  assert.deepEqual(initialCrm, { mode: 'simulated', leads: [], reminders: [] });
  const inbound = { name: 'Joana Teste', phone: '(11) 99123-4567', text: 'Tem vaga para aula experimental?', eventId: 'message-test-inbound-1' };
  assert.equal((await request('/api/crm/simulate', 'POST', inbound, cookie, { Origin: 'https://unrelated.example' })).status, 403);
  assert.equal((await request('/api/crm/simulate', 'POST', { ...inbound, phone: '1234' }, cookie)).status, 400);
  const received = await request('/api/crm/simulate', 'POST', inbound, cookie);
  assert.equal(received.status, 201);
  const { leadId } = await received.json();
  const replay = await request('/api/crm/simulate', 'POST', inbound, cookie);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { leadId });
  const nextInbound = await request('/api/crm/simulate', 'POST', {
    ...inbound, phone: '+55 11 99123-4567', text: 'De preferência pela manhã.', eventId: 'message-test-inbound-2',
  }, cookie);
  assert.equal(nextInbound.status, 201);
  assert.deepEqual(await nextInbound.json(), { leadId });
  const messagesPath = `/api/crm/leads/${leadId}/messages`;
  const threadResponse = await request(messagesPath, 'GET', undefined, second.cookie);
  assert.equal(threadResponse.status, 200);
  const thread = await threadResponse.json();
  assert.equal(thread.canReply, true);
  assert.deepEqual(thread.messages.map(message => message.direction), ['inbound', 'inbound']);
  const firstMessage = thread.messages.find(message => message.text === inbound.text);
  const nextMessage = thread.messages.find(message => message.text === 'De preferência pela manhã.');
  assert.ok(firstMessage && nextMessage);
  const [lead] = (await crm()).leads;
  assert.equal(lead.id, leadId);
  assert.equal(lead.phone, '5511991234567');
  assert.equal(lead.stage, 'new');
  assert.equal(lead.unread, 2);
  assert.deepEqual(await (await request('/api/crm/attention', 'GET', undefined, cookie)).json(), { mode: 'simulated', unread: 2, due: 0 });
  assert.equal((await request(`/api/crm/leads/${leadId}/read`, 'POST', { through: firstMessage.id }, second.cookie)).status, 204);
  assert.equal((await crm()).leads[0].unread, 1);
  assert.equal((await request(`/api/crm/leads/${leadId}/read`, 'POST', { through: nextMessage.id }, second.cookie)).status, 204);
  assert.equal((await crm()).leads[0].unread, 0);
  const replyPayload = { text: 'Sim, temos aula experimental na quarta.', requestId: 'message-test-outbound-1' };
  const sent = await request(messagesPath, 'POST', replyPayload, second.cookie);
  assert.equal(sent.status, 201);
  const sentMessage = await sent.json();
  assert.equal(sentMessage.text, replyPayload.text);
  assert.equal(sentMessage.direction, 'outbound');
  assert.equal(sentMessage.status, 'simulated');
  const repeatedReply = await request(messagesPath, 'POST', replyPayload, second.cookie);
  assert.equal(repeatedReply.status, 200);
  assert.equal((await repeatedReply.json()).id, sentMessage.id);
  assert.equal((await request(`/api/crm/leads/${leadId}`, 'PATCH', { stage: 'trial' }, cookie)).status, 200);
  const reminderResponse = await request('/api/crm/reminders', 'POST', { leadId, dueDate: '2020-01-10', note: 'Confirmar aula com Joana' }, cookie);
  assert.equal(reminderResponse.status, 201);
  const reminder = await reminderResponse.json();
  assert.deepEqual(await (await request('/api/crm/attention', 'GET', undefined, cookie)).json(), { mode: 'simulated', unread: 0, due: 1 });
  assert.equal((await request(`/api/crm/reminders/${reminder.id}`, 'PATCH', { done: true }, cookie)).status, 200);
  assert.deepEqual(await (await request('/api/crm/attention', 'GET', undefined, cookie)).json(), { mode: 'simulated', unread: 0, due: 0 });
  console.log('PASS Cloudflare: entrada e resposta simuladas, deduplicação, leitura e lembretes do CRM');

  await runtime.dispose();
  runtime = start();
  assert.equal((await state(cookie)).settings.studioMemory,'Tom acolhedor e sem promessas.');
  assert.equal((await state(cookie)).tasks[0].id,task.id);
  const restoredHistory = await request(attendanceHistory, 'GET', undefined, cookie);
  assert.equal(restoredHistory.status, 200);
  assert.deepEqual(await restoredHistory.json(), [{ ...attendance, studentIds: [] }]);
  console.log('PASS Cloudflare: chamada protegida pelo PIN, compartilhada e preservada após a exclusão do aluno e reinício');
  const restoredCrm = await crm();
  assert.equal(restoredCrm.leads.length, 1);
  assert.equal(restoredCrm.leads[0].id, leadId);
  assert.equal(restoredCrm.leads[0].stage, 'trial');
  assert.equal(restoredCrm.leads[0].unread, 0);
  assert.equal(restoredCrm.reminders.find(item => item.id === reminder.id)?.done, true);
  const restoredThread = await (await request(messagesPath, 'GET', undefined, cookie)).json();
  assert.equal(restoredThread.messages.length, 3);
  assert.equal(restoredThread.messages.filter(message => message.id === sentMessage.id && message.text === replyPayload.text).length, 1);
  assert.equal((await request('/api/auth/logout','POST',{},cookie)).status,200);
  assert.equal((await request('/api/state','GET',undefined,cookie)).status,401);
  assert.equal((await request('/api/state','GET',undefined,second.cookie)).status,200);
  for (let i=0;i<6;i++) assert.equal((await login('000000',{ 'CF-Connecting-IP':'192.0.2.99' })).response.status,401);
  let limited = (await login(pin,{ 'CF-Connecting-IP':'192.0.2.99' })).response;
  assert.equal(limited.status,429);
  assert.ok(Number(limited.headers.get('retry-after'))>0);
  await runtime.dispose(); runtime=start();
  assert.equal((await login(pin,{ 'CF-Connecting-IP':'192.0.2.99' })).response.status,429);
  console.log('PASS Cloudflare: dados, sessões e limite de tentativas sobrevivem ao reinício');

  const googleEnv = { GOOGLE_CLIENT_ID:'test-client-id', GOOGLE_CLIENT_SECRET:'test-client-secret' };
  const mock = createFetchMock(); mock.disableNetConnect();
  mock.get('https://oauth2.googleapis.com').intercept({method:'POST',path:'/token'}).reply(200,{access_token:'test-access-token',refresh_token:'test-refresh-token',token_type:'Bearer',expires_in:3600});
  mock.get('https://www.googleapis.com').intercept({method:'GET',path:/^\/calendar\/v3\/calendars\/primary\/events\/[a-f0-9]+$/}).reply(404,{});
  let readRemoteEvent;
  mock.get('https://www.googleapis.com').intercept({method:'POST',path:'/calendar/v3/calendars/primary/events?sendUpdates=none'}).reply(200,options=>{readRemoteEvent=new Response(options.body).json();return {id:'test-event-id'};});
  await runtime.dispose(); runtime=start(googleEnv,mock);
  const connect=await request('/api/integrations/google/connect','GET',undefined,second.cookie);
  assert.equal(connect.status,302);
  const authorization=new URL(connect.headers.get('location'));
  assert.equal(authorization.hostname,'accounts.google.com');
  const callback=await request('/api/integrations/google/callback?code=test-code&state='+authorization.searchParams.get('state'),'GET',undefined,second.cookie);
  assert.equal(callback.status,302);
  assert.equal(callback.headers.get('location'),'/?google=connected#settings');
  const opted=await request('/api/classes','POST',{...cls,studentIds:[],syncToGoogle:true},second.cookie);
  assert.equal(opted.status,201);
  const synced=await opted.json();
  assert.equal(synced.googleSyncStatus,'synced',JSON.stringify({error:synced.googleSyncError,pending:mock.pendingInterceptors().map(item=>({method:item.method,path:String(item.path)}))}));
  assert.equal((await readRemoteEvent).summary,cls.title);
  const noNetwork=createFetchMock();noNetwork.disableNetConnect();
  await runtime.dispose();runtime=start(googleEnv,noNetwork);
  const persistedIntegration=await request('/api/integrations','GET',undefined,second.cookie);
  assert.equal((await persistedIntegration.json()).google.connected,true);
  const persisted=await state(second.cookie);
  assert.equal(persisted.classes.find(item=>item.id===synced.id).googleSyncStatus,'synced');
  assert.equal(JSON.stringify(persisted).includes('test-refresh-token'),false);
  assert.equal(JSON.stringify(persisted).includes('test-client-secret'),false);
  console.log('PASS Cloudflare: OAuth e evento simulados; tokens criptografados persistem sem arquivos locais');

  // Real Chromium accesses the local Workers runtime, with two independent cookie jars.
  const local = await runtime.ready;
  browser = await chromium.launch({ executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium',args:['--no-sandbox'] });
  const contexts = await Promise.all([browser.newContext(),browser.newContext({viewport:{width:390,height:844}})]);
  const pages = await Promise.all(contexts.map(context=>context.newPage()));
  const errors=[];
  for (const page of pages) {
    page.on('pageerror',error=>errors.push(error.message));
    await page.goto(local.href);
    await page.getByLabel('PIN de acesso').fill(pin);
    await page.getByRole('button',{name:'Entrar no studio'}).click();
    await page.locator('main h1').waitFor();
  }
  await pages[0].request.patch(new URL('/api/settings',local).href,{data:{studioName:'Studio em dois dispositivos'}});
  const browserState=await (await pages[1].request.get(new URL('/api/state',local).href)).json();
  assert.equal(browserState.settings.studioName,'Studio em dois dispositivos');
  for (const id of ['overview','routine','content','schedule','students','finance','growth','assistant','settings','crm','attendance']) {
    await pages[1].goto(new URL('/#'+id,local).href);
    await pages[1].locator('main h1').waitFor();
    assert.ok(await pages[1].evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),id);
  }
  assert.deepEqual(errors,[]);
  await browser.close(); browser=undefined;
  console.log('PASS Cloudflare: login em dois navegadores e onze telas no celular sem erros');

  const webhookPath = '/api/integrations/whatsapp/webhook';
  const meta = {
    WHATSAPP_MODE: 'live', WHATSAPP_PHONE_NUMBER_ID: '100123', WHATSAPP_ACCESS_TOKEN: 'test-meta-access-token',
    WHATSAPP_APP_SECRET: 'test-meta-app-secret', WHATSAPP_VERIFY_TOKEN: 'test-meta-verify-token',
  };
  const verification = new URLSearchParams({ 'hub.mode': 'subscribe', 'hub.verify_token': meta.WHATSAPP_VERIFY_TOKEN, 'hub.challenge': '89451234' });
  assert.equal((await request(`${webhookPath}?${verification}`)).status, 404);
  await runtime.dispose();
  runtime = start({ WHATSAPP_MODE: 'live' }, noNetwork);
  assert.deepEqual(await crm(second.cookie), { mode: 'unavailable', leads: [], reminders: [] });
  assert.equal((await request(`${webhookPath}?${verification}`)).status, 404);

  const metaMock = createFetchMock();
  metaMock.disableNetConnect();
  let graphRequest;
  let graphHeaders;
  metaMock.get('https://graph.facebook.com').intercept({
    method: 'POST', path: '/v25.0/100123/messages',
  }).reply(200, options => {
    graphRequest = new Response(options.body).json();
    graphHeaders = options.headers;
    return { messages: [{ id: 'wamid.test-outbound-1' }] };
  });
  await runtime.dispose();
  runtime = start(meta, metaMock);
  assert.deepEqual(await crm(second.cookie), { mode: 'live', leads: [], reminders: [] });
  assert.equal((await request(messagesPath, 'GET', undefined, second.cookie)).status, 404);
  assert.equal((await request('/api/crm/simulate', 'POST', inbound, second.cookie)).status, 409);
  const verified = await request(`${webhookPath}?${verification}`);
  assert.equal(verified.status, 200);
  assert.equal(await verified.text(), '89451234');
  verification.set('hub.verify_token', 'wrong-token');
  assert.equal((await request(`${webhookPath}?${verification}`)).status, 403);

  const webhook = (phoneNumberId, value) => JSON.stringify({ object: 'whatsapp_business_account', entry: [{
    changes: [{ field: 'messages', value: { metadata: { phone_number_id: phoneNumberId }, ...value } }],
  }] });
  const signature = raw => `sha256=${createHmac('sha256', meta.WHATSAPP_APP_SECRET).update(raw).digest('hex')}`;
  const deliver = (raw, signed = signature(raw)) => request(webhookPath, 'POST', raw, '', { Origin: '', 'X-Hub-Signature-256': signed });
  const makeInbound = (phone, name, id, text, at = Date.now()) => ({
    contacts: [{ wa_id: phone, profile: { name } }],
    messages: [{ id, from: phone, timestamp: String(Math.floor(at / 1000)), type: 'text', text: { body: text } }],
  });
  const liveInbound = makeInbound(lead.phone, 'Contato WhatsApp', 'wamid.test-inbound-1', 'Mensagem do transporte simulado da Meta');
  const raw = webhook(meta.WHATSAPP_PHONE_NUMBER_ID, liveInbound);
  assert.equal((await request(webhookPath, 'POST', raw)).status, 403);
  assert.equal((await deliver(`${raw} `, signature(raw))).status, 403);
  assert.equal((await deliver(webhook('100456', liveInbound))).status, 200);
  assert.deepEqual((await crm(second.cookie)).leads, []);
  assert.equal((await deliver(raw)).status, 200);
  assert.equal((await deliver(raw)).status, 200);
  const liveSnapshot = await crm(second.cookie);
  assert.equal(liveSnapshot.leads.length, 1);
  const [liveLead] = liveSnapshot.leads;
  assert.notEqual(liveLead.id, leadId);
  assert.equal(liveLead.phone, lead.phone);
  assert.equal(liveLead.name, 'Contato WhatsApp');
  assert.equal(liveLead.unread, 1);
  const liveMessagesPath = `/api/crm/leads/${liveLead.id}/messages`;
  const liveThread = await (await request(liveMessagesPath, 'GET', undefined, second.cookie)).json();
  assert.equal(liveThread.canReply, true);
  assert.ok(liveThread.replyUntil);
  assert.equal(liveThread.messages.length, 1);

  const liveReplyPayload = { ...replyPayload, text: 'Resposta pela API simulada da Meta.' };
  const liveReply = await request(liveMessagesPath, 'POST', liveReplyPayload, second.cookie);
  assert.equal(liveReply.status, 201, JSON.stringify({ body: await liveReply.clone().text(), pending: metaMock.pendingInterceptors().map(item => item.path) }));
  const liveMessage = await liveReply.json();
  assert.equal(liveMessage.status, 'accepted');
  const graphBody = await graphRequest;
  assert.equal(new Headers(graphHeaders).get('authorization'), `Bearer ${meta.WHATSAPP_ACCESS_TOKEN}`);
  assert.equal(graphBody.messaging_product, 'whatsapp');
  assert.equal(graphBody.to, lead.phone);
  assert.deepEqual(graphBody.text, { body: liveReplyPayload.text, preview_url: false });
  assert.equal(graphBody.biz_opaque_callback_data, liveMessage.id);
  const liveRepeat = await request(liveMessagesPath, 'POST', liveReplyPayload, second.cookie);
  assert.equal(liveRepeat.status, 200);
  assert.equal((await liveRepeat.json()).id, liveMessage.id);
  assert.deepEqual(metaMock.pendingInterceptors(), []);
  const status = value => webhook(meta.WHATSAPP_PHONE_NUMBER_ID, { statuses: [{
    id: 'wamid.test-outbound-1', status: value, timestamp: String(Math.floor(Date.now() / 1000)),
    biz_opaque_callback_data: graphBody.biz_opaque_callback_data,
  }] });
  assert.equal((await deliver(status('delivered'))).status, 200);
  assert.equal((await deliver(status('sent'))).status, 200);
  const withStatus = await (await request(liveMessagesPath, 'GET', undefined, second.cookie)).json();
  assert.equal(withStatus.messages.find(message => message.id === liveMessage.id)?.status, 'delivered');
  const expiredInbound = makeInbound('5511988889999', 'Contato antigo', 'wamid.test-inbound-expired', 'Conversa fora da janela', Date.now() - 25 * 60 * 60 * 1000);
  assert.equal((await deliver(webhook(meta.WHATSAPP_PHONE_NUMBER_ID, expiredInbound))).status, 200);
  const expiredLead = (await crm(second.cookie)).leads.find(item => item.name === 'Contato antigo');
  assert.ok(expiredLead);
  const expiredMessagesPath = `/api/crm/leads/${expiredLead.id}/messages`;
  assert.equal((await (await request(expiredMessagesPath, 'GET', undefined, second.cookie)).json()).canReply, false);
  assert.equal((await request(expiredMessagesPath, 'POST', { ...liveReplyPayload, requestId: 'expired-reply' }, second.cookie)).status, 409);

  await runtime.dispose();
  runtime = start({ ...meta, WHATSAPP_PHONE_NUMBER_ID: '100456' }, noNetwork);
  assert.deepEqual(await crm(second.cookie), { mode: 'live', leads: [], reminders: [] });
  assert.equal((await request(liveMessagesPath, 'GET', undefined, second.cookie)).status, 404);
  assert.equal((await deliver(raw)).status, 200);
  assert.deepEqual((await crm(second.cookie)).leads, []);
  assert.equal((await deliver(webhook('100456', liveInbound))).status, 200);
  assert.notEqual((await crm(second.cookie)).leads[0].id, liveLead.id);

  await runtime.dispose();
  runtime = start(meta, noNetwork);
  assert.equal((await crm(second.cookie)).leads.find(item => item.phone === lead.phone)?.id, liveLead.id);
  const restoredLiveThread = await (await request(liveMessagesPath, 'GET', undefined, second.cookie)).json();
  assert.equal(restoredLiveThread.messages.find(message => message.id === liveMessage.id)?.status, 'delivered');
  const publicCrm = JSON.stringify(await crm(second.cookie));
  for (const key of ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN']) assert.ok(!publicCrm.includes(meta[key]));

  await runtime.dispose();
  runtime = start({}, noNetwork);
  assert.equal((await crm(second.cookie)).leads[0].id, leadId);
  assert.equal((await request(liveMessagesPath, 'GET', undefined, second.cookie)).status, 404);
  assert.equal((await request(webhookPath, 'POST', raw)).status, 404);
  console.log('PASS Cloudflare: webhook assinado e Graph simulados, janela de resposta, status e isolamento por número e modo');

  await runtime.dispose();runtime=start({APP_PIN:'8642'});
  assert.equal((await request('/api/state','GET',undefined,second.cookie)).status,401);
  assert.equal((await login('8642')).response.status,200);
  await runtime.dispose();runtime=start({APP_PIN:''});
  assert.equal((await request('/api/auth/login','POST',{pin})).status,503);
  console.log('PASS Cloudflare: troca de PIN revoga sessões e ausência de segredo bloqueia entrada');
} finally {
  await browser?.close();
  await runtime?.dispose();
  await rm(dir,{recursive:true,force:true});
}
