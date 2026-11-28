// Entrega 2b: reglas de inventario (src/lib/inventory.ts), API /api/admin/inventario y
// «agotado» en el catálogo público. No toca ninguna base: Supabase falso en memoria.
import { test, before, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ROOT = new URL('../', import.meta.url);
const OUT = '/tmp/artesellos-inventory-' + process.pid;
const ALIASES = {
  'next/server': './mock-next-server.mjs',
  '@/lib/supabaseServer': './mock-supabaseServer.mjs',
  '@/lib/adminSession': './mock-adminSession.mjs',
  '@/lib/productImages': './productImages.mjs',
  '@/lib/assetUrl': './assetUrl.mjs',
  '@/lib/inventory': './inventory.mjs',
};
function transpile(rel, out) {
  let js = ts.transpileModule(readFileSync(new URL(rel, ROOT), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  for (const [from, to] of Object.entries(ALIASES)) js = js.split(`'${from}'`).join(`'${to}'`);
  assert.equal(js.match(/from\s+['"]@\/[^'"]+['"]/), null, `import sin resolver en ${rel}`);
  writeFileSync(`${OUT}/${out}`, js);
}

let inv, route, adapter;
before(async () => {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(`${OUT}/mock-next-server.mjs`, `
    export class NextResponse { static json(b, i = {}) { return new Response(JSON.stringify(b), { status: i.status ?? 200, headers: { 'content-type': 'application/json' } }); } }
    export const NextRequest = Request;`);
  writeFileSync(`${OUT}/mock-supabaseServer.mjs`, `export function createSupabaseAdmin() { return globalThis.__fake; }`);
  writeFileSync(`${OUT}/mock-adminSession.mjs`, `export async function requireAdminSession() { return globalThis.__authError ?? null; }`);
  transpile('src/lib/inventory.ts', 'inventory.mjs');
  transpile('src/lib/productImages.ts', 'productImages.mjs');
  transpile('src/lib/assetUrl.ts', 'assetUrl.mjs');
  transpile('src/lib/productAdapter.ts', 'productAdapter.mjs');
  transpile('src/app/api/admin/inventario/route.ts', 'route.mjs');
  inv = await import(pathToFileURL(`${OUT}/inventory.mjs`).href);
  route = await import(pathToFileURL(`${OUT}/route.mjs`).href);
  adapter = await import(pathToFileURL(`${OUT}/productAdapter.mjs`).href);
});

const P1 = '11111111-1111-1111-1111-111111111722'; // con colores
const P2 = '22222222-2222-2222-2222-222222222016'; // sin colores
const C = n => `c0000000-0000-0000-0000-00000000000${n}`;
const color = (n, o = {}) => ({ id: C(n), product_id: P1, color_name: `Color ${n}`, color_slug: `color-${n}`, hex: null, image_url: null, sku: null, stock_quantity: 3, active: true, sort_order: n * 10, ...o });
const products = () => [
  { id: P1, name: 'Shiny S-722', slug: 'shiny-s-722', image: null, categories: ['automaticos'], stock_status: 'instock', stock_quantity: 9, updated_at: null,
    colors: [color(1, { color_name: 'Lila', color_slug: 'lila', sku: 'S722-LIL' }), color(2, { color_name: 'Dorado', color_slug: 'dorado', active: false }), color(3, { color_name: 'Rosa', color_slug: 'Rosa' }), color(4, { color_name: 'Rojo transparente', color_slug: 'rojo-transparente' })] },
  { id: P2, name: 'Traxx 916', slug: 'traxx-916', image: null, categories: ['fechadores'], stock_status: 'instock', stock_quantity: 10, updated_at: null, colors: [] },
  { id: '33333333-3333-3333-3333-333333333333', name: 'Trodat 4912', slug: 'trodat-4912', image: null, categories: ['automaticos'], stock_status: 'outofstock', stock_quantity: 0, updated_at: null, colors: [] },
];

describe('reglas de inventario', () => {
  test('parseCount: solo enteros sin signo', () => {
    assert.equal(inv.parseCount('12'), 12);
    assert.equal(inv.parseCount(' 0 '), 0);
    for (const bad of ['', '-1', '1.5', 'abc', '1e3', '9999999', null, undefined]) assert.equal(inv.parseCount(bad), null, String(bad));
  });

  test('isSoldOut: 0 = agotado; desconocido no; oculto se mantiene como antes', () => {
    assert.equal(inv.isSoldOut({ stock_status: 'instock', stock_quantity: 0 }), true);
    assert.equal(inv.isSoldOut({ stock_status: 'instock', stock_quantity: 3 }), false);
    assert.equal(inv.isSoldOut({ stock_status: 'instock', stock_quantity: null }), false);
    assert.equal(inv.isSoldOut({ stock_status: 'outofstock', stock_quantity: 5 }), true);
  });

  test('sin cambios escritos no hay nada que guardar', () => {
    assert.deepEqual(inv.buildChanges(products(), {}), []);
    assert.deepEqual(inv.buildChanges(products(), { [inv.rowKey(P2)]: '10' }), [], 'mismo valor no cuenta');
  });

  test('buildChanges: color y producto simple, con el valor que se vio (expected)', () => {
    const d = { [inv.rowKey(P1, C(1))]: '7', [inv.rowKey(P2)]: '0', [inv.rowKey(P1, C(3))]: 'x' };
    assert.deepEqual(inv.buildChanges(products(), d), [
      { product_id: P1, color_id: C(1), expected: 3, stock: 7 },
      { product_id: P2, color_id: null, expected: 10, stock: 0 },
    ]);
    assert.equal(inv.isInvalid(d, inv.rowKey(P1, C(3))), true);
  });

  test('total proyectado = suma de todos los colores, incluidos los ocultos', () => {
    const [p] = products();
    assert.equal(inv.projectedTotal(p, {}), 12, 'S-722: suma 12 aunque el total guardado sea 9');
    assert.equal(inv.savedColorSum(p), 12);
    assert.equal(inv.projectedTotal(p, { [inv.rowKey(P1, C(2))]: '10' }), 3 + 10 + 3 + 3);
  });

  describe('filtros', () => {
    const f = o => ({ ...inv.EMPTY_FILTERS, ...o });
    const names = r => r.map(x => `${x.product.slug}:${x.colors.map(c => c.color_slug).join('+')}`);
    test('búsqueda por modelo muestra todos sus colores', () => {
      assert.deepEqual(names(inv.filterInventory(products(), f({ text: 'shiny 722' }), {})), ['shiny-s-722:lila+dorado+Rosa+rojo-transparente']);
    });
    test('búsqueda por color o SKU muestra solo esos colores', () => {
      assert.deepEqual(names(inv.filterInventory(products(), f({ text: 'rojo' }), {})), ['shiny-s-722:rojo-transparente']);
      assert.deepEqual(names(inv.filterInventory(products(), f({ text: 's722-lil' }), {})), ['shiny-s-722:lila']);
    });
    test('sin acentos ni mayúsculas', () => {
      assert.equal(inv.filterInventory(products(), f({ text: 'TRODAT' }), {}).length, 1);
    });
    test('categoría, con/sin colores, no publicados, colores ocultos', () => {
      assert.deepEqual(names(inv.filterInventory(products(), f({ categories: ['fechadores'] }), {})), ['traxx-916:']);
      assert.equal(inv.filterInventory(products(), f({ kind: 'colors' }), {}).length, 1);
      assert.equal(inv.filterInventory(products(), f({ kind: 'simple' }), {}).length, 2);
      assert.deepEqual(names(inv.filterInventory(products(), f({ unpublished: true }), {})), ['trodat-4912:']);
      assert.deepEqual(names(inv.filterInventory(products(), f({ hiddenColors: true }), {})), ['shiny-s-722:dorado']);
    });
    test('stock 0 considera lo escrito sin guardar', () => {
      assert.deepEqual(names(inv.filterInventory(products(), f({ zero: true }), {})), ['trodat-4912:']);
      const d = { [inv.rowKey(P1, C(4))]: '0' };
      assert.deepEqual(names(inv.filterInventory(products(), f({ zero: true }), d)), ['shiny-s-722:rojo-transparente', 'trodat-4912:']);
    });
    test('pendientes', () => {
      const d = { [inv.rowKey(P2)]: '4' };
      assert.deepEqual(names(inv.filterInventory(products(), f({ pending: true }), d)), ['traxx-916:']);
    });
  });

  test('parseInventoryChanges valida la forma', () => {
    const ok = { product_id: P2, color_id: null, expected: 10, stock: 4 };
    assert.deepEqual(inv.parseInventoryChanges([ok]), { ok: true, changes: [ok] });
    for (const [label, raw] of [
      ['no lista', {}], ['producto inválido', [{ ...ok, product_id: 'x' }]], ['color inválido', [{ ...ok, color_id: 5 }]],
      ['stock negativo', [{ ...ok, stock: -1 }]], ['decimal', [{ ...ok, stock: 1.5 }]], ['texto', [{ ...ok, stock: '4' }]],
      ['expected ausente', [{ product_id: P2, stock: 1 }]], ['repetida', [ok, { ...ok, stock: 5 }]],
    ]) assert.equal(inv.parseInventoryChanges(raw).ok, false, label);
  });

  test('applySavedCounts y applyConflicts actualizan la referencia', () => {
    const saved = inv.applySavedCounts(products(), { products: [{ id: P1, stock_quantity: 16 }], colors: [{ id: C(1), stock_quantity: 7 }] });
    assert.equal(saved[0].stock_quantity, 16);
    assert.equal(saved[0].colors[0].stock_quantity, 7);
    assert.equal(saved[1].stock_quantity, 10, 'producto no tocado queda igual');
    const conf = inv.applyConflicts(products(), [{ product_id: P2, color_id: null, expected: 10, current: 6 }, { product_id: P1, color_id: C(3), expected: 3, current: 1 }]);
    assert.equal(conf[1].stock_quantity, 6);
    assert.equal(conf[0].colors[2].stock_quantity, 1);
    assert.deepEqual(inv.parseConflicts('[{"product_id":"a","color_id":null,"expected":1,"current":2}]').length, 1);
    assert.deepEqual(inv.parseConflicts('no json'), []);
  });
});

// ---------------------------------------------------------------------------
// API con Supabase falso.
function fakeSupabase({ rpcResult } = {}) {
  const db = {
    products: [
      { id: P1, name: 'Shiny S-722', slug: 'shiny-s-722', images: '["https://media.artesellos.cl/722.jpg"]', categories: ['automaticos'], stock_status: 'instock', stock_quantity: 9, updated_at: 't', price: 15000, description: 'no debe salir' },
      { id: P2, name: 'Traxx 916', slug: 'traxx-916', images: null, categories: ['fechadores'], stock_status: 'instock', stock_quantity: 10, updated_at: 't' },
    ],
    product_colors: [color(2, { sort_order: 20 }), color(1, { sort_order: 10 })],
    calls: [], selects: [],
  };
  class Q {
    constructor(t) { this.t = t; }
    select(cols) { db.selects.push({ table: this.t, cols }); return this; }
    order() { return this; }
    limit() { return this; }
    then(res) { res({ data: db[this.t].map(r => ({ ...r })), error: null }); }
  }
  return {
    db,
    client: {
      from: t => new Q(t),
      rpc: async (fn, args) => { db.calls.push({ fn, args }); return rpcResult ?? { data: { updated: args.p_items.length, products: [], colors: [] }, error: null }; },
      // Cualquier escritura directa sería un error del diseño: solo la función de la base escribe.
      update: () => { throw new Error('escritura directa'); },
    },
  };
}
const post = body => new Request('http://x/api/admin/inventario', { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });

describe('API /api/admin/inventario', () => {
  let fake;
  beforeEach(() => { fake = fakeSupabase(); globalThis.__fake = fake.client; globalThis.__authError = null; });

  test('sin sesión de administrador → 401 y no consulta nada', async () => {
    globalThis.__authError = new Response('{}', { status: 401 });
    assert.equal((await route.GET(new Request('http://x'))).status, 401);
    assert.equal((await route.POST(post({ changes: [] }))).status, 401);
    assert.equal(fake.db.calls.length + fake.db.selects.length, 0);
  });

  test('GET: productos con sus colores ordenados, primera foto, sin datos comerciales extra', async () => {
    const res = await route.GET(new Request('http://x'));
    assert.equal(res.status, 200);
    const { products: list } = await res.json();
    const s = list.find(p => p.id === P1);
    assert.equal(s.image, 'https://media.artesellos.cl/722.jpg');
    assert.deepEqual(s.colors.map(c => c.id), [C(2), C(1)], 'respeta el orden de la consulta');
    assert.equal('price' in s, false);
    assert.equal('description' in s, false);
    assert.ok(!fake.db.selects.find(x => x.table === 'products').cols.includes('price'), 'no pide precios');
  });

  test('POST válido llama a la función de la base con las líneas tal cual', async () => {
    const changes = [{ product_id: P2, color_id: null, expected: 10, stock: 4 }];
    const res = await route.POST(post({ changes }));
    assert.equal(res.status, 200);
    assert.equal(fake.db.calls[0].fn, 'apply_inventory_counts');
    assert.deepEqual(fake.db.calls[0].args, { p_items: changes });
  });

  test('POST sin cambios no llama a la base', async () => {
    assert.equal((await route.POST(post({ changes: [] }))).status, 200);
    assert.equal(fake.db.calls.length, 0);
  });

  for (const [label, body] of [['no JSON', 'x'], ['sin changes', {}], ['negativo', { changes: [{ product_id: P2, color_id: null, expected: 10, stock: -3 }] }]]) {
    test(`POST inválido (${label}) → 400 sin llamar a la base`, async () => {
      assert.equal((await route.POST(post(body))).status, 400);
      assert.equal(fake.db.calls.length, 0);
    });
  }

  test('conflicto → 409 con la lista de filas', async () => {
    fake = fakeSupabase({ rpcResult: { data: null, error: { code: '40001', message: 'x', details: JSON.stringify([{ product_id: P2, color_id: null, expected: 10, current: 6 }]) } } });
    globalThis.__fake = fake.client;
    const res = await route.POST(post({ changes: [{ product_id: P2, color_id: null, expected: 10, stock: 4 }] }));
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.conflict, true);
    assert.equal(body.conflicts[0].current, 6);
  });

  test('migración 2b sin aplicar → 503', async () => {
    fake = fakeSupabase({ rpcResult: { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.apply_inventory_counts' } } });
    globalThis.__fake = fake.client;
    assert.equal((await route.POST(post({ changes: [{ product_id: P2, color_id: null, expected: 10, stock: 4 }] }))).status, 503);
  });

  test('regla de la base (producto con colores, color ajeno) → 400', async () => {
    fake = fakeSupabase({ rpcResult: { data: null, error: { code: '22023', message: 'El producto tiene colores' } } });
    globalThis.__fake = fake.client;
    assert.equal((await route.POST(post({ changes: [{ product_id: P1, color_id: null, expected: 9, stock: 4 }] }))).status, 400);
  });
});

describe('catálogo público: agotado', () => {
  const base = { id: P2, name: 'X', slug: 'x', description: '', short_description: '', price: 1000, regular_price: 1000, images: '[]', categories: [], stock_status: 'instock' };
  test('el adaptador conserva el 0 (antes lo convertía en 10)', () => {
    assert.equal(adapter.adaptSupabaseProduct({ ...base, stock_quantity: 0 }).stock_quantity, 0);
    assert.equal(adapter.adaptSupabaseProduct({ ...base, stock_quantity: 4 }).stock_quantity, 4);
    assert.equal(adapter.adaptSupabaseProduct({ ...base, stock_quantity: null }).stock_quantity, null);
  });
  test('producto publicado con 0 → agotado, sin cambiar su visibilidad', () => {
    const p = adapter.adaptSupabaseProduct({ ...base, stock_quantity: 0 });
    assert.equal(p.stock_status, 'instock');
    assert.equal(inv.isSoldOut(p), true);
  });
  test('la ficha y la tarjeta usan la misma regla', () => {
    for (const f of ['src/components/ProductCard.tsx', 'src/components/ProductPageClient.tsx']) {
      assert.match(readFileSync(new URL(f, ROOT), 'utf8'), /isSoldOut\(product\)/, f);
    }
  });
});
