/**
 * Storefront: the Shop page, product cards, product detail and the "From our
 * shop" strip on the home page. Styled with each template's own site variables
 * so the shop always matches the business's design.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import s from './Shop.module.css';
import { formatMoney } from './format';

export function ProductImage({ src, alt, className }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) return <div className={`${s.imageFallback} ${className || ''}`} aria-hidden="true"><span>🛍️</span></div>;
  return <img src={src} alt={alt} className={className} loading="lazy" decoding="async" onError={() => setFailed(true)} />;
}

function PriceTag({ product, variant, large }) {
  const price = variant?.price ?? product.price;
  const compare = product.compare_at_price && product.compare_at_price > price ? product.compare_at_price : null;
  const ranged = !variant && product.variants?.length > 1 && new Set(product.variants.map((v) => v.price ?? product.price)).size > 1;
  const min = ranged ? Math.min(...product.variants.map((v) => v.price ?? product.price)) : price;
  return (
    <p className={`${s.price} ${large ? s.priceLarge : ''}`}>
      {ranged && <span className={s.from}>From </span>}
      <strong>{formatMoney(min, product.currency)}</strong>
      {compare && !ranged && <del>{formatMoney(compare, product.currency)}</del>}
    </p>
  );
}

export function ProductCard({ product, onOpen, onQuickAdd }) {
  const soldOut = !product.inStock;
  const sale = product.compare_at_price && product.compare_at_price > product.price;
  const quick = !product.variants?.length && !soldOut;
  return (
    <article className={`${s.card} ${soldOut ? s.cardSoldOut : ''}`}>
      <button type="button" className={s.cardMedia} onClick={() => onOpen(product)} aria-label={`View ${product.name}`}>
        <ProductImage src={product.images?.[0]} alt={product.name} className={s.cardImage} />
        {product.images?.[1] && <ProductImage src={product.images[1]} alt="" className={`${s.cardImage} ${s.cardImageAlt}`} />}
        <span className={s.badges}>
          {soldOut && <span className={`${s.badge} ${s.badgeDark}`}>Sold out</span>}
          {!soldOut && sale && <span className={s.badge}>Sale</span>}
          {!soldOut && product.lowStock && <span className={`${s.badge} ${s.badgeWarn}`}>Only {product.lowStock} left</span>}
        </span>
      </button>
      <div className={s.cardBody}>
        {product.category && <p className={s.cardCategory}>{product.category}</p>}
        <h3 className={s.cardTitle}><button type="button" onClick={() => onOpen(product)}>{product.name}</button></h3>
        <PriceTag product={product} />
        <button
          type="button"
          className={`${s.cardAction} ${quick ? s.cardActionPrimary : ''}`}
          disabled={soldOut}
          onClick={() => (quick ? onQuickAdd(product) : onOpen(product))}
        >
          {soldOut ? 'Sold out' : quick ? 'Add to cart' : `Choose ${product.variant_label ? product.variant_label.toLowerCase() : 'options'}`}
        </button>
      </div>
    </article>
  );
}

export function ProductModal({ product, shop, onClose, onAdd }) {
  const [imageIndex, setImageIndex] = useState(0);
  const [variantId, setVariantId] = useState(() => product.variants?.find((v) => v.inStock)?.id || null);
  const [qty, setQty] = useState(1);
  const closeRef = useRef(null);
  const variant = product.variants?.find((v) => v.id === variantId) || null;
  const needsVariant = product.variants?.length > 0;
  const available = needsVariant ? Boolean(variant?.inStock) : product.inStock;
  const limit = product.max_per_order || 99;

  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (event) => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const delivery = shop.deliveryOptions || [];
  return (
    <div className={s.overlay} role="dialog" aria-modal="true" aria-label={product.name} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={s.modal}>
        <button ref={closeRef} type="button" className={s.close} onClick={onClose} aria-label="Close">×</button>
        <div className={s.modalGallery}>
          <ProductImage src={product.images?.[imageIndex]} alt={product.name} className={s.modalImage} />
          {product.images?.length > 1 && (
            <div className={s.thumbs}>
              {product.images.map((src, i) => (
                <button key={src.slice(-40) + i} type="button" className={`${s.thumb} ${i === imageIndex ? s.thumbActive : ''}`} onClick={() => setImageIndex(i)} aria-label={`Photo ${i + 1}`}>
                  <ProductImage src={src} alt="" />
                </button>
              ))}
            </div>
          )}
        </div>
        <div className={s.modalInfo}>
          {product.category && <p className={s.cardCategory}>{product.category}</p>}
          <h2 className={s.modalTitle}>{product.name}</h2>
          <PriceTag product={product} variant={variant} large />
          {product.lowStock && available && <p className={s.lowStock}>Hurry — only {variant?.stock ?? product.lowStock} left</p>}

          {needsVariant && (
            <fieldset className={s.variants}>
              <legend>{product.variant_label || 'Option'}</legend>
              <div className={s.variantList}>
                {product.variants.map((v) => (
                  <button key={v.id} type="button" disabled={!v.inStock} aria-pressed={v.id === variantId}
                    className={`${s.variant} ${v.id === variantId ? s.variantActive : ''}`} onClick={() => setVariantId(v.id)}>
                    {v.label}{!v.inStock ? ' · sold out' : ''}
                  </button>
                ))}
              </div>
            </fieldset>
          )}

          <div className={s.buyRow}>
            <div className={s.stepper} aria-label="Quantity">
              <button type="button" onClick={() => setQty((q) => Math.max(1, q - 1))} aria-label="Fewer">−</button>
              <span aria-live="polite">{qty}</span>
              <button type="button" onClick={() => setQty((q) => Math.min(limit, q + 1))} aria-label="More">+</button>
            </div>
            <button type="button" className={s.primaryBtn} disabled={!available} onClick={() => { onAdd(product, variant, qty); onClose(); }}>
              {available ? `Add to cart · ${formatMoney((variant?.price ?? product.price) * qty, product.currency)}` : 'Sold out'}
            </button>
          </div>

          {product.description && <p className={s.description}>{product.description}</p>}
          <ul className={s.perks}>
            {delivery.slice(0, 4).map((d) => (
              <li key={d.key}><span aria-hidden="true">{d.kind === 'pickup' ? '🏬' : d.kind === 'station' ? '🚌' : '🚚'}</span> {d.label} · {d.fee ? formatMoney(d.fee, shop.currency) : 'Free'}{d.eta ? ` · ${d.eta}` : ''}</li>
            ))}
            {product.pickup_only && <li><span aria-hidden="true">ℹ️</span> This item is available for pickup only.</li>}
          </ul>
        </div>
      </div>
    </div>
  );
}

const SORTS = { featured: 'Featured', low: 'Price: low to high', high: 'Price: high to low', az: 'Name: A–Z' };

export function ShopPage({ data, loading, error, cart, onOpenProduct, onOpenCart, onQuickAdd }) {
  const [category, setCategory] = useState('all');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState('featured');
  const shop = data?.shop || {};

  const products = useMemo(() => {
    let list = data?.products || [];
    if (category !== 'all') list = list.filter((p) => p.category === category);
    const q = search.trim().toLowerCase();
    if (q) list = list.filter((p) => `${p.name} ${p.description} ${p.category}`.toLowerCase().includes(q));
    const sorted = [...list];
    if (sort === 'low') sorted.sort((a, b) => a.price - b.price);
    if (sort === 'high') sorted.sort((a, b) => b.price - a.price);
    if (sort === 'az') sorted.sort((a, b) => a.name.localeCompare(b.name));
    return sorted;
  }, [data, category, search, sort]);

  const ways = shop.deliveryOptions || [];
  return (
    <div className={s.shop}>
      <header className={s.shopHero}>
        <div className={s.shopContainer}>
          <p className={s.eyebrow}>Online store</p>
          <h1 className={s.shopTitle}>{shop.title || 'Shop'}</h1>
          {shop.intro && <p className={s.shopIntro}>{shop.intro}</p>}
          <div className={s.trustRow}>
            {ways.some((d) => d.kind === 'pickup') && <span>🏬 Free in-store pickup</span>}
            {ways.some((d) => d.kind !== 'pickup') && <span>🚚 Delivery across Jamaica</span>}
            {shop.freeDeliveryOver > 0 && <span>🎁 Free delivery over {formatMoney(shop.freeDeliveryOver, shop.currency)}</span>}
            {(shop.paymentMethods || []).length > 0 && <span>🔒 Pay with {shop.paymentMethods.slice(0, 3).map((m) => m.label).join(', ')}</span>}
          </div>
        </div>
      </header>

      <div className={s.shopContainer}>
        <div className={s.toolbar}>
          <div className={s.chips} role="tablist" aria-label="Categories">
            {['all', ...(data?.categories || [])].map((c) => (
              <button key={c} type="button" role="tab" aria-selected={category === c} className={`${s.chip} ${category === c ? s.chipActive : ''}`} onClick={() => setCategory(c)}>
                {c === 'all' ? 'All products' : c}
              </button>
            ))}
          </div>
          <div className={s.toolbarRight}>
            <input type="search" className={s.search} placeholder="Search products" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search products" />
            <select className={s.sort} value={sort} onChange={(e) => setSort(e.target.value)} aria-label="Sort products">
              {Object.entries(SORTS).map(([key, labelText]) => <option key={key} value={key}>{labelText}</option>)}
            </select>
          </div>
        </div>

        {loading && <div className={s.grid}>{[0, 1, 2, 3].map((i) => <div key={i} className={s.skeleton} />)}</div>}
        {error && <p className={s.notice}>{error}</p>}
        {!loading && !error && products.length === 0 && (
          <div className={s.empty}><p>{(data?.products || []).length ? 'No products match your search.' : 'New products are coming soon. Check back shortly!'}</p></div>
        )}
        {!loading && products.length > 0 && (
          <div className={s.grid}>
            {products.map((p) => <ProductCard key={p.id} product={p} onOpen={onOpenProduct} onQuickAdd={onQuickAdd} />)}
          </div>
        )}

        {ways.length > 0 && (
          <section className={s.howSection} aria-labelledby="how-you-get-it">
            <h2 id="how-you-get-it" className={s.howTitle}>How you’ll get your order</h2>
            <div className={s.howGrid}>
              {ways.map((d) => (
                <div key={d.key} className={s.howCard}>
                  <span className={s.howIcon} aria-hidden="true">{d.kind === 'pickup' ? '🏬' : d.kind === 'station' ? '🚌' : d.international ? '✈️' : '🚚'}</span>
                  <p className={s.howName}>{d.label}</p>
                  <p className={s.howFee}>{d.fee ? formatMoney(d.fee, shop.currency) : 'Free'}{d.eta ? <span> · {d.eta}</span> : null}</p>
                  {d.description && <p className={s.howDesc}>{d.description}</p>}
                </div>
              ))}
            </div>
            {shop.pickup?.address && <p className={s.howNote}><strong>Pickup:</strong> {shop.pickup.address}{shop.pickup.hours ? ` · ${shop.pickup.hours}` : ''}</p>}
            {shop.policies?.returns && <p className={s.howNote}><strong>Returns:</strong> {shop.policies.returns}</p>}
          </section>
        )}
      </div>

      {cart.count > 0 && (
        <button type="button" className={s.floatingCart} onClick={onOpenCart}>
          <span>🛒 View cart · {cart.count} item{cart.count === 1 ? '' : 's'}</span>
          <strong>{formatMoney(cart.subtotal, shop.currency)}</strong>
        </button>
      )}
    </div>
  );
}

/** "From our shop" strip on the home page. */
export function FeaturedProducts({ data, onOpenProduct, onQuickAdd, onVisitShop }) {
  const products = (data?.products || []).filter((p) => p.inStock).sort((a, b) => Number(b.featured) - Number(a.featured)).slice(0, 4);
  if (!products.length) return null;
  return (
    <section className={s.featured} aria-labelledby="featured-products">
      <div className={s.shopContainer}>
        <div className={s.featuredHead}>
          <div>
            <p className={s.eyebrow}>From our shop</p>
            <h2 id="featured-products" className={s.featuredTitle}>Take it home with you</h2>
          </div>
          <button type="button" className={s.linkBtn} onClick={onVisitShop}>Shop all products →</button>
        </div>
        <div className={`${s.grid} ${s.gridFeatured}`}>
          {products.map((p) => <ProductCard key={p.id} product={p} onOpen={onOpenProduct} onQuickAdd={onQuickAdd} />)}
        </div>
      </div>
    </section>
  );
}
