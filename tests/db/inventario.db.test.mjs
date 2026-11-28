// Migración 2b (apply_inventory_counts) contra PostgreSQL real. Requiere PG_TEST_URL.
// Usa la réplica de la 2a (S-722 con 4 colores y total 9; Traxx 916 sin colores, 10).
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const URL_ = process.env.PG_TEST_URL;
const root = fileURLToPath(new URL('../../', import.meta.url));
const MIG2A = root + 'supabase/migrations/20261128200000_variantes_color_2a.sql';
const MIG = root + 'supabase/migrations/20261129100000_inventario_2b.sql';
const RB = root + 'supabase/rollback/20261129100000_inventario_2b_rollback.sql';
const REPLICA = root + 'tests/db/variantes-replica.sql';
const S722 = '11111111-1111-1111-1111-111111111722';
const T916 = '22222222-2222-2222-2222-222222222016';

const psqlFile = f => execFileSync('psql', [URL_, '-v', 'ON_ERROR_STOP=1', '-q', '-f', f], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const q = sql => execFileSync('psql', [URL_, '-v', 'ON_ERROR_STOP=1', '-qAt', '-c', sql], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const err = sql => { try { q(sql); } catch (e) { return String(e.stderr || e.message); } assert.fail('debió fallar: ' + sql); };
const lit = o => `'${JSON.stringify(o).replace(/'/g, "''")}'::jsonb`;
const apply = items => JSON.parse(q(`select public.apply_inventory_counts(${lit(items)})`));
const stock = id => Number(q(`select stock_quantity from products where id='${id}'`));
const color = slug => q(`select id||'|'||stock_quantity from product_colors where product_id='${S722}' and color_slug='${slug}'`).split('|');
// Huella de todo lo que NO es existencia: el panel nunca debe tocarlo.
const commercial = () => q(`select md5(string_agg((to_jsonb(p) - 'stock_quantity' - 'updated_at')::text, '|' order by id)) from products p`);
const colorMeta = () => q(`select md5(string_agg((to_jsonb(c) - 'stock_quantity' - 'updated_at')::text, '|' order by id)) from product_colors c`);
const all = () => q(`select md5((select string_agg(to_jsonb(p)::text, '|' order by id) from products p) || (select string_agg(to_jsonb(c)::text, '|' order by id) from product_colors c))`);

describe('migración 2b: inventario por lotes (PostgreSQL)', { skip: !URL_ && 'PG_TEST_URL no definido' }, () => {
  let com0, meta0;
  before(() => {
    psqlFile(REPLICA); psqlFile(MIG2A);
    const fp = all();
    psqlFile(MIG);
    assert.equal(all(), fp, 'aplicar la migración no cambia ninguna fila');
    psqlFile(MIG);
    assert.equal(all(), fp, 'idempotente');
    com0 = commercial(); meta0 = colorMeta();
  });

  test('lista vacía no hace nada', () => {
    assert.deepEqual(apply([]), { updated: 0, products: [], colors: [] });
  });

  test('producto sin colores: se fija la cantidad contada', () => {
    const r = apply([{ product_id: T916, expected: 10, stock: 4 }]);
    assert.equal(stock(T916), 4);
    assert.equal(r.products[0].stock_quantity, 4);
  });

  test('color: se fija su cantidad y el total pasa a ser la suma (S-722: 9 → 3+3+3+7=16)', () => {
    const [lila] = color('lila');
    const r = apply([{ product_id: S722, color_id: lila, expected: 3, stock: 7 }]);
    assert.equal(color('lila')[1], '7');
    assert.equal(stock(S722), 16);
    assert.equal(r.colors.length, 4);
  });

  test('cero es válido: el producto queda en 0 y sigue publicado (stock_status no cambia)', () => {
    apply([{ product_id: T916, expected: 4, stock: 0 }]);
    assert.equal(stock(T916), 0);
    assert.equal(q(`select stock_status from products where id='${T916}'`), 'instock');
  });

  test('los colores ocultos se cargan y cuentan en el total', () => {
    q(`update product_colors set active = false where color_slug = 'dorado'`);
    const [dorado] = color('dorado');
    apply([{ product_id: S722, color_id: dorado, expected: 3, stock: 5 }]);
    assert.equal(stock(S722), 7 + 5 + 3 + 3);
    q(`update product_colors set active = true where color_slug = 'dorado'`);
  });

  test('lote mixto (producto y varios colores) en una sola operación', () => {
    const [rosa] = color('Rosa'); const [rojo] = color('rojo-transparente');
    apply([
      { product_id: T916, expected: 0, stock: 12 },
      { product_id: S722, color_id: rosa, expected: 3, stock: 1 },
      { product_id: S722, color_id: rojo, color: 'x', expected: 3, stock: 2 },
    ]);
    assert.equal(stock(T916), 12);
    assert.equal(stock(S722), 7 + 5 + 1 + 2);
  });

  test('concurrencia: si la cantidad cambió, no se guarda NADA y se informa el conflicto', () => {
    const [lila] = color('lila');
    const before = all();
    const e = err(`select public.apply_inventory_counts(${lit([
      { product_id: T916, expected: 12, stock: 50 },
      { product_id: S722, color_id: lila, expected: 3, stock: 9 }, // ya es 7
    ])})`);
    assert.match(e, /Otra persona cambió existencias/);
    assert.match(e, new RegExp(`"current": 7`));
    assert.equal(all(), before, 'todo o nada');
  });

  test('atomicidad: una línea inválida al final revierte las anteriores', () => {
    const before = all();
    const e = err(`select public.apply_inventory_counts(${lit([
      { product_id: T916, expected: 12, stock: 1 },
      { product_id: '99999999-9999-9999-9999-999999999999', expected: 0, stock: 1 },
    ])})`);
    assert.match(e, /Producto no encontrado/);
    assert.equal(all(), before);
  });

  for (const [label, items, re] of [
    ['no es lista', { a: 1 }, /como lista/],
    ['stock negativo', [{ product_id: T916, expected: 12, stock: -1 }], /Cantidad inválida/],
    ['stock decimal', [{ product_id: T916, expected: 12, stock: 1.5 }], /Cantidad inválida/],
    ['stock como texto', [{ product_id: T916, expected: 12, stock: '3' }], /inválida/],
    ['línea repetida', [{ product_id: T916, expected: 12, stock: 1 }, { product_id: T916, expected: 12, stock: 2 }], /repetida/],
    ['producto con colores cargado como simple', [{ product_id: S722, expected: 15, stock: 1 }], /tiene colores/],
  ]) {
    test(`rechaza: ${label}`, () => {
      const before = all();
      assert.match(err(`select public.apply_inventory_counts(${lit(items)})`), re);
      assert.equal(all(), before);
    });
  }

  test('color de otro producto → rechazo', () => {
    const [lila] = color('lila');
    assert.match(err(`select public.apply_inventory_counts(${lit([{ product_id: T916, color_id: lila, expected: 7, stock: 1 }])})`), /no pertenece/);
  });

  test('nunca toca precios, imágenes, textos, categorías, visibilidad ni datos de colores', () => {
    assert.equal(commercial(), com0);
    assert.equal(colorMeta(), meta0);
  });

  test('guardar el mismo valor no cambia nada (ni la fecha de modificación)', () => {
    const before = all();
    apply([{ product_id: T916, expected: 12, stock: 12 }]);
    assert.equal(all(), before);
  });

  test('permisos: solo service_role puede ejecutarla', () => {
    const sig = 'public.apply_inventory_counts(jsonb)';
    assert.equal(q(`select has_function_privilege('anon','${sig}','execute')`), 'f');
    assert.equal(q(`select has_function_privilege('authenticated','${sig}','execute')`), 'f');
    assert.equal(q(`select has_function_privilege('service_role','${sig}','execute')`), 't');
    assert.equal(q(`select prosecdef from pg_proc where proname='apply_inventory_counts'`), 'f');
  });

  test('rollback elimina la función sin perder existencias; se puede reaplicar', () => {
    const before = all();
    psqlFile(RB);
    assert.equal(q(`select count(*) from pg_proc where proname='apply_inventory_counts'`), '0');
    assert.equal(all(), before);
    psqlFile(MIG);
    assert.equal(q(`select count(*) from pg_proc where proname='apply_inventory_counts'`), '1');
  });
});
