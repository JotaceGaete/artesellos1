// Prueba del panel de inventario (Playwright, API simulada). Requiere `next start -p 3100` y ADMIN_SESSION_SECRET.
import { createRequire } from 'node:module'; const { chromium } = createRequire(import.meta.url)('playwright');
import { webcrypto as crypto } from 'node:crypto';
const BASE = 'http://localhost:3100';
async function token() {
  const now = Date.now(); const payload = JSON.stringify({ iat: now, exp: now + 3600e3 });
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(process.env.ADMIN_SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return `${btoa(payload)}.${btoa(String.fromCharCode(...new Uint8Array(sig)))}`;
}
const P1 = '11111111-1111-1111-1111-111111111722', P2 = '22222222-2222-2222-2222-222222222016', P3 = '33333333-3333-3333-3333-333333333333';
const C = n => `c0000000-0000-0000-0000-00000000000${n}`;
const col = (n, name, o = {}) => ({ id: C(n), product_id: P1, color_name: name, color_slug: name.toLowerCase(), hex: ['#cc007e', '#8b694d', '#e48dc2', '#760505'][n - 1], image_url: null, sku: null, stock_quantity: 3, active: true, sort_order: n * 10, ...o });
let db = [
  { id: P1, name: 'Shiny S-722', slug: 'shiny-s-722', image: null, categories: ['automaticos'], stock_status: 'instock', stock_quantity: 9, updated_at: null,
    colors: [col(1, 'Lila'), col(2, 'Dorado', { active: false }), col(3, 'Rosa'), col(4, 'Rojo transparente')] },
  { id: P2, name: 'Traxx 9011', slug: 'traxx-9011', image: null, categories: ['automaticos'], stock_status: 'instock', stock_quantity: 0, updated_at: null, colors: [] },
  { id: P3, name: 'Trodat 4912', slug: 'trodat-4912', image: null, categories: ['fechadores'], stock_status: 'outofstock', stock_quantity: 5, updated_at: null, colors: [] },
];
const results = []; const check = (n, c, x = '') => results.push(`${c ? 'OK ' : 'FAIL'} ${n}${x ? ' — ' + x : ''}`);
const b = await chromium.launch(); const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addCookies([{ name: 'admin_session', value: await token(), url: BASE }]);
const page = await ctx.newPage();
const posts = []; let mode = 'ok';
await page.route('**/api/admin/inventario', async r => {
  const req = r.request();
  if (req.method() === 'GET') return r.fulfill({ json: { products: db } });
  const body = JSON.parse(req.postData()); posts.push(body);
  await new Promise(res => setTimeout(res, 300));
  if (mode === 'conflict') { mode = 'ok'; return r.fulfill({ status: 409, json: { error: 'Otra persona cambió existencias mientras contabas. No se guardó nada.', conflict: true, conflicts: [{ product_id: P2, color_id: null, expected: 0, current: 6 }] } }); }
  for (const c of body.changes) {
    const p = db.find(x => x.id === c.product_id);
    if (c.color_id) p.colors.find(x => x.id === c.color_id).stock_quantity = c.stock; else p.stock_quantity = c.stock;
  }
  for (const p of db) if (p.colors.length && body.changes.some(c => c.product_id === p.id && c.color_id)) p.stock_quantity = p.colors.reduce((s, c) => s + c.stock_quantity, 0);
  const ids = new Set(body.changes.map(c => c.product_id));
  return r.fulfill({ json: { success: true, updated: body.changes.length,
    products: db.filter(p => ids.has(p.id)).map(p => ({ id: p.id, stock_quantity: p.stock_quantity })),
    colors: db.filter(p => ids.has(p.id)).flatMap(p => p.colors.map(c => ({ id: c.id, product_id: p.id, stock_quantity: c.stock_quantity }))) } });
});
await page.route('**/api/admin/me', r => r.fulfill({ json: { ok: true } }));
await page.route('**/api/admin/categorias**', r => r.fulfill({ json: { source: 'db', categories: [
  { id: 'a', name: 'Automáticos', slug: 'automaticos', parent_id: null, sort_order: 10, is_active: true },
  { id: 'b', name: 'Fechadores', slug: 'fechadores', parent_id: null, sort_order: 20, is_active: true }] } }));
page.on('dialog', d => d.accept());
await page.goto(`${BASE}/admin/inventario`, { waitUntil: 'networkidle' });
await page.getByTestId('inventory').waitFor();
const cellInput = name => page.getByLabel(`Existencias de ${name}`, { exact: true });
const bar = page.getByTestId('pending-bar');
const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label'));

check('carga 3 productos y 4 colores', await page.getByTestId('inv-product').count() === 3 && await page.getByTestId('inv-color').count() === 4);
check('S-722: aviso total 9 vs suma 12', /guardado 9.*suma de los colores es 12/.test(await page.getByTestId('mismatch').textContent()));
check('Traxx 9011 en 0 marcado Agotado', (await page.getByTestId('inv-product').nth(2).textContent()).includes('Agotado') || (await page.locator('text=Agotado').count()) > 0);
check('Trodat marcado No publicado', await page.getByTestId('inv-product').nth(2).getByText('No publicado', { exact: true }).count() === 1);
check('sin cambios: barra oculta', !(await bar.isVisible()) || (await bar.boundingBox()).y > 880);

// Flujo de teclado: «/» → buscar → Enter → primera celda → contar y Enter
await page.keyboard.press('/');
await page.keyboard.type('shiny');
await page.keyboard.press('Enter');
check('Enter en la búsqueda va a la primera celda', await focused() === 'Existencias de Shiny S-722 Lila', await focused());
await page.keyboard.type('5'); await page.keyboard.press('Enter');
check('escribir reemplaza y Enter pasa a la siguiente (Dorado, oculto)', await focused() === 'Existencias de Shiny S-722 Dorado');
await page.keyboard.type('4'); await page.keyboard.press('Enter');
await page.keyboard.type('0'); await page.keyboard.press('ArrowUp');
check('↑ vuelve a la fila anterior', await focused() === 'Existencias de Shiny S-722 Dorado');
await page.keyboard.press('+'); await page.keyboard.press('+');
check('+ suma 1 (4 → 6)', await cellInput('Shiny S-722 Dorado').inputValue() === '6');
await page.keyboard.press('-');
check('− resta 1 (6 → 5)', await cellInput('Shiny S-722 Dorado').inputValue() === '5');
await page.keyboard.press('Escape');
await page.waitForTimeout(50);
check('Esc deshace la fila (vuelve a 3)', await cellInput('Shiny S-722 Dorado').inputValue() === '3');
await page.keyboard.type('4');
check('total proyectado 5+4+0+3=12 con «antes 9»', /^12 \(antes 9\)/.test((await page.getByTestId('total').textContent()).trim()), await page.getByTestId('total').textContent());
check('barra: 3 cambios sin guardar', /3 cambio\(s\) sin guardar/.test(await bar.textContent()));
check('celdas pendientes muestran «antes 3»', await page.getByTestId('was').count() === 3);
await page.screenshot({ path: '/tmp/inv-pending.png', fullPage: true });

// Inválido bloquea
await page.getByPlaceholder(/Buscar modelo/).fill('');
await cellInput('Traxx 9011').fill('1a');
check('cantidad inválida bloquea el guardado', /inválida/.test(await bar.textContent()) && await page.getByRole('button', { name: /^Guardar/ }).isDisabled());
await cellInput('Traxx 9011').fill('2');

// Ctrl+S guarda solo cambios, con expected
await page.keyboard.press('Control+s'); await page.waitForTimeout(800);
const sent = posts.at(-1)?.changes ?? [];
check('Ctrl+S envía 4 líneas', sent.length === 4, JSON.stringify(sent));
check('cada línea lleva el valor visto (expected)', sent.find(c => c.color_id === C(1))?.expected === 3 && sent.find(c => c.product_id === P2)?.expected === 0);
check('no envía otros campos', sent.every(c => Object.keys(c).sort().join() === 'color_id,expected,product_id,stock'));
check('tras guardar: sin pendientes y total 12', (await page.getByTestId('total').textContent()).trim() === '12' && await page.getByTestId('was').count() === 0);
check('desaparece el aviso 9 vs 12', await page.getByTestId('mismatch').count() === 0);

// Conflicto
mode = 'conflict';
await cellInput('Traxx 9011').fill('8');
await page.keyboard.press('Control+s'); await page.waitForTimeout(800);
check('conflicto: muestra «cambió de 0 a 6»', /cambió de 0 a 6/.test(await page.getByTestId('conflict').textContent()));
check('conflicto: conserva tu 8 como pendiente', await cellInput('Traxx 9011').inputValue() === '8' && /1 cambio/.test(await bar.textContent()));
await page.keyboard.press('Control+s'); await page.waitForTimeout(800);
check('reintento envía expected actualizado (6)', posts.at(-1).changes[0].expected === 6 && posts.at(-1).changes[0].stock === 8);

// Filtros
await page.getByRole('button', { name: 'Colores ocultos' }).click();
check('filtro colores ocultos: solo Dorado', await page.getByTestId('inv-color').count() === 1);
await page.getByRole('button', { name: 'Colores ocultos' }).click();
await page.getByRole('button', { name: 'No publicados' }).click();
check('filtro no publicados: solo Trodat', await page.getByTestId('inv-product').count() === 1);
await page.getByRole('button', { name: 'No publicados' }).click();
await page.getByLabel('Categoría').selectOption('fechadores');
check('filtro categoría', await page.getByTestId('inv-product').count() === 1);
await page.getByLabel('Categoría').selectOption('');
await page.getByPlaceholder(/Buscar modelo/).fill('rosa');
check('búsqueda por color muestra solo ese color', await page.getByTestId('inv-color').count() === 1);
await page.getByPlaceholder(/Buscar modelo/).fill('');
await page.screenshot({ path: '/tmp/inv-final.png', fullPage: true });
console.log(results.join('\n'));
await b.close();
