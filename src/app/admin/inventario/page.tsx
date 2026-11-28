'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { resolveAssetUrl } from '@/lib/assetUrl';
import { useCategories } from '@/lib/useCategories';
import { buildCategoryTree, expandCategorySlugs } from '@/lib/categories';
import {
  EMPTY_FILTERS,
  applyConflicts,
  applySavedCounts,
  buildChanges,
  effectiveCount,
  filterInventory,
  isInvalid,
  isPending,
  parseCount,
  projectedTotal,
  rowKey,
  savedColorSum,
  type InventoryConflict,
  type InventoryDrafts,
  type InventoryFilters,
  type InventoryProduct,
} from '@/lib/inventory';

const CHIP = 'px-3 py-1.5 text-xs font-medium rounded-full border transition-colors';
const chipClass = (on: boolean) => `${CHIP} ${on ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-gray-600 border-gray-200 hover:border-indigo-300'}`;

type Toast = { msg: string; kind: 'ok' | 'err' } | null;

export default function InventarioPage() {
  const [products, setProducts] = useState<InventoryProduct[]>([]);
  const [drafts, setDrafts] = useState<InventoryDrafts>({});
  const [conflicts, setConflicts] = useState<Record<string, InventoryConflict>>({});
  const [filters, setFilters] = useState<InventoryFilters>(EMPTY_FILTERS);
  const [catFilter, setCatFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<Toast>(null);
  const savingRef = useRef(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const inputs = useRef(new Map<string, HTMLInputElement>());
  const { categories } = useCategories('admin');

  const showToast = (msg: string, kind: 'ok' | 'err' = 'ok') => {
    setToast({ msg, kind });
    setTimeout(() => setToast(null), kind === 'ok' ? 3500 : 7000);
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/admin/inventario', { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'No se pudo cargar el inventario');
      setProducts(data.products ?? []);
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'No se pudo cargar el inventario');
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const changes = useMemo(() => buildChanges(products, drafts), [products, drafts]);
  const invalidCount = useMemo(() => Object.keys(drafts).filter(k => isInvalid(drafts, k)).length, [drafts]);
  const pendingCount = changes.length;
  const hasUnsaved = pendingCount > 0 || invalidCount > 0;

  // Aviso al salir con cambios sin guardar.
  useEffect(() => {
    if (!hasUnsaved) return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [hasUnsaved]);

  const effectiveFilters = useMemo<InventoryFilters>(() => ({
    ...filters,
    categories: catFilter ? Array.from(expandCategorySlugs(categories, [catFilter])) : [],
  }), [filters, catFilter, categories]);
  const visible = useMemo(() => filterInventory(products, effectiveFilters, drafts), [products, effectiveFilters, drafts]);

  // Orden de las celdas editables visibles, para moverse con el teclado.
  const order = useMemo(() => visible.flatMap(({ product, colors }) =>
    product.colors.length === 0 ? [rowKey(product.id)] : colors.map(c => rowKey(product.id, c.id))), [visible]);

  const focusCell = (key: string | undefined) => {
    if (!key) return;
    const el = inputs.current.get(key);
    if (el) { el.focus(); el.select(); }
  };
  const move = (key: string, dir: 1 | -1) => {
    const i = order.indexOf(key);
    focusCell(order[i + dir]);
  };

  const setDraft = (key: string, value: string, saved: number) => {
    setDrafts(prev => {
      const next = { ...prev };
      if (value === String(saved)) delete next[key];
      else next[key] = value;
      return next;
    });
  };

  const save = useCallback(async () => {
    if (savingRef.current) return;
    if (invalidCount > 0) { showToast('Hay cantidades inválidas (en rojo). Corrígelas antes de guardar.', 'err'); return; }
    if (changes.length === 0) return;
    savingRef.current = true;
    setSaving(true);
    const sent = changes;
    try {
      const res = await fetch('/api/admin/inventario', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ changes: sent }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && Array.isArray(data.conflicts)) {
        const list: InventoryConflict[] = data.conflicts;
        setProducts(prev => applyConflicts(prev, list));
        setConflicts(Object.fromEntries(list.map(c => [rowKey(c.product_id, c.color_id), c])));
        showToast(`${data.error} Revisa ${list.length} fila(s) en rojo: tus cantidades siguen pendientes.`, 'err');
        return;
      }
      if (!res.ok) throw new Error(data.error || 'No se pudo guardar');
      setProducts(prev => applySavedCounts(prev, data));
      // Se limpian solo las celdas enviadas que no se tocaron durante el guardado.
      setDrafts(prev => {
        const next = { ...prev };
        for (const c of sent) {
          const k = rowKey(c.product_id, c.color_id);
          if (parseCount(next[k]) === c.stock) delete next[k];
        }
        return next;
      });
      setConflicts({});
      showToast(`✓ ${sent.length} existencia(s) guardada(s)`);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'No se pudo guardar', 'err');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [changes, invalidCount]);

  const discard = () => {
    if (!hasUnsaved) return;
    if (!confirm(`¿Descartar ${pendingCount + invalidCount} cambio(s) sin guardar?`)) return;
    setDrafts({});
    setConflicts({});
  };

  const reload = () => {
    if (hasUnsaved && !confirm('Hay cambios sin guardar. ¿Recargar y descartarlos?')) return;
    setDrafts({});
    setConflicts({});
    load();
  };

  // Atajos globales: Ctrl/Cmd+S guarda; «/» va a la búsqueda.
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(); return; }
      const tag = (e.target as HTMLElement)?.tagName;
      if (e.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
        e.preventDefault(); searchRef.current?.focus(); searchRef.current?.select();
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [save]);

  const onCellKey = (e: React.KeyboardEvent<HTMLInputElement>, key: string, saved: number) => {
    const current = e.currentTarget.value;
    if (e.key === 'Enter' || e.key === 'ArrowDown') { e.preventDefault(); move(key, e.shiftKey && e.key === 'Enter' ? -1 : 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(key, -1); }
    else if (e.key === 'Escape') {
      e.preventDefault(); setDraft(key, String(saved), saved);
      const el = e.currentTarget; requestAnimationFrame(() => el.select());
    }
    else if (e.key === '+' || e.key === '-') {
      e.preventDefault();
      const base = parseCount(current) ?? saved;
      setDraft(key, String(Math.max(0, base + (e.key === '+' ? 1 : -1))), saved);
    }
  };

  const totalUnits = products.reduce((s, p) => s + projectedTotal(p, drafts), 0);
  const rowsCount = order.length;
  const catOptions = buildCategoryTree(categories).flatMap(root => [root, ...root.children]);

  const cell = (key: string, saved: number, label: string) => {
    const value = drafts[key] ?? String(saved);
    const pending = isPending(drafts, key, saved);
    const invalid = isInvalid(drafts, key);
    const conflict = conflicts[key];
    const eff = effectiveCount(drafts, key, saved);
    return (
      <div className="flex items-center justify-end gap-2">
        {eff === 0 && !invalid && <span className="text-[10px] font-semibold text-red-700 bg-red-50 rounded px-1.5 py-0.5">Agotado</span>}
        {pending && <span className="text-[11px] text-amber-700 whitespace-nowrap" data-testid="was">antes {saved}</span>}
        <div className="flex items-center">
          <button type="button" tabIndex={-1} aria-label={`Restar 1 a ${label}`} onClick={() => setDraft(key, String(Math.max(0, (parseCount(value) ?? saved) - 1)), saved)}
            className="w-7 h-9 text-gray-400 hover:text-gray-800 hover:bg-gray-100 rounded-l-lg border border-r-0 border-gray-200">−</button>
          <input
            ref={el => { if (el) inputs.current.set(key, el); else inputs.current.delete(key); }}
            data-key={key}
            aria-label={`Existencias de ${label}`}
            inputMode="numeric"
            autoComplete="off"
            value={value}
            onFocus={e => e.currentTarget.select()}
            onChange={e => setDraft(key, e.target.value.trim(), saved)}
            onKeyDown={e => onCellKey(e, key, saved)}
            className={`w-20 h-9 text-right tabular-nums text-sm font-semibold px-2 border focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:z-10
              ${invalid ? 'bg-red-50 border-red-400 text-red-700' : pending ? 'bg-amber-50 border-amber-400 text-amber-900' : 'bg-white border-gray-200 text-gray-900'}`}
          />
          <button type="button" tabIndex={-1} aria-label={`Sumar 1 a ${label}`} onClick={() => setDraft(key, String((parseCount(value) ?? saved) + 1), saved)}
            className="w-7 h-9 text-gray-400 hover:text-gray-800 hover:bg-gray-100 rounded-r-lg border border-l-0 border-gray-200">+</button>
        </div>
        {conflict && (
          <span className="text-[11px] text-red-700 whitespace-nowrap" data-testid="conflict">
            cambió de {conflict.expected} a {conflict.current}
          </span>
        )}
      </div>
    );
  };

  const thumb = (src: string | null, hex?: string | null) => (
    <div className="w-9 h-9 rounded-md border border-gray-200 overflow-hidden bg-gray-100 shrink-0">
      {src ? <img src={resolveAssetUrl(src)} alt="" className="w-full h-full object-cover" loading="lazy" />
        : <span className="block w-full h-full" style={{ background: hex || '#f3f4f6' }} />}
    </div>
  );

  return (
    <div className="pb-28">
      <div className="flex flex-wrap items-end justify-between gap-3 mb-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Inventario</h1>
          <p className="text-sm text-gray-500">
            {products.length} productos · {rowsCount} filas visibles · {totalUnits} unidades
          </p>
        </div>
        <button type="button" onClick={reload} className="px-3 py-2 text-sm text-gray-600 bg-white border border-gray-200 rounded-lg hover:bg-gray-50">
          ↻ Recargar
        </button>
      </div>

      <div className="bg-white rounded-xl border border-gray-200 p-3 mb-3 space-y-3">
        <div className="relative">
          <input
            ref={searchRef}
            type="text"
            placeholder="Buscar modelo, color o SKU…  (atajo: /)"
            value={filters.text}
            onChange={e => setFilters(f => ({ ...f, text: e.target.value }))}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === 'ArrowDown') { e.preventDefault(); focusCell(order[0]); } }}
            className="w-full pl-3 pr-8 py-2.5 text-sm border border-gray-200 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-transparent"
          />
          {filters.text && (
            <button type="button" onClick={() => setFilters(f => ({ ...f, text: '' }))} className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600">✕</button>
          )}
        </div>
        <div className="flex flex-wrap gap-2 items-center">
          <select value={catFilter} onChange={e => setCatFilter(e.target.value)} aria-label="Categoría"
            className="px-3 py-1.5 text-xs border border-gray-200 rounded-full bg-white text-gray-700">
            <option value="">Todas las categorías</option>
            {catOptions.map(c => <option key={c.slug} value={c.slug}>{c.parent_id ? `↳ ${c.name}` : c.name}</option>)}
          </select>
          {([['all', 'Todos'], ['colors', 'Con colores'], ['simple', 'Sin colores']] as const).map(([v, l]) => (
            <button key={v} type="button" className={chipClass(filters.kind === v)} onClick={() => setFilters(f => ({ ...f, kind: v }))}>{l}</button>
          ))}
          <span className="h-6 w-px bg-gray-200 mx-1" />
          <button type="button" className={chipClass(filters.zero)} onClick={() => setFilters(f => ({ ...f, zero: !f.zero }))}>Stock 0</button>
          <button type="button" className={chipClass(filters.hiddenColors)} onClick={() => setFilters(f => ({ ...f, hiddenColors: !f.hiddenColors }))}>Colores ocultos</button>
          <button type="button" className={chipClass(filters.unpublished)} onClick={() => setFilters(f => ({ ...f, unpublished: !f.unpublished }))}>No publicados</button>
          <button type="button" className={chipClass(filters.pending)} onClick={() => setFilters(f => ({ ...f, pending: !f.pending }))}>
            Pendientes{pendingCount > 0 ? ` (${pendingCount})` : ''}
          </button>
        </div>
        <p className="text-[11px] text-gray-400">
          Teclado: escribe la cantidad y <kbd className="px-1 border rounded">Enter</kbd> pasa a la siguiente fila · <kbd className="px-1 border rounded">↑</kbd>/<kbd className="px-1 border rounded">↓</kbd> moverse ·
          {' '}<kbd className="px-1 border rounded">+</kbd>/<kbd className="px-1 border rounded">−</kbd> sumar o restar 1 · <kbd className="px-1 border rounded">Esc</kbd> deshacer la fila ·
          {' '}<kbd className="px-1 border rounded">Ctrl</kbd>+<kbd className="px-1 border rounded">S</kbd> guardar todo
        </p>
      </div>

      {loading ? (
        <div className="bg-white rounded-xl border border-gray-200 p-10 text-center text-sm text-gray-500">Cargando inventario…</div>
      ) : loadError ? (
        <div className="bg-white rounded-xl border border-red-200 p-6 text-sm text-red-700">{loadError} <button className="underline ml-2" onClick={load}>Reintentar</button></div>
      ) : visible.length === 0 ? (
        <div className="bg-white rounded-xl border border-gray-200 p-10 text-center text-sm text-gray-500">No hay productos con estos filtros.</div>
      ) : (
        <div className="bg-white rounded-xl border border-gray-200 divide-y divide-gray-100" data-testid="inventory">
          {visible.map(({ product: p, colors }) => {
            const hasColors = p.colors.length > 0;
            const total = projectedTotal(p, drafts);
            const sum = savedColorSum(p);
            const mismatch = hasColors && p.stock_quantity !== sum;
            const productPending = hasColors
              ? p.colors.some(c => isPending(drafts, rowKey(p.id, c.id), c.stock_quantity))
              : isPending(drafts, rowKey(p.id), p.stock_quantity);
            return (
              <div key={p.id} data-testid="inv-product" className={productPending ? 'border-l-4 border-l-amber-400' : 'border-l-4 border-l-transparent'}>
                <div className="flex items-center gap-3 px-3 py-2">
                  {thumb(p.image)}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <Link href={`/admin/productos/${p.id}`} className="text-sm font-semibold text-gray-900 hover:text-indigo-600 truncate" tabIndex={-1}>{p.name}</Link>
                      {p.stock_status === 'outofstock' && <span className="text-[10px] font-medium text-gray-600 bg-gray-100 rounded px-1.5 py-0.5">No publicado</span>}
                      {hasColors && <span className="text-[10px] text-gray-400">{p.colors.length} colores</span>}
                    </div>
                    {mismatch && (
                      <p className="text-[11px] text-amber-700" data-testid="mismatch">
                        Total guardado {p.stock_quantity}; la suma de los colores es {sum}. Pasa a {sum} al guardar un color.
                      </p>
                    )}
                  </div>
                  {hasColors ? (
                    <div className="text-right">
                      <p className="text-[11px] text-gray-400">Total</p>
                      <p className={`text-sm font-bold tabular-nums ${productPending ? 'text-amber-700' : 'text-gray-900'}`} data-testid="total">
                        {total}{productPending && <span className="text-[11px] font-normal text-amber-700"> (antes {p.stock_quantity})</span>}
                      </p>
                    </div>
                  ) : cell(rowKey(p.id), p.stock_quantity, p.name)}
                </div>
                {hasColors && colors.map(c => (
                  <div key={c.id} data-testid="inv-color" className={`flex items-center gap-3 pl-12 pr-3 py-1.5 ${c.active ? '' : 'bg-gray-50'}`}>
                    {thumb(c.image_url, c.hex)}
                    <div className="min-w-0 flex-1 flex items-center gap-2 flex-wrap">
                      <span className="text-sm text-gray-800">{c.color_name}</span>
                      {c.sku && <span className="text-[11px] text-gray-400">SKU {c.sku}</span>}
                      {!c.active && <span className="text-[10px] font-medium text-gray-600 bg-gray-200 rounded px-1.5 py-0.5" title="Conserva sus existencias, pero no se ofrece al cliente">Oculto</span>}
                    </div>
                    {cell(rowKey(p.id, c.id), c.stock_quantity, `${p.name} ${c.color_name}`)}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      )}

      {/* Barra de cambios pendientes */}
      <div className={`fixed bottom-0 inset-x-0 z-40 transition-transform ${hasUnsaved || saving ? 'translate-y-0' : 'translate-y-full'}`}>
        <div className="max-w-5xl mx-auto m-3 rounded-xl shadow-xl border border-amber-300 bg-amber-50 px-4 py-3 flex flex-wrap items-center gap-3" data-testid="pending-bar">
          <p className="text-sm text-amber-900 flex-1">
            <strong>{pendingCount}</strong> cambio(s) sin guardar
            {invalidCount > 0 && <span className="text-red-700"> · {invalidCount} cantidad(es) inválida(s)</span>}
          </p>
          <button type="button" onClick={() => setFilters(f => ({ ...f, pending: !f.pending }))} className="text-xs text-amber-900 underline">
            {filters.pending ? 'Ver todo' : 'Ver solo pendientes'}
          </button>
          <button type="button" onClick={discard} disabled={saving} className="px-3 py-2 text-sm text-gray-700 bg-white border border-gray-200 rounded-lg hover:bg-gray-50 disabled:opacity-50">
            Descartar
          </button>
          <button type="button" onClick={save} disabled={saving || pendingCount === 0 || invalidCount > 0}
            className="px-4 py-2 text-sm font-semibold text-white bg-indigo-600 rounded-lg hover:bg-indigo-700 disabled:opacity-50">
            {saving ? 'Guardando…' : `Guardar ${pendingCount} cambio(s)`}
          </button>
        </div>
      </div>

      {toast && (
        <div role="status" className={`fixed top-4 right-4 z-50 max-w-sm px-4 py-3 rounded-lg shadow-lg text-sm ${toast.kind === 'ok' ? 'bg-emerald-600 text-white' : 'bg-red-600 text-white'}`}>
          {toast.msg}
        </div>
      )}
    </div>
  );
}
