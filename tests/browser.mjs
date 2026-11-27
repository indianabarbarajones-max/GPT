import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createApp } from '../server/app.ts';

const dir = await mkdtemp(join(tmpdir(), 'studio-browser-'));
const { app, close } = createApp({ databasePath: join(dir, 'test.sqlite'), aiApiKey: '', seedDemo: true, appPin: '2468', whatsapp: {} });
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
async function state() { return (await page.request.get(`${base}/api/state`)).json(); }
async function go(id) { await page.goto(`${base}/#${id}`); await page.locator('main h1').waitFor(); }
async function save(label) { await page.getByRole('dialog').getByRole('button', { name: label, exact: true }).click(); await page.getByRole('dialog').waitFor({ state: 'hidden' }); }
try {
  await page.goto(base); await page.getByLabel('PIN de acesso').fill('2468');
  await page.getByRole('button',{name:'Entrar no studio'}).click();
  await page.getByRole('heading',{name:/Olá, Marina/}).waitFor();
  await go('overview');
  assert.match(await page.locator('main h1').innerText(), /Marina/);
  await go('students');
  await page.getByRole('button', { name: 'Novo aluno', exact: true }).click();
  await page.getByLabel('Nome completo').fill('Teste Navegador');
  await page.getByLabel('E-mail', { exact: true }).fill('navegador@example.com');
  await page.getByLabel('Telefone / WhatsApp', { exact: true }).fill('11999998888');
  await save('Salvar aluno');
  await page.getByLabel('Buscar aluno', { exact: true }).fill('Teste Navegador');
  await page.getByRole('button', { name: 'Editar Teste Navegador', exact: true }).click();
  await page.getByLabel('Mensalidade (R$)', { exact: true }).fill('275');
  await save('Salvar aluno');
  let current = await state();
  const student = current.students.find(item => item.name === 'Teste Navegador');
  assert.equal(student.monthlyFee, 275);
  console.log('PASS cadastro, busca e edição de aluno');

  await go('schedule');
  await page.getByRole('button', { name: 'Nova aula', exact: true }).click();
  await page.getByLabel('Nome da aula').fill('Aula teste navegador');
  await page.getByLabel('Capacidade de alunos').fill('1');
  await page.getByRole('checkbox', { name: 'Teste Navegador', exact: true }).check();
  assert.equal(await page.getByRole('checkbox', { name: 'Ana Martins', exact: true }).isDisabled(), true);
  await save('Salvar aula');
  current = await state();
  const yogaClass = current.classes.find(item => item.title === 'Aula teste navegador');
  assert.deepEqual(yogaClass.studentIds, [student.id]);
  console.log('PASS criação de aula e limite de vagas no navegador');

  const guest = current.students.find(item => item.name === 'Ana Martins');
  assert.ok(guest);
  const triggerAttendance = () => page.getByRole('navigation', { name: 'Navegação principal' }).getByRole('button', { name: 'Chamada', exact: true });
  const attendanceHeading = () => page.getByRole('heading', { name: 'Chamada', exact: true });
  const attendanceTab = name => page.getByRole('tab', { name, exact: true });
  const attendanceGroup = name => page.getByRole('group', { name: `Chamada de ${name}`, exact: true });
  const radio = (name, status) => attendanceGroup(name).getByRole('radio', { name: status, exact: true });
  async function openClassAttendance() {
    await page.getByLabel('Data da aula', { exact: true }).fill(yogaClass.date);
    await page.getByLabel('Aula e horário').selectOption(yogaClass.id);
    await attendanceGroup(student.name).waitFor();
  }

  await triggerAttendance().click();
  await attendanceHeading().waitFor();
  await attendanceTab('Registrar chamada').click();
  await openClassAttendance();
  assert.equal(await radio(student.name, 'Sem marcação').isChecked(), true);
  assert.equal(await attendanceGroup(guest.name).count(), 0);
  await radio(student.name, 'Presente').check();
  await page.getByLabel('Aluno para adicionar').selectOption(guest.id);
  await page.getByRole('button', { name: 'Adicionar à chamada', exact: true }).click();
  await radio(guest.name, 'Falta').check();
  const attendanceSaved = page.waitForResponse(response => response.url().endsWith(`/api/attendance/${yogaClass.id}`) && response.request().method() === 'PATCH');
  await page.getByRole('button', { name: 'Salvar chamada', exact: true }).click();
  assert.equal((await attendanceSaved).status(), 200);
  await page.getByText('Chamada salva', { exact: true }).waitFor();
  assert.deepEqual((await state()).classes.find(item => item.id === yogaClass.id).studentIds, [student.id]);

  await page.reload();
  await attendanceHeading().waitFor();
  await openClassAttendance();
  assert.equal(await radio(student.name, 'Presente').isChecked(), true);
  assert.equal(await radio(guest.name, 'Falta').isChecked(), true);
  await attendanceTab('Histórico').click();
  await page.getByLabel('De', { exact: true }).fill(yogaClass.date);
  await page.getByLabel('Até', { exact: true }).fill(yogaClass.date);
  await page.getByRole('button', { name: 'Buscar', exact: true }).click();
  const attendanceRecord = page.getByRole('article').filter({ has: page.getByRole('heading', { name: yogaClass.title, exact: true }) });
  await attendanceRecord.getByText(student.name, { exact: true }).waitFor();
  await attendanceRecord.getByText(guest.name, { exact: true }).waitFor();
  await attendanceRecord.getByText('Presente', { exact: true }).waitFor();
  await attendanceRecord.getByText('Falta', { exact: true }).waitFor();
  await page.getByRole('tabpanel', { name: 'Histórico', exact: true }).getByRole('combobox').selectOption(guest.id);
  await attendanceRecord.getByText(student.name, { exact: true }).waitFor({ state: 'hidden' });
  await attendanceRecord.getByText(guest.name, { exact: true }).waitFor();
  console.log('PASS Chamada: presença, falta e aluno extra persistem no histórico sem alterar inscrições');

  await go('finance');
  await page.getByRole('button', { name: 'Novo lançamento', exact: true }).click();
  await page.getByLabel('Descrição', { exact: true }).fill('Mensalidade teste navegador');
  await page.getByLabel('Valor (R$)', { exact: true }).fill('275');
  await page.getByLabel('Aluno vinculado (opcional)').selectOption(student.id);
  await save('Salvar lançamento');
  await page.getByRole('button', { name: 'Confirmar Mensalidade teste navegador', exact: true }).click();
  await page.getByRole('button', { name: 'Confirmar Mensalidade teste navegador', exact: true }).waitFor({ state: 'hidden' });
  assert.equal((await state()).transactions.find(item => item.description === 'Mensalidade teste navegador').status, 'paid');
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Exportar CSV', exact: true }).click();
  const file = await downloaded;
  assert.match(file.suggestedFilename(), /^financeiro-\d{4}-\d{2}\.csv$/);
  console.log('PASS recebimento confirmado e exportação financeira');

  await go('students');
  await page.getByRole('button', { name: 'Excluir Teste Navegador', exact: true }).click();
  await save('Excluir aluno');
  current = await state();
  assert.equal(current.students.some(item => item.id === student.id), false);
  assert.equal(current.classes.find(item => item.id === yogaClass.id).studentIds.length, 0);
  assert.equal(current.transactions.find(item => item.description === 'Mensalidade teste navegador').studentId, undefined);
  console.log('PASS exclusão preserva financeiro e remove inscrição');

  await go('content');
  await page.getByLabel('Nome do contato', { exact: true }).fill('Pessoa Exemplo');
  await page.getByLabel('WhatsApp no Brasil (com DDD)', { exact: true }).fill('(11) 99999-8888');
  assert.match(await page.getByLabel('Mensagem para revisar e personalizar').inputValue(), /Olá, Pessoa!/);
  await page.evaluate(() => { window.open = url => { window.__draftUrl = String(url); return null; }; });
  await page.getByRole('button', { name: 'Abrir conversa no WhatsApp', exact: true }).click();
  const draftUrl = new URL(await page.evaluate(() => window.__draftUrl));
  assert.equal(draftUrl.hostname, 'wa.me');
  assert.equal(draftUrl.pathname, '/5511999998888');
  assert.match(draftUrl.searchParams.get('text'), /Studio Aurora/);
  await page.getByRole('button', { name: 'Lembrar de retornar', exact: true }).click();
  await page.getByRole('button', { name: 'Lembrete criado', exact: true }).waitFor();
  assert.equal((await state()).tasks.filter(t => t.title.includes('Retomar contato com Pessoa Exemplo')).length, 1);
  await page.getByRole('tab', { name: 'Calendário de conteúdo', exact: true }).click();
  const beforePlan = (await state()).content.length;
  await page.getByRole('button', { name: 'Planejar 3 conteúdos', exact: true }).click();
  await page.getByRole('button', { name: 'Plano já criado', exact: true }).waitFor();
  assert.equal((await state()).content.length, beforePlan + 3);
  assert.equal(await page.getByRole('button', { name: 'Plano já criado', exact: true }).isDisabled(), true);
  console.log('PASS rascunho WhatsApp sem envio, lembrete e plano editorial sem duplicação');

  const leadName = 'Contato CRM Navegador';
  const inboundText = 'Gostaria de conhecer uma aula de yoga.';
  const replyText = 'Olá! Temos uma aula experimental na quarta.';
  const reminderText = 'Confirmar a aula experimental';
  const crmTab = name => page.getByRole('tab', { name, exact: true });
  const conversation = () => page.getByRole('button', { name: `Abrir conversa com ${leadName}`, exact: true });
  const stage = () => page.getByLabel(`Etapa de ${leadName}`, { exact: true });
  const history = () => page.getByRole('list', { name: 'Mensagens', exact: true });
  await page.getByRole('navigation', { name: 'Navegação principal' }).getByRole('button', { name: 'CRM', exact: true }).click();
  await page.getByRole('heading', { name: 'CRM', exact: true }).waitFor();
  await crmTab('Caixa de entrada').click();
  await page.getByRole('button', { name: 'Simular mensagem', exact: true }).click();
  const simulation = page.getByRole('dialog', { name: 'Simular mensagem', exact: true });
  await simulation.getByLabel('Nome do contato', { exact: true }).fill(leadName);
  await simulation.getByLabel('Telefone / WhatsApp', { exact: true }).fill('(11) 99887-6543');
  await simulation.getByLabel('Mensagem recebida', { exact: true }).fill(inboundText);
  await save('Receber mensagem simulada');
  const unread = page.getByLabel('1 mensagem não lida', { exact: true });
  await unread.waitFor();
  await page.getByRole('button', { name: 'Ver pendências', exact: true }).click();
  await page.getByRole('button', { name: '1 mensagem(ns) de teste não lida(s)', exact: true }).click();
  await conversation().click();
  await history().getByText(inboundText, { exact: true }).waitFor();
  await unread.waitFor({ state: 'hidden' });
  await page.getByLabel('Resposta', { exact: true }).fill(replyText);
  await page.getByRole('button', { name: 'Enviar resposta simulada', exact: true }).click();
  await history().getByText(replyText, { exact: true }).waitFor();
  await history().getByText('Simulada', { exact: true }).waitFor();

  await crmTab('Funil').click();
  const stageSaved = page.waitForResponse(response => /\/api\/crm\/leads\/[^/]+$/.test(response.url()) && response.request().method() === 'PATCH');
  await stage().selectOption('trial');
  assert.equal((await stageSaved).status(), 200);
  await page.getByRole('button', { name: `Agendar retorno para ${leadName}`, exact: true }).click();
  const reminderDialog = page.getByRole('dialog', { name: 'Novo lembrete', exact: true });
  const chosenLead = await reminderDialog.getByRole('combobox').evaluate(select => select.selectedOptions[0]?.textContent);
  assert.match(chosenLead, new RegExp(leadName));
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
  await page.getByLabel('Data do retorno', { exact: true }).fill(today);
  await page.getByLabel('Nota do retorno', { exact: true }).fill(reminderText);
  await save('Salvar lembrete');
  await page.getByRole('button', { name: 'Ver pendências', exact: true }).click();
  await page.getByRole('button', { name: '1 retorno(s) até hoje', exact: true }).click();
  await page.getByText(reminderText, { exact: true }).waitFor();
  await page.getByRole('button', { name: `Concluir retorno de ${leadName}`, exact: true }).click();
  await page.getByText('Concluído', { exact: true }).waitFor();

  await page.reload();
  await page.getByRole('heading', { name: 'CRM', exact: true }).waitFor();
  await crmTab('Funil').click();
  assert.equal(await stage().inputValue(), 'trial');
  await crmTab('Lembretes').click();
  await page.getByText(reminderText, { exact: true }).waitFor();
  await page.getByText('Concluído', { exact: true }).waitFor();
  await crmTab('Caixa de entrada').click();
  await conversation().click();
  await history().getByText(inboundText, { exact: true }).waitFor();
  await history().getByText(replyText, { exact: true }).waitFor();
  console.log('PASS CRM: entrada e resposta simuladas, funil e retorno persistem após recarregar');

  await go('assistant');
  await page.getByRole('button', { name: 'Prepare uma mensagem para um interessado' }).click();
  await page.locator('.chat-message.assistant').waitFor();
  assert.match(await page.locator('.chat-message.assistant').innerText(), /Análise local/);
  assert.match(await page.locator('.chat-message.assistant').innerText(), /Modelo de acolhimento/);
  console.log('PASS assistente local com modelo de comunicação');

  await go('settings');
  await page.getByLabel('Nome do studio',{exact:true}).fill('Studio de teste compartilhado');
  await page.getByLabel('O que o assistente precisa saber sobre o studio?').fill('Prioridade: conteúdo para iniciantes, três publicações por semana.');
  const settingsSaved=page.waitForResponse(r=>r.url().endsWith('/api/settings')&&r.request().method()==='PATCH');
  await page.getByRole('button',{name:'Salvar configurações',exact:true}).click();assert.equal((await settingsSaved).status(),200);
  const second=await browser.newContext();const secondPage=await second.newPage();await secondPage.goto(base+'/#settings');
  await secondPage.getByLabel('PIN de acesso').fill('2468');await secondPage.getByRole('button',{name:'Entrar no studio'}).click();
  await secondPage.getByLabel('Nome do studio',{exact:true}).waitFor();
  assert.equal(await secondPage.getByLabel('Nome do studio',{exact:true}).inputValue(),'Studio de teste compartilhado');
  assert.match(await secondPage.getByLabel('O que o assistente precisa saber sobre o studio?').inputValue(),/iniciantes/);
  await secondPage.getByRole('button',{name:'Sair do studio'}).click();await secondPage.getByLabel('PIN de acesso').waitFor();
  assert.equal((await secondPage.request.get(base+'/api/state')).status(),401);await second.close();
  console.log('PASS PIN, configurações e memória compartilhadas entre dois navegadores independentes; logout protege API');
  await page.setViewportSize({ width: 390, height: 844 });
  for (const id of ['overview', 'students', 'schedule', 'finance', 'routine', 'content', 'growth', 'assistant', 'settings', 'attendance', 'crm']) {
    await go(id);
    if (id === 'attendance') {
      await attendanceHeading().waitFor();
      await openClassAttendance();
    }
    const dimensions = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: window.innerWidth }));
    assert.ok(dimensions.content <= dimensions.viewport, `${id}: overflow ${dimensions.content}/${dimensions.viewport}`);
  }
  await page.getByRole('heading', { name: 'CRM', exact: true }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'CRM mobile pipeline overflow');
  await crmTab('Lembretes').click();
  await page.getByText(reminderText, { exact: true }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'CRM mobile reminders overflow');
  await crmTab('Caixa de entrada').click();
  await conversation().click();
  await history().getByText(replyText, { exact: true }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'CRM mobile inbox overflow');
  await page.getByRole('button', { name: 'Abrir menu', exact: true }).click();
  await page.getByRole('navigation', { name: 'Navegação principal' }).getByRole('button', { name: 'Alunos', exact: true }).click();
  await page.getByRole('heading', { name: 'Seus alunos', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Fechar menu', exact: true }).count(), 0);
  assert.deepEqual(errors, []);
  console.log('PASS onze telas em celular, menu acessível e nenhum erro JavaScript');
} catch (error) {
  await page.screenshot({ path: '/tmp/studio-browser-failure.png', fullPage: true }).catch(() => {});
  throw error;
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
  close();
  await rm(dir, { recursive: true, force: true });
}
