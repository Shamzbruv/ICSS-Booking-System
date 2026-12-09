import { useCallback, useEffect, useMemo, useState } from 'react';

const MAX_QTY = 99;

function read(key) {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) || '[]');
    return Array.isArray(parsed) ? parsed.filter((l) => l && typeof l.product_id === 'string' && Number(l.quantity) > 0).slice(0, 50) : [];
  } catch {
    return [];
  }
}

/** Cart kept per business in this browser. Lines hold a display snapshot; prices are re-checked at checkout. */
export function useCart(storeKey) {
  const key = `icss_cart_${storeKey}`;
  const [lines, setLines] = useState(() => (storeKey ? read(key) : []));

  useEffect(() => { setLines(storeKey ? read(key) : []); }, [key, storeKey]);
  useEffect(() => {
    if (!storeKey) return;
    try { window.localStorage.setItem(key, JSON.stringify(lines)); } catch { /* private mode: cart lasts for this visit */ }
  }, [key, lines, storeKey]);

  const add = useCallback((product, variant, quantity = 1) => {
    setLines((current) => {
      const id = `${product.id}:${variant?.id || ''}`;
      const existing = current.find((l) => l.key === id);
      const limit = product.max_per_order || MAX_QTY;
      if (existing) return current.map((l) => (l.key === id ? { ...l, quantity: Math.min(limit, l.quantity + quantity) } : l));
      return [...current, {
        key: id,
        product_id: product.id,
        variant_id: variant?.id || null,
        name: product.name,
        variant_label: variant ? `${product.variant_label || 'Option'}: ${variant.label}` : null,
        price: variant?.price ?? product.price,
        image: product.images?.[0] || null,
        max: limit,
        quantity: Math.min(limit, quantity)
      }];
    });
  }, []);

  const setQuantity = useCallback((lineKey, quantity) => {
    setLines((current) => current
      .map((l) => (l.key === lineKey ? { ...l, quantity: Math.max(0, Math.min(l.max || MAX_QTY, quantity)) } : l))
      .filter((l) => l.quantity > 0));
  }, []);

  const remove = useCallback((lineKey) => setLines((current) => current.filter((l) => l.key !== lineKey)), []);
  const clear = useCallback(() => setLines([]), []);

  const count = useMemo(() => lines.reduce((n, l) => n + l.quantity, 0), [lines]);
  const subtotal = useMemo(() => Math.round(lines.reduce((n, l) => n + l.price * l.quantity, 0) * 100) / 100, [lines]);
  const items = useMemo(() => lines.map((l) => ({ product_id: l.product_id, variant_id: l.variant_id, quantity: l.quantity })), [lines]);

  return { lines, items, count, subtotal, add, setQuantity, remove, clear };
}
