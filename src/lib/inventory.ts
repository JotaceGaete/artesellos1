/**
 * Inventario de Artesellos: reglas compartidas por el panel de inventario, la API
 * y el catálogo público. La escritura vive en una sola función de base de datos
 * (apply_inventory_counts), pensada para que cualquier cliente del servidor
 * —el panel hoy, Walinka mañana— use la misma lógica sin duplicarla.
 *
 * Reglas:
 *  - Un producto sin colores guarda su existencia en products.stock_quantity.
 *  - Un producto con colores guarda una existencia por color; su total es la suma
 *    de TODOS sus colores (también los ocultos). Lo recalcula la base.
 *  - Existencia 0 = agotado para el cliente. La visibilidad (stock_status) no cambia.
 */

export const MAX_STOCK = 1_000_000;
export const MAX_CHANGES = 2000;

export interface InventoryColor {
  id: string;
  product_id: string;
  color_name: string;
  color_slug: string;
  hex: string | null;
  image_url: string | null;
  sku: string | null;
  stock_quantity: number;
  active: boolean;
  sort_order: number;
}

export interface InventoryProduct {
  id: string;
  name: string;
  slug: string;
  image: string | null;
  categories: string[];
  /** 'instock' = publicado, 'outofstock' = oculto en el administrador. */
  stock_status: string;
  stock_quantity: number;
  updated_at: string | null;
  colors: InventoryColor[];
}

/** Una línea de conteo: lo que el usuario vio (expected) y lo que contó (stock). */
export interface InventoryChange {
  product_id: string;
  color_id: string | null;
  expected: number;
  stock: number;
}

export interface InventoryConflict {
  product_id: string;
  color_id: string | null;
  expected: number;
  current: number;
}

/** Texto escrito por el usuario en cada celda, indexado por rowKey. */
export type InventoryDrafts = Record<string, string>;

export const rowKey = (productId: string, colorId?: string | null) => `${productId}/${colorId || '-'}`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Cantidad escrita en una celda: solo dígitos. '' o inválido → null. */
export function parseCount(text: string | undefined | null): number | null {
  if (text == null) return null;
  const t = String(text).trim();
  if (!/^\d{1,7}$/.test(t)) return null;
  const n = Number(t);
  return n <= MAX_STOCK ? n : null;
}

/**
 * Agotado para el cliente: existencia conocida en 0 o producto marcado sin stock.
 * Una existencia desconocida (null/undefined) no se considera agotada.
 */
export function isSoldOut(p: { stock_status?: string | null; stock_quantity?: number | null }): boolean {
  if (p.stock_status === 'outofstock') return true;
  return typeof p.stock_quantity === 'number' && p.stock_quantity <= 0;
}

/** Existencia de una celda: lo escrito si es válido; si no, lo guardado. */
export function effectiveCount(drafts: InventoryDrafts, key: string, saved: number): number {
  const d = drafts[key];
  if (d === undefined) return saved;
  const n = parseCount(d);
  return n == null ? saved : n;
}

/** Celda con un valor escrito distinto del guardado (y válido). */
export function isPending(drafts: InventoryDrafts, key: string, saved: number): boolean {
  const d = drafts[key];
  if (d === undefined) return false;
  const n = parseCount(d);
  return n != null && n !== saved;
}

/** Celda con texto que no es una cantidad válida. */
export function isInvalid(drafts: InventoryDrafts, key: string): boolean {
  const d = drafts[key];
  return d !== undefined && parseCount(d) == null;
}

/** Total del producto contando lo escrito y aún no guardado. */
export function projectedTotal(p: InventoryProduct, drafts: InventoryDrafts): number {
  if (p.colors.length === 0) return effectiveCount(drafts, rowKey(p.id), p.stock_quantity);
  return p.colors.reduce((sum, c) => sum + effectiveCount(drafts, rowKey(p.id, c.id), c.stock_quantity), 0);
}

/** Suma de los colores guardados (para avisar si el total guardado difiere, caso S-722). */
export function savedColorSum(p: InventoryProduct): number {
  return p.colors.reduce((s, c) => s + c.stock_quantity, 0);
}

/** Líneas a enviar: solo celdas pendientes y válidas. */
export function buildChanges(products: InventoryProduct[], drafts: InventoryDrafts): InventoryChange[] {
  const out: InventoryChange[] = [];
  for (const p of products) {
    if (p.colors.length === 0) {
      const k = rowKey(p.id);
      if (isPending(drafts, k, p.stock_quantity)) {
        out.push({ product_id: p.id, color_id: null, expected: p.stock_quantity, stock: parseCount(drafts[k])! });
      }
      continue;
    }
    for (const c of p.colors) {
      const k = rowKey(p.id, c.id);
      if (isPending(drafts, k, c.stock_quantity)) {
        out.push({ product_id: p.id, color_id: c.id, expected: c.stock_quantity, stock: parseCount(drafts[k])! });
      }
    }
  }
  return out;
}

/** Validación del cuerpo recibido por la API (antes de llamar a la base). */
export function parseInventoryChanges(raw: unknown): { ok: true; changes: InventoryChange[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: 'Los cambios deben enviarse como lista' };
  if (raw.length > MAX_CHANGES) return { ok: false, error: `Máximo ${MAX_CHANGES} cambios por guardado` };
  const seen = new Set<string>();
  const changes: InventoryChange[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return { ok: false, error: 'Cambio inválido' };
    const r = item as Record<string, unknown>;
    const productId = r.product_id;
    const colorId = r.color_id ?? null;
    if (typeof productId !== 'string' || !UUID_RE.test(productId)) return { ok: false, error: 'Producto inválido' };
    if (colorId !== null && (typeof colorId !== 'string' || !UUID_RE.test(colorId))) return { ok: false, error: 'Color inválido' };
    for (const f of ['expected', 'stock'] as const) {
      const v = r[f];
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > MAX_STOCK) {
        return { ok: false, error: `Cantidad inválida (${f})` };
      }
    }
    const key = rowKey(productId, colorId as string | null);
    if (seen.has(key)) return { ok: false, error: 'Hay una línea repetida' };
    seen.add(key);
    changes.push({ product_id: productId, color_id: colorId as string | null, expected: r.expected as number, stock: r.stock as number });
  }
  return { ok: true, changes };
}

/** Conflictos devueltos por la base en el DETAIL del error 40001. */
export function parseConflicts(detail: unknown): InventoryConflict[] {
  if (typeof detail !== 'string') return [];
  try {
    const v = JSON.parse(detail);
    return Array.isArray(v) ? v.filter(c => c && typeof c.product_id === 'string' && typeof c.current === 'number') : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Búsqueda y filtros del panel.

export interface InventoryFilters {
  text: string;
  /** Slugs de categoría aceptados (ya expandidos con sus subcategorías). Vacío = todas. */
  categories: string[];
  kind: 'all' | 'colors' | 'simple';
  zero: boolean;         // con alguna existencia en 0
  hiddenColors: boolean; // con colores ocultos
  unpublished: boolean;  // productos ocultos en el administrador
  pending: boolean;      // con cambios sin guardar
}

export const EMPTY_FILTERS: InventoryFilters = {
  text: '', categories: [], kind: 'all', zero: false, hiddenColors: false, unpublished: false, pending: false,
};

export const normalizeText = (s: string) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

export function productHasPending(p: InventoryProduct, drafts: InventoryDrafts): boolean {
  if (p.colors.length === 0) return isPending(drafts, rowKey(p.id), p.stock_quantity) || isInvalid(drafts, rowKey(p.id));
  return p.colors.some(c => isPending(drafts, rowKey(p.id, c.id), c.stock_quantity) || isInvalid(drafts, rowKey(p.id, c.id)));
}

/**
 * Devuelve los productos visibles con los colores a mostrar. Si la búsqueda
 * coincide con un color o SKU, se muestran solo esos colores del producto.
 */
export function filterInventory(
  products: InventoryProduct[],
  f: InventoryFilters,
  drafts: InventoryDrafts,
): { product: InventoryProduct; colors: InventoryColor[] }[] {
  const terms = normalizeText(f.text).split(/\s+/).filter(Boolean);
  const out: { product: InventoryProduct; colors: InventoryColor[] }[] = [];
  for (const p of products) {
    if (f.categories.length && !p.categories.some(c => f.categories.includes(c))) continue;
    if (f.kind === 'colors' && p.colors.length === 0) continue;
    if (f.kind === 'simple' && p.colors.length > 0) continue;
    if (f.unpublished && p.stock_status !== 'outofstock') continue;
    if (f.hiddenColors && !p.colors.some(c => !c.active)) continue;
    if (f.pending && !productHasPending(p, drafts)) continue;

    let colors = p.colors;
    if (terms.length) {
      const base = normalizeText(`${p.name} ${p.slug}`);
      const productMatch = terms.every(t => base.includes(t));
      if (!productMatch) {
        colors = p.colors.filter(c => {
          const hay = normalizeText(`${p.name} ${p.slug} ${c.color_name} ${c.color_slug} ${c.sku ?? ''}`);
          return terms.every(t => hay.includes(t));
        });
        if (colors.length === 0) continue;
      }
    }
    if (f.zero) {
      if (p.colors.length === 0) {
        if (effectiveCount(drafts, rowKey(p.id), p.stock_quantity) !== 0) continue;
      } else {
        colors = colors.filter(c => effectiveCount(drafts, rowKey(p.id, c.id), c.stock_quantity) === 0);
        if (colors.length === 0) continue;
      }
    }
    if (f.hiddenColors) colors = colors.filter(c => !c.active);
    out.push({ product: p, colors });
  }
  return out;
}

/** Aplica la respuesta de un guardado correcto a los datos en memoria. */
export function applySavedCounts(
  products: InventoryProduct[],
  saved: { products?: { id: string; stock_quantity: number; updated_at?: string }[]; colors?: { id: string; stock_quantity: number }[] },
): InventoryProduct[] {
  const pMap = new Map((saved.products ?? []).map(p => [p.id, p]));
  const cMap = new Map((saved.colors ?? []).map(c => [c.id, c]));
  return products.map(p => {
    const sp = pMap.get(p.id);
    const touched = sp || p.colors.some(c => cMap.has(c.id));
    if (!touched) return p;
    return {
      ...p,
      stock_quantity: sp ? sp.stock_quantity : p.stock_quantity,
      updated_at: sp?.updated_at ?? p.updated_at,
      colors: p.colors.map(c => (cMap.has(c.id) ? { ...c, stock_quantity: cMap.get(c.id)!.stock_quantity } : c)),
    };
  });
}

/** Ante un conflicto, la referencia pasa a ser el valor actual; lo escrito se conserva. */
export function applyConflicts(products: InventoryProduct[], conflicts: InventoryConflict[]): InventoryProduct[] {
  if (conflicts.length === 0) return products;
  return products.map(p => {
    const mine = conflicts.filter(c => c.product_id === p.id);
    if (mine.length === 0) return p;
    const simple = mine.find(c => !c.color_id);
    return {
      ...p,
      stock_quantity: simple ? simple.current : p.stock_quantity,
      colors: p.colors.map(col => {
        const c = mine.find(x => x.color_id === col.id);
        return c ? { ...col, stock_quantity: c.current } : col;
      }),
    };
  });
}
